const request = require('supertest');
const { loadService, mockFetch } = require('./helpers');

const { app } = loadService('analytics-service', {
  USER_SERVICE_URL: 'http://user',
  ORDER_SERVICE_URL: 'http://order',
  PRODUCT_SERVICE_URL: 'http://product',
  AUTH_SERVICE_URL: 'http://auth',
});

const orders = [
  { product: 'Keyboard', quantity: 2, unitPrice: 10 },
  { product: 'MOUSE', quantity: 1 },
  { product: 'Ghost', quantity: 5 },
  { product: 'Keyboard' },
];
const products = [{ name: 'Keyboard', price: 29.99 }, { name: 'Mouse', price: 14.99 }];

const routes = (overrides = {}) => [
  ['GET', 'http://user/users', overrides.user || (async () => ({ body: [{ id: 1 }, { id: 2 }] }))],
  ['GET', 'http://order/orders', overrides.order || (async () => ({ body: orders }))],
  ['GET', 'http://product/products', overrides.product || (async () => ({ body: products }))],
  ['GET', 'http://auth/accounts/count', overrides.auth || (async () => ({ body: { count: 7 } }))],
];

afterEach(() => {
  delete global.fetch;
});

describe('analytics-service', () => {
  test('GET /health without a database', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', service: 'analytics-service' });
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  test('GET /stats with every service up', async () => {
    mockFetch(routes());
    const res = await request(app).get('/stats');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      totalUsers: 2,
      totalOrders: 4,
      totalProducts: 2,
      totalRevenue: 34.99,
      registeredAccounts: 7,
      sources: { 'user-service': 'up', 'order-service': 'up', 'product-service': 'up', 'auth-service': 'up' },
    });
    expect(typeof res.body.uptimeSeconds).toBe('number');
  });

  test('a service answering HTTP 500 is down and its numbers are null', async () => {
    mockFetch(routes({ order: async () => ({ status: 500, body: {} }) }));
    const res = await request(app).get('/stats');
    expect(res.body.sources['order-service']).toBe('down');
    expect(res.body.totalOrders).toBeNull();
    expect(res.body.totalRevenue).toBeNull();
    expect(res.body.totalUsers).toBe(2);
  });

  test('a service that throws is down', async () => {
    mockFetch(routes({
      product: async () => { throw new Error('refused'); },
      user: async () => { throw new Error('refused'); },
    }));
    const res = await request(app).get('/stats');
    expect(res.body.sources['product-service']).toBe('down');
    expect(res.body.totalProducts).toBeNull();
    expect(res.body.totalUsers).toBeNull();
    expect(res.body.totalRevenue).toBeNull();
    expect(res.body.totalOrders).toBe(4);
  });

  test('missing accounts count gives null', async () => {
    mockFetch(routes({ auth: async () => ({ body: {} }) }));
    const res = await request(app).get('/stats');
    expect(res.body.registeredAccounts).toBeNull();
    expect(res.body.sources['auth-service']).toBe('up');
  });

  test('accounts service down gives null', async () => {
    mockFetch(routes({ auth: async () => ({ status: 503, body: {} }) }));
    const res = await request(app).get('/stats');
    expect(res.body.registeredAccounts).toBeNull();
    expect(res.body.sources['auth-service']).toBe('down');
  });
});
