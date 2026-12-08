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
