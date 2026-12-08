// Account registration, login and sessions.
// Accounts (username, email, bcrypt password hash) live in PostgreSQL schema auth_svc.
// A session is a signed JWT stored in an HttpOnly cookie, so page scripts can never read it.
// The API gateway verifies the same cookie on protected routes.
const crypto = require('crypto');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { requiredEnv, wrap, createApp, addHealthRoute, start } = require('./service-kit');

const SERVICE = 'auth-service';
const USER_SERVICE_URL = requiredEnv('USER_SERVICE_URL');
const JWT_SECRET = requiredEnv('JWT_SECRET');
const SESSION_HOURS = Number(process.env.SESSION_HOURS || 8);
const COOKIE_NAME = 'sid';
const BCRYPT_ROUNDS = 10;
const USERNAME_RE = /^[a-z0-9_.-]{3,30}$/;
const NAME_MAX = 60;

if (JWT_SECRET.length < 16) {
  console.error('JWT_SECRET must be at least 16 characters');
  process.exit(1);
}

const pool = new Pool({ connectionString: requiredEnv('DATABASE_URL') });
const app = createApp();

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
  res.cookie(COOKIE_NAME, token, { ...COOKIE_OPTIONS, maxAge: SESSION_HOURS * 3600_000 });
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

// ---------- routes ----------
addHealthRoute(app, SERVICE, pool);

app.post('/register', wrap(async (req, res) => {
  const ip = clientIp(req);
  const wait = registerLimiter.blocked(ip);
  if (wait) return tooMany(res, wait);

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

  const userId = await createProfile(values.fullName || values.username);
  if (userId) {
    await pool.query('UPDATE auth_svc.accounts SET user_id = $1 WHERE id = $2', [userId, account.id]);
    account.user_id = userId;
  }
  startSession(res, account);
  res.status(201).json({ account: publicAccount(account) });
}));

app.post('/login', wrap(async (req, res) => {
  const body = req.body || {};
  const login = String(body.login || body.username || body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!login || !password) return res.status(400).json({ error: 'username or email and password are required' });

  const key = `${login}|${clientIp(req)}`;
  const wait = loginLimiter.blocked(key);
  if (wait) return tooMany(res, wait);

  const { rows } = await pool.query(
    `SELECT ${ACCOUNT_COLS}, password_hash FROM auth_svc.accounts WHERE username = $1 OR email = $1 LIMIT 1`, [login]);
  const account = rows[0];
  const ok = await bcrypt.compare(password, account ? account.password_hash : DUMMY_HASH);
  if (!account || !ok) {
    loginLimiter.hit(key);
    return res.status(401).json({ error: 'invalid username/email or password' });
  }

  loginLimiter.clear(key);
  const { rows: updated } = await pool.query(
    `UPDATE auth_svc.accounts SET last_login_at = now() WHERE id = $1 RETURNING ${ACCOUNT_COLS}`, [account.id]);
  startSession(res, updated[0]);
  res.json({ account: publicAccount(updated[0]) });
}));

app.post('/logout', (req, res) => {
  res.clearCookie(COOKIE_NAME, COOKIE_OPTIONS);
  res.status(204).end();
});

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

start(app, { service: SERVICE, port: process.env.PORT || 3009, pool, migrate });
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const app = express();
app.disable('x-powered-by');
const PORT = process.env.PORT || 3009;
const JWT_SECRET = process.env.JWT_SECRET;
const TOKEN_TTL_SECONDS = Number(process.env.TOKEN_TTL_SECONDS || 8 * 60 * 60);
const COOKIE_NAME = 'session';

// The main admin account. Its password is set from ADMIN_PASSWORD on every
// start, it can't be registered through the public form, and no other
// admin can change or delete it.
const PRIMARY_ADMIN = 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'admin@localhost.localdomain').toLowerCase();

if (!JWT_SECRET) {
  console.error('JWT_SECRET is not set');
  process.exit(1);
}

// Connection settings come from the standard PG* env vars
// (PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE).
const pool = new Pool();

app.use(express.json());

const USERNAME_RE = /^[\w.-]{3,32}$/;
const JWT_ALGORITHM = 'HS256';
const ROLES = new Set(['user', 'admin']);

// Plain string checks instead of a regex, so long input can't cause
// catastrophic backtracking.
function isValidEmail(email) {
  if (email.length > 255 || /\s/.test(email)) return false;
  const at = email.indexOf('@');
  if (at < 1 || at !== email.lastIndexOf('@')) return false;
  const domain = email.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  return dot > 0 && dot < domain.length - 1;
}

async function initDb() {
  // Postgres may still be starting when this container comes up.
  for (let attempt = 1; ; attempt++) {
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
          id            SERIAL PRIMARY KEY,
          username      VARCHAR(32)  NOT NULL UNIQUE,
          email         VARCHAR(255) NOT NULL UNIQUE,
          password_hash TEXT         NOT NULL,
          created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
          last_login_at TIMESTAMPTZ
        )`);
      break;
    } catch (err) {
      if (attempt >= 30) throw err;
      console.log(`waiting for database (${attempt}/30): ${err.message}`);
      await new Promise(r => setTimeout(r, 2000));
    }
  }

  // Columns added for roles and access management.
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS role VARCHAR(16) NOT NULL DEFAULT 'user'");
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS can_view_docs BOOLEAN NOT NULL DEFAULT false');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true');

  if (ADMIN_PASSWORD) {
    const hash = await bcrypt.hash(ADMIN_PASSWORD, 10);
    const { rowCount } = await pool.query(
      "UPDATE users SET password_hash = $2, role = 'admin', can_view_docs = true, is_active = true WHERE username = $1",
      [PRIMARY_ADMIN, hash],
    );
    if (rowCount === 0) {
      await pool.query(
        "INSERT INTO users (username, email, password_hash, role, can_view_docs) VALUES ($1, $2, $3, 'admin', true)",
        [PRIMARY_ADMIN, ADMIN_EMAIL, hash],
      );
    }
    console.log(`main admin "${PRIMARY_ADMIN}" is ready`);
  } else {
    console.warn('ADMIN_PASSWORD is not set, so the main admin account was not created or updated');
  }
  console.log('database ready');
}

function publicUser(row) {
  const isAdmin = row.role === 'admin';
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    role: row.role,
    isPrimaryAdmin: row.username === PRIMARY_ADMIN,
    canViewDocs: isAdmin || row.can_view_docs,
    isActive: row.is_active,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
  };
}

function signToken(row) {
  return jwt.sign({ sub: row.id }, JWT_SECRET, { algorithm: JWT_ALGORITHM, expiresIn: TOKEN_TTL_SECONDS });
}

function setSessionCookie(res, token) {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    // Browsers also accept Secure cookies on http://localhost, so this
    // works for local development too.
    secure: true,
    sameSite: 'lax',
    path: '/',
    maxAge: TOKEN_TTL_SECONDS * 1000,
  });
}

function readCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > -1 && part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return null;
}

function tokenFrom(req) {
  const [scheme, token] = (req.headers.authorization || '').split(' ');
  if (scheme === 'Bearer' && token) return token;
  return readCookie(req, COOKIE_NAME);
}

// Loads the current user from the database on every request, so role and
// access changes (or a disabled account) take effect immediately.
async function currentUser(req) {
  const token = tokenFrom(req);
  if (!token) return null;
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET, { algorithms: [JWT_ALGORITHM] });
  } catch {
    return null;
  }
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [payload.sub]);
  const user = rows[0];
  return user?.is_active ? user : null;
}

function requireAuth(req, res, next) {
  currentUser(req)
    .then(user => {
      if (!user) return res.status(401).json({ error: 'not signed in' });
      req.user = user;
      next();
    })
    .catch(next);
}

function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'admins only' });
    next();
  });
}

app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', service: 'auth-service', db: 'up' });
  } catch {
    res.status(503).json({ status: 'error', service: 'auth-service', db: 'down' });
  }
});

app.post('/register', async (req, res) => {
  const username = String(req.body?.username || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');

  if (!USERNAME_RE.test(username)) return res.status(400).json({ error: 'username must be 3-32 letters, digits, _ . or -' });
  if (username.toLowerCase() === PRIMARY_ADMIN) return res.status(400).json({ error: 'that username is reserved' });
  if (!isValidEmail(email)) return res.status(400).json({ error: 'a valid email is required' });
  if (password.length < 8) return res.status(400).json({ error: 'password must be at least 8 characters' });

  try {
    const hash = await bcrypt.hash(password, 10);
    const { rows } = await pool.query(
      'INSERT INTO users (username, email, password_hash) VALUES ($1, $2, $3) RETURNING *',
      [username, email, hash],
    );
    const token = signToken(rows[0]);
    setSessionCookie(res, token);
    res.status(201).json({ token, user: publicUser(rows[0]) });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'username or email already registered' });
    console.error(err);
    res.status(500).json({ error: 'could not create account' });
  }
});

app.post('/login', async (req, res) => {
  const login = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  if (!login || !password) return res.status(400).json({ error: 'username and password are required' });

  try {
    const { rows } = await pool.query(
      'SELECT * FROM users WHERE username = $1 OR email = lower($1)',
      [login],
    );
    const user = rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: 'invalid credentials' });
    }
    if (!user.is_active) return res.status(403).json({ error: 'this account has been disabled by an admin' });
    const updated = await pool.query(
      'UPDATE users SET last_login_at = now() WHERE id = $1 RETURNING *',
      [user.id],
    );
    const token = signToken(updated.rows[0]);
    setSessionCookie(res, token);
    res.json({ token, username: user.username, user: publicUser(updated.rows[0]) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'login failed' });
  }
});

app.post('/logout', (req, res) => {
  res.clearCookie(COOKIE_NAME, { httpOnly: true, secure: true, sameSite: 'lax', path: '/' });
  res.status(204).end();
});

app.get('/me', requireAuth, (req, res) => res.json(publicUser(req.user)));

// Used by nginx (auth_request) to protect pages: 204 = allowed,
// 401 = not signed in, 403 = signed in but not allowed.
function canAccess(user, area) {
  if (area === 'admin') return user.role === 'admin';
  if (area === 'docs') return publicUser(user).canViewDocs;
  return false;
}

app.get('/authorize/:area', async (req, res, next) => {
  try {
    const user = await currentUser(req);
    if (!user) return res.status(401).end();
    res.status(canAccess(user, req.params.area) ? 204 : 403).end();
  } catch (err) {
    next(err);
  }
});

app.get('/admin/users', requireAdmin, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM users ORDER BY id');
  res.json(rows.map(publicUser));
});

// Returns an error message if the acting admin may not change the target
// user, or null if the change is allowed.
function permissionError(actor, target, changes) {
  if (target.username === PRIMARY_ADMIN) return 'the main admin account cannot be changed';
  if (actor.id === target.id) return 'you cannot change your own account here';
  const actorIsPrimary = actor.username === PRIMARY_ADMIN;
  if (!actorIsPrimary && target.role === 'admin') return 'only the main admin can change other admins';
  if (!actorIsPrimary && changes.role !== undefined) return 'only the main admin can grant or remove admin rights';
  return null;
}

async function loadTarget(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: 'invalid user id' });
    return null;
  }
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
  if (!rows[0]) res.status(404).json({ error: 'user not found' });
  return rows[0] || null;
}

function validateChanges({ role, canViewDocs, isActive }) {
  if (role !== undefined && !ROLES.has(role)) return 'role must be user or admin';
  if (canViewDocs !== undefined && typeof canViewDocs !== 'boolean') return 'canViewDocs must be true or false';
  if (isActive !== undefined && typeof isActive !== 'boolean') return 'isActive must be true or false';
  return null;
}

app.patch('/admin/users/:id', requireAdmin, async (req, res, next) => {
  try {
    const target = await loadTarget(req, res);
    if (!target) return;

    const changes = req.body || {};
    const invalid = validateChanges(changes);
    if (invalid) return res.status(400).json({ error: invalid });

    const denied = permissionError(req.user, target, changes);
    if (denied) return res.status(403).json({ error: denied });

    const { rows } = await pool.query(
      `UPDATE users SET
         role          = COALESCE($2, role),
         can_view_docs = COALESCE($3, can_view_docs),
         is_active     = COALESCE($4, is_active)
       WHERE id = $1 RETURNING *`,
      [target.id, changes.role ?? null, changes.canViewDocs ?? null, changes.isActive ?? null],
    );
    res.json(publicUser(rows[0]));
  } catch (err) {
    next(err);
  }
});

app.delete('/admin/users/:id', requireAdmin, async (req, res, next) => {
  try {
    const target = await loadTarget(req, res);
    if (!target) return;
    const denied = permissionError(req.user, target, {});
    if (denied) return res.status(403).json({ error: denied });
    await pool.query('DELETE FROM users WHERE id = $1', [target.id]);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'internal error' });
});

initDb()
  .then(() => app.listen(PORT, () => console.log(`auth-service listening on ${PORT}`)))
  .catch(err => {
    console.error('could not initialise database:', err.message);
    process.exit(1);
  });
