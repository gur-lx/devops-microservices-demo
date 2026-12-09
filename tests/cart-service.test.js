const request = require('supertest');
const { loadService, mockFetch } = require('./helpers');

const { app, pool, migrate } = loadService('cart-service', {
  DATABASE_URL: 'postgres://test',
  PRODUCT_SERVICE_URL: 'http://product',
});

const PRODUCTS = [
  { id: 1, name: 'Laptop', icon: 'L', category: 'tech', price: 10.10 },
  { id: 2, name: 'Mouse', icon: 'M', category: 'tech', price: 0.2 },
];
const U = { 'X-User-Id': '7' };

beforeEach(() => {
  pool.reset();
  jest.restoreAllMocks();
});

describe('cart-service', () => {
  test('migrate creates the schema', async () => {
    await migrate();
    expect(pool.calls[0].sql).toMatch(/CREATE TABLE IF NOT EXISTS cart_svc.cart_items/);
  });

  test('GET /health', async () => {
    let res = await request(app).get('/health');
    expect(res.body).toEqual({ status: 'ok', service: 'cart-service', db: 'up' });
    pool.on('SELECT 1', () => new Error('down'));
    res = await request(app).get('/health');
    expect(res.status).toBe(503);
  });

  test('requireUser rejects missing and invalid X-User-Id', async () => {
    expect((await request(app).get('/cart')).status).toBe(401);
    expect((await request(app).get('/cart').set('X-User-Id', 'abc')).status).toBe(401);
    expect((await request(app).get('/cart').set('X-User-Id', '0')).status).toBe(401);
  });

  test('GET /cart is empty without calling product-service', async () => {
    const f = mockFetch([]);
    const res = await request(app).get('/cart').set(U);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: [], count: 0, subtotal: 0 });
    expect(f).not.toHaveBeenCalled();
  });

  test('GET /cart prices lines and drops products that no longer exist', async () => {
    pool.on('FROM cart_svc.cart_items WHERE user_id', params => {
      expect(params).toEqual([7]);
      return [
        { product_id: 1, quantity: 3 },
        { product_id: 2, quantity: 2 },
        { product_id: 99, quantity: 5 },
      ];
    });
    mockFetch([['GET', 'http://product/products', async () => ({ body: PRODUCTS })]]);
    const res = await request(app).get('/cart').set(U);
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.items[0]).toEqual({
      productId: 1, name: 'Laptop', icon: 'L', category: 'tech', price: 10.1, quantity: 3, lineTotal: 30.3,
    });
    expect(res.body.items[1].lineTotal).toBe(0.4);
    expect(res.body.count).toBe(5);
    expect(res.body.subtotal).toBe(30.7);
  });

  test('GET /cart returns 500 when product-service fails', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    pool.on('FROM cart_svc.cart_items WHERE user_id', () => [{ product_id: 1, quantity: 1 }]);
    mockFetch([['GET', '/products', async () => ({ status: 503 })]]);
    expect((await request(app).get('/cart').set(U)).status).toBe(500);
  });

  describe('POST /cart', () => {
    test.each([
      ['missing productId', {}],
      ['invalid productId', { productId: 'x' }],
      ['quantity 0', { productId: 1, quantity: 0 }],
      ['quantity 21', { productId: 1, quantity: 21 }],
      ['non-integer quantity', { productId: 1, quantity: 1.5 }],
      ['string quantity', { productId: 1, quantity: '2' }],
    ])('%s -> 400', async (_n, body) => {
      const f = mockFetch([]);
      const res = await request(app).post('/cart').set(U).send(body);
      expect(res.status).toBe(400);
      expect(f).not.toHaveBeenCalled();
    });

    test('works without a JSON body (-> 400)', async () => {
      expect((await request(app).post('/cart').set(U)).status).toBe(400);
    });

    test('unknown product -> 404', async () => {
      mockFetch([['GET', '/products/5', async () => ({ status: 404 })]]);
      const res = await request(app).post('/cart').set(U).send({ productId: 5 });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'product not found' });
      expect(pool.calls).toHaveLength(0);
    });

    test('product-service 500 -> 500', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      mockFetch([['GET', '/products/1', async () => ({ status: 500 })]]);
      const res = await request(app).post('/cart').set(U).send({ productId: 1 });
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'internal error' });
    });

    test('success uses quantity 1 by default and returns the cart', async () => {
      pool.on('FROM cart_svc.cart_items WHERE user_id', () => [{ product_id: 1, quantity: 1 }]);
      mockFetch([
        ['GET', '/products/1', async () => ({ body: PRODUCTS[0] })],
        ['GET', 'http://product/products', async () => ({ body: PRODUCTS })],
      ]);
      const res = await request(app).post('/cart').set(U).send({ productId: 1 });
      expect(res.status).toBe(201);
      expect(res.body.count).toBe(1);
      const insert = pool.calls.find(c => c.sql.includes('INSERT INTO cart_svc.cart_items'));
      expect(insert.params).toEqual([7, 1, 1]);
    });

    test('success with explicit quantity', async () => {
      mockFetch([['GET', '/products/2', async () => ({ body: PRODUCTS[1] })]]);
      const res = await request(app).post('/cart').set(U).send({ productId: 2, quantity: 20 });
      expect(res.status).toBe(201);
      expect(pool.calls.find(c => c.sql.includes('INSERT')).params).toEqual([7, 2, 20]);
    });
  });

  describe('PATCH /cart/:productId', () => {
    test.each([
      ['/cart/abc', { quantity: 1 }],
      ['/cart/1', {}],
      ['/cart/1', { quantity: -1 }],
      ['/cart/1', { quantity: 21 }],
      ['/cart/1', { quantity: 1.5 }],
    ])('%s %j -> 400', async (url, body) => {
      expect((await request(app).patch(url).set(U).send(body)).status).toBe(400);
    });

    test('invalid without body -> 400', async () => {
      expect((await request(app).patch('/cart/1').set(U)).status).toBe(400);
    });

    test('quantity 0 deletes the line', async () => {
      const res = await request(app).patch('/cart/1').set(U).send({ quantity: 0 });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ items: [], count: 0, subtotal: 0 });
      expect(pool.calls[0].sql).toMatch(/DELETE FROM cart_svc.cart_items/);
      expect(pool.calls[0].params).toEqual([7, 1]);
    });

    test('item not in cart -> 404', async () => {
      pool.on('UPDATE cart_svc.cart_items', () => ({ rows: [], rowCount: 0 }));
      const res = await request(app).patch('/cart/1').set(U).send({ quantity: 3 });
      expect(res.status).toBe(404);
    });

    test('success updates the quantity', async () => {
      pool.on('UPDATE cart_svc.cart_items', () => ({ rows: [], rowCount: 1 }));
      pool.on('SELECT product_id', () => [{ product_id: 1, quantity: 3 }]);
      mockFetch([['GET', 'http://product/products', async () => ({ body: PRODUCTS })]]);
      const res = await request(app).patch('/cart/1').set(U).send({ quantity: 3 });
      expect(res.status).toBe(200);
      expect(res.body.items[0].quantity).toBe(3);
      expect(pool.calls[0].params).toEqual([7, 1, 3]);
    });
  });

  describe('DELETE', () => {
    test('/cart/:id with invalid id -> 404', async () => {
      const res = await request(app).delete('/cart/abc').set(U);
      expect(res.status).toBe(404);
      expect(pool.calls).toHaveLength(0);
    });

    test('/cart/:id removes the line', async () => {
      const res = await request(app).delete('/cart/2').set(U);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ items: [], count: 0, subtotal: 0 });
      expect(pool.calls[0].params).toEqual([7, 2]);
    });

    test('/cart clears the cart', async () => {
      const res = await request(app).delete('/cart').set(U);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ items: [], count: 0, subtotal: 0 });
      expect(pool.calls[0].sql).toMatch(/DELETE FROM cart_svc.cart_items WHERE user_id/);
      expect(pool.calls[0].params).toEqual([7]);
    });
  });
});

describe('metrics', () => {
  test('GET /metrics exposes request metrics', async () => {
    await request(app).get('/health');
    const res = await request(app).get('/metrics');
    expect(res.status).toBe(200);
    expect(res.text).toContain('http_requests_total');
    expect(res.text).toContain('process_uptime_seconds{service="cart-service"}');
  });
});
