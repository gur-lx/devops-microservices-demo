const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { loadService, mockFetch } = require('./helpers');

const LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-logs-'));
const ENV = {
  LOG_DIR,
  DATABASE_URL: 'postgres://test',
  USER_SERVICE_URL: 'http://user',
  JWT_SECRET: 'test-secret-0123456789abcdef',
  ADMIN_USERNAMES: ' Boss ,, root ',
};
const { app, pool, migrate } = loadService('auth-service', ENV);

let HASH;
beforeAll(() => {
  HASH = bcrypt.hashSync('Test12345', 4);
});

let ipCounter = 0;
const nextIp = () => `10.0.0.${++ipCounter}`;
let nameCounter = 0;
const nextName = () => `user${++nameCounter}`;

const GOOD = (over = {}) => ({
  username: 'Alice_1', email: 'Alice@Example.com', fullName: '  Alice   Smith ', password: 'Passw0rd!', ...over,
});

const accountRow = (over = {}) => ({
  id: 5, user_id: 12, username: 'alice', full_name: 'Alice', email: 'alice@example.com', role: 'customer',
  created_at: '2024-01-01T00:00:00.000Z', last_login_at: null, ...over,
});

const register = (body, ip = nextIp()) => request(app).post('/register').set('X-Real-IP', ip).send(body);

function stubInsertOk() {
  pool.on('INSERT INTO auth_svc.accounts', ([username, email, fullName]) => [
    accountRow({ id: 5, user_id: null, username, email, full_name: fullName }),
  ]);
}

beforeEach(() => {
  pool.reset();
  jest.restoreAllMocks();
});

describe('auth-service basics', () => {
  test('migrate creates the schema', async () => {
    await migrate();
    expect(pool.calls[0].sql).toMatch(/CREATE TABLE IF NOT EXISTS auth_svc.accounts/);
  });

  test('GET /health', async () => {
    expect((await request(app).get('/health')).body).toEqual({ status: 'ok', service: 'auth-service', db: 'up' });
    pool.on('SELECT 1', () => new Error('down'));
    expect((await request(app).get('/health')).status).toBe(503);
  });

  test('GET /accounts/count', async () => {
    pool.on('count(*)', () => [{ count: 3 }]);
    const res = await request(app).get('/accounts/count');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ count: 3 });
  });

  test('a JWT_SECRET shorter than 16 characters stops the process', () => {
    const exit = jest.spyOn(process, 'exit').mockImplementation(() => {});
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const saved = process.env.JWT_SECRET;
    loadService('auth-service', { ...ENV, JWT_SECRET: 'short' });
    process.env.JWT_SECRET = saved;
    expect(exit).toHaveBeenCalledWith(1);
    expect(errSpy).toHaveBeenCalledWith('JWT_SECRET must be at least 16 characters');
  });
});

describe('POST /register validation', () => {
  const longLocal = `${'a'.repeat(65)}@example.com`;
  test.each([
    ['username too short', GOOD({ username: 'ab' })],
    ['username with bad chars', GOOD({ username: 'bad name!' })],
    ['username missing', GOOD({ username: undefined })],
    ['email without @', GOOD({ email: 'aliceexample.com' })],
    ['email with two @', GOOD({ email: 'a@b@example.com' })],
    ['email starting with @', GOOD({ email: '@example.com' })],
    ['email without dot in domain', GOOD({ email: 'alice@example' })],
    ['email with leading dot domain', GOOD({ email: 'alice@.com' })],
    ['TLD shorter than 2', GOOD({ email: 'alice@example.c' })],
    ['email with inner whitespace', GOOD({ email: 'ali ce@example.com' })],
    ['email local part > 64', GOOD({ email: longLocal })],
    ['email longer than 254', GOOD({ email: `a@${'b'.repeat(250)}.com` })],
    ['email missing', GOOD({ email: undefined })],
    ['full name > 60', GOOD({ fullName: 'x'.repeat(61) })],
    ['password too short', GOOD({ password: 'Abc123' })],
    ['password > 72 bytes', GOOD({ password: `a1${'b'.repeat(71)}` })],
    ['password > 72 bytes (multibyte)', GOOD({ password: `a1${'é'.repeat(36)}` })],
    ['password without digit', GOOD({ password: 'OnlyLetters' })],
    ['password without letter', GOOD({ password: '1234567890' })],
  ])('%s -> 400', async (_n, body) => {
    const res = await register(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
    expect(pool.calls).toHaveLength(0);
  });

  test('several problems are joined in one message', async () => {
    const res = await register({});
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/username.*; .*email.*; .*password/);
  });

  test('missing body is rejected', async () => {
    const res = await request(app).post('/register').set('X-Real-IP', nextIp());
    expect(res.status).toBe(400);
  });
});

describe('POST /register', () => {
  test('creates the account, a profile and a secure session cookie', async () => {
    stubInsertOk();
    const f = mockFetch([['POST', 'http://user/users', async () => ({ status: 201, body: { id: 12 } })]]);
    const res = await register(GOOD());
    expect(res.status).toBe(201);
    expect(res.body.account).toMatchObject({
      id: 5, userId: 12, username: 'alice_1', email: 'alice@example.com', fullName: 'Alice Smith', role: 'customer',
    });
    const cookie = res.headers['set-cookie'][0];
    expect(cookie).toMatch(/^sid=/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(JSON.parse(f.mock.calls[0][1].body)).toEqual({ name: 'Alice Smith' });
    const update = pool.calls.find(c => c.sql.includes('SET user_id'));
    expect(update.params).toEqual([12, 5]);
  });

  test('profile name falls back to the username', async () => {
    stubInsertOk();
    const f = mockFetch([['POST', '/users', async () => ({ status: 201, body: { id: 3 } })]]);
    await register(GOOD({ fullName: undefined }));
    expect(JSON.parse(f.mock.calls[0][1].body)).toEqual({ name: 'alice_1' });
    expect(pool.calls.find(c => c.sql.includes('INSERT')).params[2]).toBeNull();
  });

  test('user-service 500: account is still created with user_id null', async () => {
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    stubInsertOk();
    mockFetch([['POST', '/users', async () => ({ status: 500 })]]);
    const res = await register(GOOD());
    expect(res.status).toBe(201);
    expect(res.body.account.userId).toBeNull();
    expect(pool.calls.some(c => c.sql.includes('SET user_id'))).toBe(false);
    expect(errSpy).toHaveBeenCalled();
  });

  test('user-service unreachable: account is still created', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    stubInsertOk();
    mockFetch([['POST', '/users', async () => { throw new Error('ECONNREFUSED'); }]]);
    const res = await register(GOOD());
    expect(res.status).toBe(201);
    expect(res.body.account.userId).toBeNull();
  });

  test('duplicate email -> 409', async () => {
    pool.on('INSERT INTO auth_svc.accounts', () => Object.assign(new Error('dup'), { code: '23505', constraint: 'accounts_email_key' }));
    const res = await register(GOOD());
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'this email is already registered' });
  });

  test('duplicate username -> 409', async () => {
    pool.on('INSERT INTO auth_svc.accounts', () => Object.assign(new Error('dup'), { code: '23505', constraint: 'accounts_username_key' }));
    const res = await register(GOOD());
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'this username is already registered' });
  });

  test('duplicate without constraint name -> username', async () => {
    pool.on('INSERT INTO auth_svc.accounts', () => Object.assign(new Error('dup'), { code: '23505' }));
    const res = await register(GOOD());
    expect(res.body.error).toBe('this username is already registered');
  });

  test('other insert errors -> 500', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    pool.on('INSERT INTO auth_svc.accounts', () => new Error('boom'));
    const res = await register(GOOD());
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'internal error' });
  });

  test('11th registration from one IP -> 429 with Retry-After', async () => {
    stubInsertOk();
    mockFetch([['POST', '/users', async () => ({ status: 201, body: { id: 1 } })]]);
    const ip = nextIp();
    for (let i = 0; i < 10; i++) {
      expect((await register(GOOD({ username: `rate_${i}` }), ip)).status).toBe(201);
    }
    const res = await register(GOOD(), ip);
    expect(res.status).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(res.body.error).toMatch(/too many attempts/);
    // another client is unaffected
    expect((await register(GOOD())).status).toBe(201);
  });

  test('failed validations do not count against the rate limit', async () => {
    const ip = nextIp();
    for (let i = 0; i < 12; i++) expect((await register({}, ip)).status).toBe(400);
  });

  test('without X-Real-IP the socket address is used', async () => {
    const res = await request(app).post('/register').send({});
    expect(res.status).toBe(400);
  });
});

describe('POST /login', () => {
  const stubAccount = (over = {}) => {
    pool.on('FROM auth_svc.accounts WHERE username = $1', ([login]) => [
      accountRow({ username: login, password_hash: HASH, ...over }),
    ]);
    pool.on('UPDATE auth_svc.accounts SET last_login_at', ([id]) => [
      accountRow({ id, last_login_at: '2024-02-02T00:00:00.000Z' }),
    ]);
  };
  const login = (body, ip = nextIp()) => request(app).post('/login').set('X-Real-IP', ip).send(body);

  test.each([
    ['no body', {}],
    ['no password', { login: 'alice' }],
    ['no login', { password: 'Test12345' }],
  ])('%s -> 400', async (_n, body) => {
    expect((await login(body)).status).toBe(400);
  });

  test('missing body -> 400', async () => {
    expect((await request(app).post('/login')).status).toBe(400);
  });

  test('unknown account -> 401', async () => {
    const res = await login({ login: nextName(), password: 'Test12345' });
    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/invalid/);
  });

  test('wrong password -> 401', async () => {
    stubAccount();
    const res = await login({ login: nextName(), password: 'Wrong12345' });
    expect(res.status).toBe(401);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  test.each(['login', 'username', 'email'])('success with the %s field', async field => {
    stubAccount();
    const res = await login({ [field]: '  Alice@Example.com ', password: 'Test12345' });
    expect(res.status).toBe(200);
    expect(res.body.account.email).toBe('alice@example.com');
    expect(res.body.account.lastLoginAt).toBe('2024-02-02T00:00:00.000Z');
    expect(res.headers['set-cookie'][0]).toMatch(/^sid=.*HttpOnly.*Secure.*SameSite=Strict/);
    expect(pool.calls[0].params).toEqual(['alice@example.com']);
  });

  test('5 failed attempts then 429; other accounts and IPs are unaffected', async () => {
    stubAccount();
    const ip = nextIp();
    const name = nextName();
    for (let i = 0; i < 5; i++) {
      expect((await login({ login: name, password: 'Wrong12345' }, ip)).status).toBe(401);
    }
    const blocked = await login({ login: name, password: 'Test12345' }, ip);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect((await login({ login: name, password: 'Test12345' }, nextIp())).status).toBe(200);
    expect((await login({ login: nextName(), password: 'Test12345' }, ip)).status).toBe(200);
  });

  test('a successful login clears the failure counter', async () => {
    stubAccount();
    const ip = nextIp();
    const name = nextName();
    for (let i = 0; i < 4; i++) await login({ login: name, password: 'Wrong12345' }, ip);
    expect((await login({ login: name, password: 'Test12345' }, ip)).status).toBe(200);
    for (let i = 0; i < 4; i++) {
      expect((await login({ login: name, password: 'Wrong12345' }, ip)).status).toBe(401);
    }
    expect((await login({ login: name, password: 'Test12345' }, ip)).status).toBe(200);
  });

  test('an expired block window is lifted', async () => {
    stubAccount();
    const ip = nextIp();
    const name = nextName();
    const now = Date.now();
    const spy = jest.spyOn(Date, 'now').mockReturnValue(now);
    for (let i = 0; i < 5; i++) await login({ login: name, password: 'Wrong12345' }, ip);
    expect((await login({ login: name, password: 'Test12345' }, ip)).status).toBe(429);
    spy.mockReturnValue(now + 16 * 60_000);
    expect((await login({ login: name, password: 'Wrong12345' }, ip)).status).toBe(401);
    expect((await login({ login: name, password: 'Test12345' }, ip)).status).toBe(200);
  });
});

describe('POST /logout', () => {
  test('returns 204 and clears the cookie', async () => {
    const res = await request(app).post('/logout');
    expect(res.status).toBe(204);
    const cookie = res.headers['set-cookie'][0];
    expect(cookie).toMatch(/^sid=;/);
    expect(cookie).toMatch(/Expires=Thu, 01 Jan 1970/);
  });
});

describe('GET /me', () => {
  async function signIn() {
    pool.on('FROM auth_svc.accounts WHERE username = $1', ([l]) => [accountRow({ username: l, password_hash: HASH })]);
    pool.on('UPDATE auth_svc.accounts SET last_login_at', () => [accountRow()]);
    const res = await request(app).post('/login').set('X-Real-IP', nextIp()).send({ login: 'alice', password: 'Test12345' });
    const setCookie = res.headers['set-cookie'][0];
    return { cookie: setCookie.split(';')[0], token: decodeURIComponent(setCookie.split(';')[0].slice(4)) };
  }

  test('no token -> 401', async () => {
    const res = await request(app).get('/me');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'not signed in' });
  });

  test('cookie without sid -> 401', async () => {
    expect((await request(app).get('/me').set('Cookie', 'other=1; theme=dark')).status).toBe(401);
  });

  test('invalid token -> 401', async () => {
    const res = await request(app).get('/me').set('Authorization', 'Bearer not-a-jwt');
    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/session expired/);
    expect((await request(app).get('/me').set('Cookie', 'sid=garbage')).status).toBe(401);
  });

  test('valid cookie -> 200', async () => {
    const { cookie } = await signIn();
    pool.on('WHERE id = $1', ([id]) => (id === 5 ? [accountRow()] : []));
    const res = await request(app).get('/me').set('Cookie', `theme=dark; ${cookie}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 5, username: 'alice', userId: 12 });
  });

  test('valid Bearer token -> 200', async () => {
    const { token } = await signIn();
    pool.on('WHERE id = $1', () => [accountRow()]);
    const res = await request(app).get('/me').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.email).toBe('alice@example.com');
  });

  test('deleted account -> 401', async () => {
    const { cookie } = await signIn();
    pool.on('WHERE id = $1', () => []);
    const res = await request(app).get('/me').set('Cookie', cookie);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'account no longer exists' });
  });
});

describe('auth.log', () => {
  const logFile = path.join(LOG_DIR, 'auth.log');
  const readLog = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []);
  beforeEach(() => fs.rmSync(logFile, { force: true }));

  const stubAccount = () => {
    pool.on('FROM auth_svc.accounts WHERE username = $1', ([l]) => [accountRow({ username: l, password_hash: HASH })]);
    pool.on('UPDATE auth_svc.accounts SET last_login_at', () => [accountRow()]);
  };

  test('register, login success and failure, rate limits and logout are logged without secrets', async () => {
    stubInsertOk();
    mockFetch([['POST', '/users', async () => ({ status: 201, body: { id: 12 } })]]);
    const ip = nextIp();
    await register(GOOD({ username: 'logged_user', password: 'Secret123x' }), ip);
    stubAccount();
    const loginReq = (login, password, addr) => request(app).post('/login').set('X-Real-IP', addr).send({ login, password });
    await loginReq('alice', 'Test12345', ip);
    const name = nextName();
    for (let i = 0; i < 5; i++) await loginReq(name, 'Wrong12345', ip);
    await loginReq(name, 'Wrong12345', ip); // rate limited
    await request(app).post('/logout').set('X-Real-IP', ip);

    const lines = readLog();
    expect(lines.every(l => l.service === 'auth-service' && l.time)).toBe(true);
    expect(lines.find(l => l.event === 'register')).toMatchObject({
      accountId: 5, userId: 12, username: 'logged_user', fullName: 'Alice Smith', email: 'alice@example.com', role: 'customer', ip,
    });
    expect(lines.find(l => l.event === 'login' && l.success)).toMatchObject({ accountId: 5, username: 'alice', email: 'alice@example.com', ip });
    expect(lines.filter(l => l.event === 'login' && !l.success)).toHaveLength(5);
    expect(lines.find(l => l.event === 'login' && !l.success)).toMatchObject({ login: name, ip });
    expect(lines.find(l => l.event === 'rate_limited')).toMatchObject({ action: 'login', login: name, ip });
    expect(lines.at(-1)).toMatchObject({ event: 'logout', ip });
    const raw = fs.readFileSync(logFile, 'utf8');
    expect(raw).not.toContain('Secret123x');
    expect(raw).not.toContain('Test12345');
    expect(raw).not.toContain('Wrong12345');
    expect(raw).not.toContain('$2');
  });

  test('a failed login for an unknown account is logged', async () => {
    const ip = nextIp();
    await request(app).post('/login').set('X-Real-IP', ip).send({ login: 'nobody', password: 'Test12345' });
    expect(readLog()).toEqual([expect.objectContaining({ event: 'login', login: 'nobody', ip, success: false })]);
  });

  test('registration rate limit is logged', async () => {
    stubInsertOk();
    mockFetch([['POST', '/users', async () => ({ status: 201, body: { id: 1 } })]]);
    const ip = nextIp();
    for (let i = 0; i < 10; i++) await register(GOOD({ username: `lim_${i}` }), ip);
    fs.rmSync(logFile, { force: true });
    expect((await register(GOOD(), ip)).status).toBe(429);
    expect(readLog()).toEqual([expect.objectContaining({ event: 'rate_limited', action: 'register', ip })]);
  });
});

describe('admin bootstrap via ADMIN_USERNAMES', () => {
  const claimsOf = res => JSON.parse(Buffer.from(decodeURIComponent(res.headers['set-cookie'][0].split(';')[0].slice(4)).split('.')[1], 'base64url').toString());
  test('register promotes a listed username (case-insensitive) before the session starts', async () => {
    stubInsertOk();
    mockFetch([['POST', '/users', async () => ({ status: 201, body: { id: 12 } })]]);
    const res = await register(GOOD({ username: 'BOSS' }));
    expect(res.status).toBe(201);
    expect(res.body.account.role).toBe('admin');
    expect(claimsOf(res).role).toBe('admin');
    const update = pool.calls.find(c => c.sql.includes("SET role = 'admin'"));
    expect(update.params).toEqual([5]);
  });
  test('register leaves other usernames as customers', async () => {
    stubInsertOk();
    mockFetch([['POST', '/users', async () => ({ status: 201, body: { id: 12 } })]]);
    const res = await register(GOOD({ username: 'someone' }));
    expect(res.body.account.role).toBe('customer');
    expect(claimsOf(res).role).toBe('customer');
    expect(pool.calls.some(c => c.sql.includes("SET role = 'admin'"))).toBe(false);
  });
  const stubLogin = role => {
    pool.on('FROM auth_svc.accounts WHERE username = $1', ([l]) => [accountRow({ username: l, password_hash: HASH, role })]);
    pool.on('UPDATE auth_svc.accounts SET last_login_at', () => [accountRow({ username: 'root', role })]);
  };
  test('login promotes a listed username', async () => {
    stubLogin('customer');
    const res = await request(app).post('/login').set('X-Real-IP', nextIp()).send({ login: 'root', password: 'Test12345' });
    expect(res.body.account.role).toBe('admin');
    expect(claimsOf(res).role).toBe('admin');
    expect(pool.calls.filter(c => c.sql.includes("SET role = 'admin'"))).toHaveLength(1);
  });
  test('login of an existing admin does not write again', async () => {
    stubLogin('admin');
    const res = await request(app).post('/login').set('X-Real-IP', nextIp()).send({ login: 'root', password: 'Test12345' });
    expect(res.body.account.role).toBe('admin');
    expect(pool.calls.some(c => c.sql.includes("SET role = 'admin'"))).toBe(false);
  });
});
describe('admin endpoints', () => {
  const jwt = require('jsonwebtoken');
  const tokenFor = (id, over = {}) => jwt.sign({ sub: String(id), uid: 1, username: 'u', role: 'admin', ...over }, ENV.JWT_SECRET, { expiresIn: '1h' });
  const as = (id = 1) => ({ Cookie: `sid=${tokenFor(id)}` });
  // Current role in the DB by account id (the JWT claim is deliberately ignored).
  const roles = { 1: 'admin', 2: 'customer', 3: 'customer' };
  beforeEach(() => {
    roles[1] = 'admin';
    pool.on(/^SELECT .*FROM auth_svc.accounts WHERE id = \$1/s, ([id]) => (roles[id]
      ? [accountRow({ id, username: `u${id}`, role: roles[id] })] : []));
  });
  const routes = [
    ['get', '/admin/accounts'],
    ['patch', '/admin/accounts/2'],
    ['delete', '/admin/accounts/2'],
    ['get', '/admin/stats'],
  ];
  describe.each(routes)('%s %s access control', (method, url) => {
    test('no token -> 401', async () => {
      expect((await request(app)[method](url)).status).toBe(401);
    });
    test('invalid token -> 401', async () => {
      const res = await request(app)[method](url).set('Authorization', 'Bearer nope');
      expect(res.status).toBe(401);
      expect(res.body.error).toMatch(/session expired/);
    });
    test('deleted account -> 401', async () => {
      const res = await request(app)[method](url).set(as(99));
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'account no longer exists' });
    });
    test('customer -> 403', async () => {
      const res = await request(app)[method](url).set(as(2)).send({ role: 'admin' });
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: 'admin only' });
    });
    test('a demoted admin loses access even with an admin JWT', async () => {
      pool.on('count(*)::int AS total', () => [{ total: 0 }]);
      pool.on('UPDATE auth_svc.accounts SET role = $1', ([role, id]) => [accountRow({ id, role })]);
      pool.on('DELETE FROM auth_svc.accounts', () => [{ username: 'x' }]);
      pool.on('newLast24h', () => [{}]);
      expect((await request(app)[method](url).set('Authorization', `Bearer ${tokenFor(1)}`).send({ role: 'customer' })).status).not.toBe(403);
      roles[1] = 'customer';
      expect((await request(app)[method](url).set('Authorization', `Bearer ${tokenFor(1)}`).send({ role: 'customer' })).status).toBe(403);
    });
  });
  test('a database error in the guard -> 500', async () => {
    pool.reset();
    pool.on('WHERE id = $1', () => new Error('db down'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect((await request(app).get('/admin/stats').set(as(1))).status).toBe(500);
  });
  describe('GET /admin/accounts', () => {
    const stubList = () => {
      pool.on('count(*)::int AS total', () => [{ total: 7 }]);
      pool.on('ORDER BY created_at DESC', () => [accountRow({ id: 3 }), accountRow({ id: 2 })]);
    };
    test('defaults: limit 50, offset 0, newest first, public fields only', async () => {
      stubList();
      const res = await request(app).get('/admin/accounts').set(as(1));
      expect(res.status).toBe(200);
      expect(res.body.total).toBe(7);
      expect(res.body.accounts).toHaveLength(2);
      expect(res.body.accounts[0]).toMatchObject({ id: 3, username: 'alice', role: 'customer' });
      expect(res.body.accounts[0].password_hash).toBeUndefined();
      const list = pool.calls.find(c => c.sql.includes('ORDER BY created_at DESC'));
      expect(list.sql).not.toContain('ILIKE');
      expect(list.sql).toContain('LIMIT $1 OFFSET $2');
      expect(list.params).toEqual([50, 0]);
    });
    test('search is passed to SQL as an escaped ILIKE pattern, with limit and offset', async () => {
      stubList();
      await request(app).get('/admin/accounts').query({ q: ' 50%_x ', limit: '10', offset: '20' }).set(as(1));
      const list = pool.calls.find(c => c.sql.includes('ORDER BY created_at DESC'));
      expect(list.sql).toMatch(/username ILIKE \$1 OR email ILIKE \$1 OR full_name ILIKE \$1/);
      expect(list.sql).toContain('LIMIT $2 OFFSET $3');
      expect(list.params).toEqual(['%50\\%\\_x%', 10, 20]);
      const count = pool.calls.find(c => c.sql.includes('count(*)::int AS total'));
      expect(count.params).toEqual(['%50\\%\\_x%']);
    });
    test.each([
      [{ limit: '1000' }, [100, 0]],
      [{ limit: '0' }, [1, 0]],
      [{ limit: 'abc', offset: '-5' }, [50, 0]],
    ])('limit/offset %j are clamped', async (query, expected) => {
      stubList();
      await request(app).get('/admin/accounts').query(query).set(as(1));
      expect(pool.calls.find(c => c.sql.includes('ORDER BY created_at DESC')).params).toEqual(expected);
    });
  });
  describe('PATCH /admin/accounts/:id', () => {
    const patch = (id, body, who = 1) => request(app).patch(`/admin/accounts/${id}`).set(as(who)).send(body);
    beforeEach(() => {
      pool.on('UPDATE auth_svc.accounts SET role = $1', ([role, id]) => [accountRow({ id, role })]);
    });
    test('changes the role and returns the account', async () => {
      const res = await patch(2, { role: 'admin' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: 2, role: 'admin' });
      expect(pool.calls.find(c => c.sql.includes('SET role = $1')).params).toEqual(['admin', 2]);
    });
    test.each([[{ role: 'root' }], [{}], [undefined]])('invalid role %j -> 400', async body => {
      const res = await patch(2, body);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/role must be one of/);
    });
    test('an admin cannot change their own role', async () => {
      const res = await patch(1, { role: 'customer' });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/own role/);
      expect(pool.calls.some(c => c.sql.includes('SET role = $1'))).toBe(false);
    });
    test('unknown account -> 404', async () => {
      expect((await patch(77, { role: 'admin' })).status).toBe(404);
    });
    test('non-numeric id -> 400', async () => {
      expect((await patch('abc', { role: 'admin' })).status).toBe(400);
    });
  });
  describe('DELETE /admin/accounts/:id', () => {
    const del = (id, who = 1) => request(app).delete(`/admin/accounts/${id}`).set(as(who));
    test('deletes and returns 204', async () => {
      pool.on('DELETE FROM auth_svc.accounts', ([id]) => [{ username: `u${id}` }]);
      const res = await del(2);
      expect(res.status).toBe(204);
      expect(pool.calls.find(c => c.sql.startsWith('DELETE')).params).toEqual([2]);
    });
    test('an admin cannot delete themselves', async () => {
      const res = await del(1);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/own account/);
      expect(pool.calls.some(c => c.sql.startsWith('DELETE'))).toBe(false);
    });
    test('unknown account -> 404', async () => {
      expect((await del(77)).status).toBe(404);
    });
    test('non-numeric id -> 400', async () => {
      expect((await del('x1')).status).toBe(400);
    });
  });
  describe('GET /admin/stats', () => {
    test('returns the counters', async () => {
      const stats = { accounts: 4, admins: 1, customers: 3, newLast24h: 2, loginsLast24h: 3 };
      pool.on('newLast24h', () => [stats]);
      const res = await request(app).get('/admin/stats').set(as(1));
      expect(res.status).toBe(200);
      expect(res.body).toEqual(stats);
      expect(pool.calls.at(-1).sql).toContain('last_login_at');
    });
  });
  describe('auth.log', () => {
    const logFile = path.join(LOG_DIR, 'auth.log');
    const readLog = () => fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    beforeEach(() => fs.rmSync(logFile, { force: true }));
    test('role changes and deletions are logged', async () => {
      pool.on('UPDATE auth_svc.accounts SET role = $1', ([role, id]) => [accountRow({ id, role })]);
      pool.on('DELETE FROM auth_svc.accounts', () => [{ username: 'gone' }]);
      await request(app).patch('/admin/accounts/2').set(as(1)).send({ role: 'admin' });
      await request(app).delete('/admin/accounts/3').set(as(1));
      const lines = readLog();
      expect(lines[0]).toMatchObject({ event: 'role_change', by: 'u1', accountId: 2, from: 'customer', to: 'admin' });
      expect(lines[1]).toMatchObject({ event: 'account_delete', by: 'u1', accountId: 3, username: 'gone' });
    });
  });
});
