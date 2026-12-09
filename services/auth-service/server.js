// Account registration, login and sessions.
// Accounts (username, email, bcrypt password hash) live in PostgreSQL schema auth_svc.
// A session is a signed JWT stored in an HttpOnly cookie, so page scripts can never read it.
// The API gateway verifies the same cookie on protected routes.
const crypto = require('node:crypto');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { requiredEnv, wrap, createApp, addHealthRoute, startIfMain, appendLog } = require('./service-kit');

const SERVICE = 'auth-service';
const USER_SERVICE_URL = requiredEnv('USER_SERVICE_URL');
const JWT_SECRET = requiredEnv('JWT_SECRET');
const SESSION_HOURS = Number(process.env.SESSION_HOURS || 8);
const COOKIE_NAME = 'sid';
const BCRYPT_ROUNDS = 10;
const USERNAME_RE = /^[a-z0-9_.-]{3,30}$/;
const NAME_MAX = 60;
const ROLES = ['customer', 'admin'];
// Usernames (comma-separated, case-insensitive) that become admins when they register or sign in.
// An admin can also be created in SQL: UPDATE auth_svc.accounts SET role='admin' WHERE username='...'
const ADMIN_USERNAMES = new Set(String(process.env.ADMIN_USERNAMES || '')
  .split(',').map(n => n.trim().toLowerCase()).filter(Boolean));

if (JWT_SECRET.length < 16) {
  console.error('JWT_SECRET must be at least 16 characters');
  process.exit(1);
}

const pool = new Pool({ connectionString: requiredEnv('DATABASE_URL') });
const app = createApp({ service: SERVICE });

// Compared against when the account does not exist, so a failed login takes the same time either way.
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), BCRYPT_ROUNDS);
const ACCOUNT_COLS = 'id, user_id, username, full_name, email, role, created_at, last_login_at';

// ---------- rate limiting (in memory, per container) ----------
function limiter({ max, windowMs }) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) if (entry.reset <= now) hits.delete(key);
  }, 60_000).unref();
  return {
    blocked(key) {
      const entry = hits.get(key);
      const active = entry && entry.reset > Date.now() && entry.count >= max;
      return active ? Math.ceil((entry.reset - Date.now()) / 1000) : 0;
    },
    hit(key) {
      const now = Date.now();
      const entry = hits.get(key);
      if (!entry || entry.reset <= now) hits.set(key, { count: 1, reset: now + windowMs });
      else entry.count++;
    },
    clear(key) {
      hits.delete(key);
    },
  };
}
const loginLimiter = limiter({ max: 5, windowMs: 15 * 60_000 });     // failed logins per account
const registerLimiter = limiter({ max: 10, windowMs: 60 * 60_000 }); // registrations per client
const clientIp = req => String(req.headers['x-real-ip'] || req.socket.remoteAddress || 'unknown');

function tooMany(res, seconds) {
  res.set('Retry-After', String(seconds));
  return res.status(429).json({ error: `too many attempts, try again in ${Math.ceil(seconds / 60)} minute(s)` });
}

// auth.log lines never contain passwords or hashes.
const logAuth = record => appendLog('auth.log', SERVICE, record);

// ---------- helpers ----------
// Structural email check without a backtracking regex: local@domain.tld
function isValidEmail(email) {
  if (email.length > 254 || /\s/.test(email)) return false;
  const at = email.indexOf('@');
  if (at < 1 || at !== email.lastIndexOf('@') || at > 64) return false;
  const domain = email.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  return dot > 0 && domain.length - dot - 1 >= 2;
}

function readRegistration(body = {}) {
  const values = {
    username: String(body.username || '').trim().toLowerCase(),
    email: String(body.email || '').trim().toLowerCase(),
    fullName: String(body.fullName || '').trim().replaceAll(/\s+/g, ' '),
    password: String(body.password || ''),
  };
  const errors = [];
  if (!USERNAME_RE.test(values.username)) errors.push('username must be 3-30 characters: letters, digits, _ . -');
  if (!isValidEmail(values.email)) errors.push('a valid email is required');
  if (values.fullName.length > NAME_MAX) errors.push(`full name must be at most ${NAME_MAX} characters`);
  if (values.password.length < 8 || Buffer.byteLength(values.password) > 72) {
    errors.push('password must be 8-72 characters');
  } else if (!/[A-Za-z]/.test(values.password) || !/\d/.test(values.password)) {
    errors.push('password must contain a letter and a digit');
  }
  return { values, errors };
}

const publicAccount = a => ({
  id: a.id,
  userId: a.user_id,
  username: a.username,
  fullName: a.full_name,
  email: a.email,
  role: a.role,
  createdAt: a.created_at,
  lastLoginAt: a.last_login_at,
});

const COOKIE_OPTIONS = { httpOnly: true, sameSite: 'strict', secure: true, path: '/' };

// Secure is always on: browsers treat http://localhost as a secure context, so local dev still works.
function startSession(res, account) {
  const token = jwt.sign(
    { sub: String(account.id), uid: account.user_id, username: account.username, role: account.role },
    JWT_SECRET, { expiresIn: `${SESSION_HOURS}h` });
  res.cookie(COOKIE_NAME, token, { ...COOKIE_OPTIONS, maxAge: SESSION_HOURS * 3_600_000 });
}

function readToken(req) {
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Bearer ')) return auth.slice(7);
  const cookie = String(req.headers.cookie || '');
  const match = cookie.split(';').map(c => c.trim()).find(c => c.startsWith(`${COOKIE_NAME}=`));
  return match ? decodeURIComponent(match.slice(COOKIE_NAME.length + 1)) : null;
}

async function migrate() {
  await pool.query(`
    CREATE SCHEMA IF NOT EXISTS auth_svc;
    CREATE TABLE IF NOT EXISTS auth_svc.accounts (
      id            SERIAL PRIMARY KEY,
      user_id       INT,
      username      VARCHAR(30)  NOT NULL UNIQUE,
      email         VARCHAR(254) NOT NULL UNIQUE,
      password_hash VARCHAR(100) NOT NULL,
      created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
      last_login_at TIMESTAMPTZ
    );
    ALTER TABLE auth_svc.accounts ADD COLUMN IF NOT EXISTS full_name VARCHAR(60);
    ALTER TABLE auth_svc.accounts ADD COLUMN IF NOT EXISTS role VARCHAR(20) NOT NULL DEFAULT 'customer';`);
}

// Create the matching profile in user-service so the user list and analytics include the new account.
async function createProfile(name) {
  try {
    const res = await fetch(`${USER_SERVICE_URL}/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) throw new Error(`user-service HTTP ${res.status}`);
    return (await res.json()).id;
  } catch (err) {
    console.error('profile creation failed:', err.message);
    return null;
  }
}

async function insertAccount({ username, email, fullName, password }) {
  const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  const { rows } = await pool.query(
    `INSERT INTO auth_svc.accounts (username, email, full_name, password_hash, last_login_at)
     VALUES ($1, $2, $3, $4, now()) RETURNING ${ACCOUNT_COLS}`,
    [username, email, fullName || null, hash]);
  return rows[0];
}

// Promote bootstrap admins before the session starts, so the JWT carries role 'admin'.
async function applyBootstrapRole(account) {
  if (!ADMIN_USERNAMES.has(account.username) || account.role === 'admin') return;
  await pool.query("UPDATE auth_svc.accounts SET role = 'admin' WHERE id = $1", [account.id]);
  account.role = 'admin';
}
// Verifies the session token and re-reads the CURRENT role from the database,
// so a demoted admin loses access immediately even while their JWT is still valid.
async function requireAdmin(req, res, next) {
  try {
    const token = readToken(req);
    if (!token) return res.status(401).json({ error: 'not signed in' });
    let claims;
    try {
      claims = jwt.verify(token, JWT_SECRET);
    } catch {
      return res.status(401).json({ error: 'session expired, please sign in again' });
    }
    const { rows } = await pool.query(`SELECT ${ACCOUNT_COLS} FROM auth_svc.accounts WHERE id = $1`, [Number(claims.sub)]);
    if (!rows.length) return res.status(401).json({ error: 'account no longer exists' });
    if (rows[0].role !== 'admin') return res.status(403).json({ error: 'admin only' });
    req.admin = rows[0];
    next();
  } catch (err) {
    next(err);
  }
}
// ---------- routes ----------
addHealthRoute(app, SERVICE, pool);

app.post('/register', wrap(async (req, res) => {
  const ip = clientIp(req);
  const wait = registerLimiter.blocked(ip);
  if (wait) {
    await logAuth({ event: 'rate_limited', action: 'register', ip });
    return tooMany(res, wait);
  }

  const { values, errors } = readRegistration(req.body);
  if (errors.length) return res.status(400).json({ error: errors.join('; ') });

  registerLimiter.hit(ip);
  let account;
  try {
    account = await insertAccount(values);
  } catch (err) {
    if (err.code !== '23505') throw err;
    const field = String(err.constraint || '').includes('email') ? 'email' : 'username';
    return res.status(409).json({ error: `this ${field} is already registered` });
  }

  await applyBootstrapRole(account);
  const userId = await createProfile(values.fullName || values.username);
  if (userId) {
    await pool.query('UPDATE auth_svc.accounts SET user_id = $1 WHERE id = $2', [userId, account.id]);
    account.user_id = userId;
  }
  startSession(res, account);
  await logAuth({
    event: 'register', accountId: account.id, userId: account.user_id, username: account.username,
    fullName: account.full_name, email: account.email, role: account.role, ip,
  });
  res.status(201).json({ account: publicAccount(account) });
}));

app.post('/login', wrap(async (req, res) => {
  const body = req.body || {};
  const login = String(body.login || body.username || body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!login || !password) return res.status(400).json({ error: 'username or email and password are required' });

  const ip = clientIp(req);
  const key = `${login}|${ip}`;
  const wait = loginLimiter.blocked(key);
  if (wait) {
    await logAuth({ event: 'rate_limited', action: 'login', login, ip });
    return tooMany(res, wait);
  }

  const { rows } = await pool.query(
    `SELECT ${ACCOUNT_COLS}, password_hash FROM auth_svc.accounts WHERE username = $1 OR email = $1 LIMIT 1`, [login]);
  const account = rows[0];
  const ok = await bcrypt.compare(password, account ? account.password_hash : DUMMY_HASH);
  if (!account || !ok) {
    loginLimiter.hit(key);
    await logAuth({ event: 'login', login, ip, success: false });
    return res.status(401).json({ error: 'invalid username/email or password' });
  }

  loginLimiter.clear(key);
  const { rows: updated } = await pool.query(
    `UPDATE auth_svc.accounts SET last_login_at = now() WHERE id = $1 RETURNING ${ACCOUNT_COLS}`, [account.id]);
  await applyBootstrapRole(updated[0]);
  startSession(res, updated[0]);
  await logAuth({ event: 'login', accountId: account.id, username: account.username, email: account.email, ip, success: true });
  res.json({ account: publicAccount(updated[0]) });
}));

app.post('/logout', wrap(async (req, res) => {
  await logAuth({ event: 'logout', ip: clientIp(req) });
  res.clearCookie(COOKIE_NAME, COOKIE_OPTIONS);
  res.status(204).end();
}));

app.get('/me', wrap(async (req, res) => {
  const token = readToken(req);
  if (!token) return res.status(401).json({ error: 'not signed in' });
  let claims;
  try {
    claims = jwt.verify(token, JWT_SECRET);
  } catch {
    return res.status(401).json({ error: 'session expired, please sign in again' });
  }
  const { rows } = await pool.query(`SELECT ${ACCOUNT_COLS} FROM auth_svc.accounts WHERE id = $1`, [Number(claims.sub)]);
  if (!rows.length) return res.status(401).json({ error: 'account no longer exists' });
  res.json(publicAccount(rows[0]));
}));

app.get('/accounts/count', wrap(async (req, res) => {
  const { rows } = await pool.query('SELECT count(*)::int AS count FROM auth_svc.accounts');
  res.json(rows[0]);
}));

// ---------- admin ----------
const parseId = value => (/^\d{1,9}$/.test(String(value)) ? Number(value) : null);
// Escape LIKE wildcards (\ % _) so the search text is matched literally; '$&' is the matched character.
const LIKE_ESCAPE = String.raw`\$&`;
const likePattern = q => `%${q.replaceAll(/[\\%_]/g, LIKE_ESCAPE)}%`;
function pageParam(value, fallback, max) {
  const n = Number.parseInt(value, 10);
  if (Number.isNaN(n) || n < 0) return fallback;
  return Math.min(n, max);
}
app.get('/admin/accounts', requireAdmin, wrap(async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 100);
  const limit = Math.max(1, pageParam(req.query.limit, 50, 100));
  const offset = pageParam(req.query.offset, 0, 1_000_000);
  const where = q ? 'WHERE username ILIKE $1 OR email ILIKE $1 OR full_name ILIKE $1' : '';
  const filter = q ? [likePattern(q)] : [];
  const { rows: counted } = await pool.query(`SELECT count(*)::int AS total FROM auth_svc.accounts ${where}`, filter);
  const { rows } = await pool.query(
    `SELECT ${ACCOUNT_COLS} FROM auth_svc.accounts ${where}
     ORDER BY created_at DESC, id DESC LIMIT $${filter.length + 1} OFFSET $${filter.length + 2}`,
    [...filter, limit, offset]);
  res.json({ total: counted[0].total, accounts: rows.map(publicAccount) });
}));
app.patch('/admin/accounts/:id', requireAdmin, wrap(async (req, res) => {
  const id = parseId(req.params.id);
  if (id === null) return res.status(400).json({ error: 'invalid account id' });
  const role = String(req.body?.role || '');
  if (!ROLES.includes(role)) return res.status(400).json({ error: `role must be one of: ${ROLES.join(', ')}` });
  if (id === req.admin.id) return res.status(400).json({ error: 'you cannot change your own role' });
  const { rows: found } = await pool.query(`SELECT ${ACCOUNT_COLS} FROM auth_svc.accounts WHERE id = $1`, [id]);
  if (!found.length) return res.status(404).json({ error: 'account not found' });
  const { rows } = await pool.query(
    `UPDATE auth_svc.accounts SET role = $1 WHERE id = $2 RETURNING ${ACCOUNT_COLS}`, [role, id]);
  await logAuth({ event: 'role_change', by: req.admin.username, accountId: id, from: found[0].role, to: role });
  res.json(publicAccount(rows[0]));
}));
// Removes only the auth account. The user-service profile and the account's orders are kept.
app.delete('/admin/accounts/:id', requireAdmin, wrap(async (req, res) => {
  const id = parseId(req.params.id);
  if (id === null) return res.status(400).json({ error: 'invalid account id' });
  if (id === req.admin.id) return res.status(400).json({ error: 'you cannot delete your own account' });
  const { rows } = await pool.query('DELETE FROM auth_svc.accounts WHERE id = $1 RETURNING username', [id]);
  if (!rows.length) return res.status(404).json({ error: 'account not found' });
  await logAuth({ event: 'account_delete', by: req.admin.username, accountId: id, username: rows[0].username });
  res.status(204).end();
}));
app.get('/admin/stats', requireAdmin, wrap(async (req, res) => {
  const { rows } = await pool.query(`
    SELECT count(*)::int AS accounts,
           (count(*) FILTER (WHERE role = 'admin'))::int AS admins,
           (count(*) FILTER (WHERE role <> 'admin'))::int AS customers,
           (count(*) FILTER (WHERE created_at > now() - interval '24 hours'))::int AS "newLast24h",
           (count(*) FILTER (WHERE last_login_at > now() - interval '24 hours'))::int AS "loginsLast24h"
    FROM auth_svc.accounts`);
  res.json(rows[0]);
}));
startIfMain(module, app, { service: SERVICE, port: process.env.PORT || 3009, pool, migrate });

module.exports = { app, pool, migrate };
