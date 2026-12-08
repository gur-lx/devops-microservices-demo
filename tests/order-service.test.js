const request = require('supertest');
const { loadService, mockFetch } = require('./helpers');

const { app, pool, migrate } = loadService('order-service', {
  DATABASE_URL: 'postgres://test',
  CART_SERVICE_URL: 'http://cart',
  INVENTORY_SERVICE_URL: 'http://inventory',
});

const U = { 'X-User-Id': '4' };
const ORDER = { id: 1, userId: 4, product: 'Laptop', quantity: 2, status: 'confirmed', unitPrice: 10.1, checkoutRef: 'r' };
const CART = {
  items: [
    { name: 'Laptop', quantity: 2, price: 10.1 },
    { name: 'Mouse', quantity: 1, price: 0.2 },
  ],
};

beforeEach(() => {
  pool.reset();
  jest.restoreAllMocks();
});

describe('order-service', () => {
  test('migrate creates the schema', async () => {
    await migrate();
    expect(pool.calls[0].sql).toMatch(/CREATE TABLE IF NOT EXISTS order_svc.orders/);
  });

  test('GET /health', async () => {
    expect((await request(app).get('/health')).body).toEqual({ status: 'ok', service: 'order-service', db: 'up' });
    pool.on('SELECT 1', () => new Error('down'));
    expect((await request(app).get('/health')).status).toBe(503);
  });

  test('GET /orders lists all orders', async () => {
    pool.on('FROM order_svc.orders ORDER BY id', () => [ORDER]);
    const res = await request(app).get('/orders');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([ORDER]);
  });

  test('GET /orders/mine', async () => {
    pool.on('WHERE user_id = $1', params => (params[0] === 4 ? [ORDER] : []));
    expect((await request(app).get('/orders/mine')).status).toBe(401);
    const res = await request(app).get('/orders/mine').set(U);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([ORDER]);
  });

  test('GET /orders/:id found, missing and invalid', async () => {
    pool.on('WHERE id = $1', ([id]) => (id === 1 ? [ORDER] : []));
    expect((await request(app).get('/orders/1')).body).toEqual(ORDER);
    expect((await request(app).get('/orders/2')).status).toBe(404);
    expect((await request(app).get('/orders/abc')).status).toBe(404);
  });

  describe('POST /orders', () => {
    beforeEach(() => {
      pool.on('INSERT INTO order_svc.orders', params => [{ id: 9, userId: params[0], product: params[1], quantity: params[2] }]);
    });

    test('takes the user id from the header', async () => {
      const res = await request(app).post('/orders').set(U).send({ product: '  Pen  ', quantity: 3 });
      expect(res.status).toBe(201);
      expect(res.body).toEqual({ id: 9, userId: 4, product: 'Pen', quantity: 3 });
    });

    test('header wins over body userId', async () => {
      const res = await request(app).post('/orders').set(U).send({ userId: 8, product: 'Pen', quantity: 1 });
      expect(res.body.userId).toBe(4);
    });

    test('takes the user id from the body without a header', async () => {
      const res = await request(app).post('/orders').send({ userId: 8, product: 'Pen', quantity: 1 });
      expect(res.status).toBe(201);
      expect(res.body.userId).toBe(8);
    });

    test.each([
      ['no user', { product: 'Pen', quantity: 1 }],
      ['non-integer user', { userId: 1.5, product: 'Pen', quantity: 1 }],
      ['zero user', { userId: 0, product: 'Pen', quantity: 1 }],
      ['missing product', { userId: 1, quantity: 1 }],
      ['blank product', { userId: 1, product: '   ', quantity: 1 }],
      ['non-string product', { userId: 1, product: 5, quantity: 1 }],
      ['zero quantity', { userId: 1, product: 'Pen', quantity: 0 }],
      ['fractional quantity', { userId: 1, product: 'Pen', quantity: 1.5 }],
    ])('%s -> 400', async (_n, body) => {
      const res = await request(app).post('/orders').send(body);
      expect(res.status).toBe(400);
    });

    test('empty request body -> 400', async () => {
      expect((await request(app).post('/orders')).status).toBe(400);
    });
  });

  describe('POST /orders/checkout', () => {
    const cartOk = ['GET', 'http://cart/cart', async () => ({ body: CART })];
    const reserveOk = ['POST', '/internal/reserve', async () => ({ body: {} })];
    const cartClear = jest.fn(async () => ({ status: 200, body: {} }));
    const insertOk = () => pool.on('INSERT INTO order_svc.orders', params => [
      { ...ORDER, product: params[1], quantity: params[2], unitPrice: params[3], checkoutRef: params[4] },
    ]);

    beforeEach(() => cartClear.mockClear());

    test('401 without a user', async () => {
      expect((await request(app).post('/orders/checkout')).status).toBe(401);
    });

    test('cart-service not ok -> 502', async () => {
      mockFetch([['GET', 'http://cart/cart', async () => ({ status: 500 })]]);
      const res = await request(app).post('/orders/checkout').set(U);
      expect(res.status).toBe(502);
      expect(res.body.error).toMatch(/cart-service/);
    });

    test('empty cart -> 400', async () => {
      mockFetch([['GET', 'http://cart/cart', async () => ({ body: { items: [] } })]]);
      expect((await request(app).post('/orders/checkout').set(U)).status).toBe(400);
    });

    test('cart response without items -> 400', async () => {
      mockFetch([['GET', 'http://cart/cart', async () => ({ body: {} })]]);
      expect((await request(app).post('/orders/checkout').set(U)).status).toBe(400);
    });

    test('inventory 409 is passed through', async () => {
      mockFetch([cartOk, ['POST', '/internal/reserve', async () => ({ status: 409, body: { error: 'out of stock', product: 'Mouse' } })]]);
      const res = await request(app).post('/orders/checkout').set(U);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'out of stock', product: 'Mouse' });
    });

    test('inventory 500 -> 502', async () => {
      mockFetch([cartOk, ['POST', '/internal/reserve', async () => ({ status: 500, invalidJson: true })]]);
      const res = await request(app).post('/orders/checkout').set(U);
      expect(res.status).toBe(502);
      expect(res.body.error).toMatch(/inventory-service/);
    });

    test('success creates orders and clears the cart', async () => {
      insertOk();
      const f = mockFetch([cartOk, reserveOk, ['DELETE', 'http://cart/cart', cartClear]]);
      const res = await request(app).post('/orders/checkout').set(U);
      expect(res.status).toBe(201);
      expect(res.body.checkoutRef).toMatch(/^[0-9a-f-]{36}$/);
      expect(res.body.total).toBe(20.4);
      expect(res.body.orders).toHaveLength(2);
      expect(cartClear).toHaveBeenCalled();
      const cartCall = f.mock.calls.find(([u]) => u === 'http://cart/cart');
      expect(cartCall[1].headers['X-User-Id']).toBe('4');
      const reserveBody = JSON.parse(f.mock.calls.find(([u]) => u.includes('reserve'))[1].body);
      expect(reserveBody.items).toEqual([{ product: 'Laptop', quantity: 2 }, { product: 'Mouse', quantity: 1 }]);
      const sqls = pool.calls.map(c => c.sql);
      expect(sqls[0]).toBe('BEGIN');
      expect(sqls.at(-1)).toBe('COMMIT');
    });

    test('INSERT failure rolls back and releases the stock', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      pool.on('INSERT INTO order_svc.orders', () => new Error('insert failed'));
      const release = jest.fn(async () => ({ body: {} }));
      mockFetch([cartOk, reserveOk, ['POST', '/internal/release', release], ['DELETE', 'http://cart/cart', cartClear]]);
      const res = await request(app).post('/orders/checkout').set(U);
      expect(res.status).toBe(500);
      expect(pool.calls.map(c => c.sql)).toContain('ROLLBACK');
      expect(release).toHaveBeenCalledTimes(1);
      expect(release.mock.calls[0][0].items).toHaveLength(2);
      expect(cartClear).not.toHaveBeenCalled();
    });

    test('release itself failing still returns 500 and logs', async () => {
      const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      pool.on('INSERT INTO order_svc.orders', () => new Error('insert failed'));
      mockFetch([cartOk, reserveOk, ['POST', '/internal/release', async () => { throw new Error('net down'); }]]);
      const res = await request(app).post('/orders/checkout').set(U);
      expect(res.status).toBe(500);
      expect(errSpy).toHaveBeenCalledWith('stock release failed:', 'net down');
    });

    test('ROLLBACK failing is ignored', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      pool.on('INSERT INTO order_svc.orders', () => new Error('insert failed'));
      pool.on('ROLLBACK', () => new Error('rollback failed'));
      mockFetch([cartOk, reserveOk, ['POST', '/internal/release', async () => ({ body: {} })]]);
      expect((await request(app).post('/orders/checkout').set(U)).status).toBe(500);
    });

    test('cart clear failing after checkout still returns 201', async () => {
      const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      insertOk();
      mockFetch([cartOk, reserveOk, ['DELETE', 'http://cart/cart', async () => { throw new Error('cart gone'); }]]);
      const res = await request(app).post('/orders/checkout').set(U);
      expect(res.status).toBe(201);
      expect(errSpy).toHaveBeenCalledWith('cart clear failed:', 'cart gone');
    });
  });
});
