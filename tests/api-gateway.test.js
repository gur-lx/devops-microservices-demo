const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { loadService } = require('./helpers');

const JWT_SECRET = 'test-secret-at-least-16-chars';
const NAMES = ['USER', 'PRODUCT', 'ORDER', 'CART', 'INVENTORY', 'PAYMENT', 'NOTIFICATION', 'REVIEW', 'AUTH', 'SHIPPING', 'SEARCH', 'ANALYTICS'];

let backend;
let urlEnv;
let app;
const saved = { ...process.env };

const sign = (claims = {}) => jwt.sign({ sub: '7', uid: 42, username: 'guri', role: 'customer', ...claims }, JWT_SECRET);

function gatewayEnv(extra = {}) {
  return { ...urlEnv, JWT_SECRET, ...extra };
}

beforeAll(async () => {
  const echo = express();
  echo.use(express.json());
  echo.use((req, res) => res.json({
    method: req.method,
    path: req.originalUrl,
    headers: {
      'x-user-id': req.headers['x-user-id'],
      'x-account-id': req.headers['x-account-id'],
      'x-username': req.headers['x-username'],
      'x-user-role': req.headers['x-user-role'],
    },
    body: req.body,
  }));
  await new Promise(resolve => { backend = echo.listen(0, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${backend.address().port}`;
  urlEnv = Object.fromEntries(NAMES.map(n => [`${n}_SERVICE_URL`, url]));
  delete process.env.BUILD_VERSION;
  delete process.env.BUILD_DOMAIN;
  ({ app } = loadService('api-gateway', gatewayEnv()));
});

afterAll(async () => {
  await new Promise(resolve => backend.close(resolve));
  process.env = saved;
});

describe('api-gateway status endpoints', () => {
  test('GET /health', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', service: 'api-gateway' });
  });

  test('GET /version uses defaults when build env is unset', async () => {
    const res = await request(app).get('/version');
    expect(res.body).toEqual({ version: 'dev', domain: null, serviceCount: 12 });
  });

  test('GET /version reports BUILD_VERSION and BUILD_DOMAIN', async () => {
    const { app: other } = loadService('api-gateway', gatewayEnv({ BUILD_VERSION: '1.2.3', BUILD_DOMAIN: 'example.test' }));
    const res = await request(other).get('/version');
    expect(res.body).toEqual({ version: '1.2.3', domain: 'example.test', serviceCount: 12 });
    delete process.env.BUILD_VERSION;
    delete process.env.BUILD_DOMAIN;
  });

  test('GET /api-docs.json returns the OpenAPI spec', async () => {
    const res = await request(app).get('/api-docs.json');
    expect(res.status).toBe(200);
    expect(res.body.openapi || res.body.swagger).toBeDefined();
  });

  test('GET /api-docs/ returns HTML', async () => {
    const res = await request(app).get('/api-docs/');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/html/);
  });
});

describe('api-gateway path rewrites', () => {
  test.each([
    ['/api/users', '/users'],
    ['/api/products/5', '/products/5'],
    ['/api/orders', '/orders'],
    ['/api/inventory', '/inventory'],
    ['/api/payments', '/payments'],
    ['/api/notifications', '/notifications'],
    ['/api/reviews', '/reviews'],
    ['/api/shipments', '/shipments'],
    ['/api/search?q=x', '/search?q=x'],
    ['/api/stats', '/stats'],
    ['/api/health/order-service', '/health'],
    ['/api/health/user-service', '/health'],
  ])('GET %s -> %s', async (from, to) => {
    const res = await request(app).get(from);
    expect(res.status).toBe(200);
    expect(res.body.path).toBe(to);
  });

  test('/api/auth/login is rewritten to /login and allowed without a token', async () => {
    const res = await request(app).post('/api/auth/login').send({ username: 'a' });
    expect(res.status).toBe(200);
    expect(res.body.method).toBe('POST');
    expect(res.body.path).toBe('/login');
    expect(res.body.body).toEqual({ username: 'a' });
  });
});

describe('api-gateway authentication', () => {
  test('public GET works without a token and forged identity headers are stripped', async () => {
    const res = await request(app).get('/api/products').set('X-User-Id', '999').set('X-User-Role', 'admin');
    expect(res.status).toBe(200);
    expect(res.body.headers).toEqual({});
  });

  test.each([
    ['post', '/api/users'],
    ['get', '/api/cart'],
    ['get', '/api/cart/3'],
    ['get', '/api/orders/mine'],
    ['post', '/api/orders/checkout'],
  ])('%s %s without a token -> 401', async (method, path) => {
    const res = await request(app)[method](path);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'sign in required' });
  });

  test('invalid token -> 401 on a protected route', async () => {
    const res = await request(app).get('/api/cart').set('Authorization', 'Bearer garbage');
    expect(res.status).toBe(401);
  });

  test('token signed with another secret -> 401', async () => {
    const bad = jwt.sign({ sub: '7', uid: 42 }, 'another-secret-long-enough');
    const res = await request(app).get('/api/cart').set('Cookie', `sid=${bad}`);
    expect(res.status).toBe(401);
  });

  test('expired token -> 401', async () => {
    const expired = jwt.sign({ sub: '7', uid: 42 }, JWT_SECRET, { expiresIn: -10 });
    const res = await request(app).post('/api/users').set('Authorization', `Bearer ${expired}`);
    expect(res.status).toBe(401);
  });

  test('invalid token on a public route is treated as anonymous', async () => {
    const res = await request(app).get('/api/products').set('Authorization', 'Bearer garbage');
    expect(res.status).toBe(200);
    expect(res.body.headers).toEqual({});
  });

  test('valid token in the sid cookie injects identity headers and replaces forged ones', async () => {
    const res = await request(app)
      .get('/api/cart')
      .set('Cookie', `other=1; sid=${encodeURIComponent(sign())}`)
      .set('X-User-Id', '999');
    expect(res.status).toBe(200);
    expect(res.body.path).toBe('/cart');
    expect(res.body.headers).toEqual({
      'x-user-id': '42', 'x-account-id': '7', 'x-username': 'guri', 'x-user-role': 'customer',
    });
  });

  test('valid Bearer token injects identity headers on a write', async () => {
    const res = await request(app)
      .post('/api/orders/checkout')
      .set('Authorization', `Bearer ${sign()}`)
      .set('X-User-Id', '999')
      .send({ items: [1] });
    expect(res.status).toBe(200);
    expect(res.body.path).toBe('/orders/checkout');
    expect(res.body.body).toEqual({ items: [1] });
    expect(res.body.headers['x-user-id']).toBe('42');
    expect(res.body.headers['x-account-id']).toBe('7');
    expect(res.body.headers['x-username']).toBe('guri');
    expect(res.body.headers['x-user-role']).toBe('customer');
  });

  test('GET /api/payments/mine needs a session and is proxied with x-user-id', async () => {
    const anonymous = await request(app).get('/api/payments/mine');
    expect(anonymous.status).toBe(401);
    expect(anonymous.body).toEqual({ error: 'sign in required' });
    const res = await request(app).get('/api/payments/mine').set('Authorization', `Bearer ${sign()}`);
    expect(res.status).toBe(200);
    expect(res.body.path).toBe('/payments/mine');
    expect(res.body.headers['x-user-id']).toBe('42');
  });
  test('token without uid on a protected route -> 403', async () => {
    const token = jwt.sign({ sub: '7', username: 'guri' }, JWT_SECRET);
    const res = await request(app).get('/api/cart').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'account has no user profile' });
  });

  test('token without uid on a public route is allowed and sends no x-user-id', async () => {
    const token = jwt.sign({ sub: '7' }, JWT_SECRET);
    const res = await request(app).get('/api/products').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.headers['x-user-id']).toBeUndefined();
    expect(res.body.headers['x-account-id']).toBe('7');
    expect(res.body.headers['x-username']).toBe('');
    expect(res.body.headers['x-user-role']).toBe('customer');
  });

  test('role defaults to customer and a given role is forwarded', async () => {
    const noRole = jwt.sign({ sub: '7', uid: 42, username: 'guri' }, JWT_SECRET);
    let res = await request(app).get('/api/cart').set('Authorization', `Bearer ${noRole}`);
    expect(res.body.headers['x-user-role']).toBe('customer');
    res = await request(app).get('/api/cart').set('Authorization', `Bearer ${sign({ role: 'admin' })}`);
    expect(res.body.headers['x-user-role']).toBe('admin');
  });
});

describe('api-gateway startup validation', () => {
  let exitSpy;
  let errorSpy;
  beforeEach(() => {
    exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    exitSpy.mockRestore();
    errorSpy.mockRestore();
  });

  test('exits when JWT_SECRET is missing', () => {
    const prev = process.env.JWT_SECRET;
    delete process.env.JWT_SECRET;
    try {
      expect(() => loadService('api-gateway', { ...urlEnv })).toThrow('exit');
    } finally {
      process.env.JWT_SECRET = prev;
    }
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  test('exits when JWT_SECRET is shorter than 16 characters', () => {
    expect(() => loadService('api-gateway', gatewayEnv({ JWT_SECRET: 'short' }))).toThrow('exit');
    process.env.JWT_SECRET = JWT_SECRET;
  });
});

describe('api-gateway metrics', () => {
  test('GET /metrics exposes the gateway metrics, labelling proxied requests by api prefix', async () => {
    const { app: gw } = loadService('api-gateway', gatewayEnv());
    await request(gw).get('/api/products/5');
    await request(gw).get('/api/health/user-service');
    await request(gw).get('/api/nothing');
    await request(gw).get('/version');
    const res = await request(gw).get('/metrics');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain; version=0\.0\.4/);
    expect(res.text).toContain('http_requests_total{service="api-gateway",method="GET",route="/api/products",status="200"} 1');
    expect(res.text).toContain('route="/api/health",status="200"} 1');
    expect(res.text).toContain('route="unmatched",status="404"} 1');
    expect(res.text).toContain('route="/version",status="200"} 1');
    expect(res.text).toContain('process_uptime_seconds{service="api-gateway"}');
    expect(res.text).not.toContain('route="/metrics"');
  });
  test.each(['/api/auth/metrics', '/api/auth/metrics/', '/api/auth/%6Detrics', '/api/users/Metrics'])('%s is never proxied to a service', async url => {
    const res = await request(app).get(url).set('Cookie', `sid=${sign()}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'not found' });
  });
  test('an undecodable path is left to the normal routing', async () => {
    const res = await request(app).get('/api/auth/%E0%A4%A');
    expect(res.status).not.toBe(404);
  });
});
