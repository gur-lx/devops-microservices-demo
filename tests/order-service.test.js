const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { loadService, mockFetch } = require('./helpers');

const LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'order-logs-'));
const LOG_FILE = path.join(LOG_DIR, 'orders.log');
const readLog = () => (fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []);
const { app, pool, migrate } = loadService('order-service', {
  PAYMENT_SERVICE_URL: 'http://payment',
  LOG_DIR,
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
  fs.rmSync(LOG_FILE, { force: true });
  pool.reset();
  jest.restoreAllMocks();
});

describe('order-service', () => {
  test('migrate creates the schema', async () => {
    await migrate();
    expect(pool.calls[0].sql).toMatch(/ADD COLUMN IF NOT EXISTS payment_id INT/);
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
      expect(readLog()).toEqual([expect.objectContaining({ event: 'order', orderId: 9, userId: 4, product: 'Pen', quantity: 3 })]);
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
    const CARD = { number: '4242424242424242', expMonth: 12, expYear: 2030, cvc: '123', name: 'Alice Smith' };
    const PAYMENT = { id: 77, userId: 4, status: 'succeeded', brand: 'visa', last4: '4242', amount: 20.4 };
    const cartOk = ['GET', 'http://cart/cart', async () => ({ body: CART })];
    const reserveOk = ['POST', '/internal/reserve', async () => ({ body: {} })];
    const cartClear = jest.fn(async () => ({ status: 200, body: {} }));
    const release = jest.fn(async () => ({ body: {} }));
    const refund = jest.fn(async () => ({ body: { payment: { status: 'refunded' } } }));
    const releaseRoute = ['POST', '/internal/release', release];
    const refundRoute = ['POST', '/internal/refund', refund];
    const chargeRoute = responder => ['POST', 'http://payment/internal/charge', responder];
    const chargeOk = chargeRoute(async () => ({ status: 201, body: { payment: PAYMENT } }));
    const insertOk = () => pool.on('INSERT INTO order_svc.orders', params => [
      { ...ORDER, status: 'paid', product: params[1], quantity: params[2], unitPrice: params[3], checkoutRef: params[4], paymentId: params[5] },
    ]);
    const checkout = (body = { card: CARD }) => request(app).post('/orders/checkout').set(U).send(body);
    const base = [cartOk, reserveOk, releaseRoute, refundRoute, ['DELETE', 'http://cart/cart', cartClear]];

    beforeEach(() => {
      cartClear.mockClear();
      release.mockClear();
      refund.mockClear();
      jest.spyOn(console, 'error').mockImplementation(() => {});
    });

    test('401 without a user', async () => {
      expect((await request(app).post('/orders/checkout')).status).toBe(401);
    });

    test.each([['no body', undefined], ['no card', {}], ['string card', { card: 'visa' }], ['array card', { card: [] }]])(
      '%s -> 400 before the cart is read', async (_n, body) => {
        const f = mockFetch([]);
        const res = await request(app).post('/orders/checkout').set(U).send(body);
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: 'card details are required' });
        expect(f).not.toHaveBeenCalled();
      });

    test('cart-service not ok -> 502', async () => {
      mockFetch([['GET', 'http://cart/cart', async () => ({ status: 500 })]]);
      const res = await checkout();
      expect(res.status).toBe(502);
      expect(res.body.error).toMatch(/cart-service/);
    });

    test('empty cart -> 400', async () => {
      mockFetch([['GET', 'http://cart/cart', async () => ({ body: { items: [] } })]]);
      expect((await checkout()).status).toBe(400);
    });

    test('cart response without items -> 400', async () => {
      mockFetch([['GET', 'http://cart/cart', async () => ({ body: {} })]]);
      expect((await checkout()).status).toBe(400);
    });

    test('inventory 409 is passed through and the card is not charged', async () => {
      const f = mockFetch([cartOk, ['POST', '/internal/reserve', async () => ({ status: 409, body: { error: 'out of stock', product: 'Mouse' } })]]);
      const res = await checkout();
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'out of stock', product: 'Mouse' });
      expect(f.mock.calls.some(([u]) => u.includes('payment'))).toBe(false);
    });

    test('inventory 500 -> 502', async () => {
      mockFetch([cartOk, ['POST', '/internal/reserve', async () => ({ status: 500, invalidJson: true })]]);
      const res = await checkout();
      expect(res.status).toBe(502);
      expect(res.body.error).toMatch(/inventory-service/);
    });

    test('success charges the card, saves paid orders and clears the cart', async () => {
      insertOk();
      const charge = jest.fn(async () => ({ status: 201, body: { payment: PAYMENT } }));
      const f = mockFetch([cartOk, reserveOk, chargeRoute(charge), ['DELETE', 'http://cart/cart', cartClear]]);
      const res = await checkout();
      expect(res.status).toBe(201);
      expect(res.body.checkoutRef).toMatch(/^[0-9a-f-]{36}$/);
      expect(res.body.total).toBe(20.4);
      expect(res.body.payment).toEqual(PAYMENT);
      expect(res.body.orders).toHaveLength(2);
      expect(res.body.orders[0]).toMatchObject({ status: 'paid', paymentId: 77, checkoutRef: res.body.checkoutRef });
      expect(cartClear).toHaveBeenCalled();
      expect(charge.mock.calls[0][0]).toEqual({
        userId: 4, checkoutRef: res.body.checkoutRef, amount: 20.4, currency: 'USD', card: CARD,
      });
      const cartCall = f.mock.calls.find(([u]) => u === 'http://cart/cart');
      expect(cartCall[1].headers['X-User-Id']).toBe('4');
      const reserveBody = JSON.parse(f.mock.calls.find(([u]) => u.includes('reserve'))[1].body);
      expect(reserveBody.items).toEqual([{ product: 'Laptop', quantity: 2 }, { product: 'Mouse', quantity: 1 }]);
      const inserts = pool.calls.filter(c => c.sql.includes('INSERT INTO order_svc.orders'));
      expect(inserts[0].sql).toMatch(/'paid'/);
      expect(inserts[0].params).toEqual([4, 'Laptop', 2, 10.1, res.body.checkoutRef, 77]);
      const sqls = pool.calls.map(c => c.sql);
      expect(sqls[0]).toBe('BEGIN');
      expect(sqls.at(-1)).toBe('COMMIT');
    });

    test('orders.log has one checkout line and no card data', async () => {
      insertOk();
      mockFetch([cartOk, reserveOk, chargeOk, ['DELETE', 'http://cart/cart', cartClear]]);
      const res = await checkout();
      const lines = readLog();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        service: 'order-service', event: 'checkout', checkoutRef: res.body.checkoutRef, userId: 4, total: 20.4,
        currency: 'USD', status: 'paid', paymentId: 77,
        items: [{ product: 'Laptop', quantity: 2, unitPrice: 10.1 }, { product: 'Mouse', quantity: 1, unitPrice: 0.2 }],
      });
      const raw = fs.readFileSync(LOG_FILE, 'utf8');
      expect(raw).not.toContain(CARD.number);
      expect(raw).not.toContain(CARD.cvc);
    });

    test('402 releases the stock and returns the decline code', async () => {
      const f = mockFetch([...base, chargeRoute(async () => ({
        status: 402, body: { error: 'your card was declined', code: 'card_declined', payment: { id: 5, status: 'declined' } },
      }))]);
      const res = await checkout();
      expect(res.status).toBe(402);
      expect(res.body).toEqual({ error: 'your card was declined', code: 'card_declined' });
      expect(release).toHaveBeenCalledTimes(1);
      expect(release.mock.calls[0][0].items).toHaveLength(2);
      expect(pool.calls).toHaveLength(0);
      expect(cartClear).not.toHaveBeenCalled();
      expect(f.mock.calls.some(([u]) => u.includes('refund'))).toBe(false);
      expect(readLog()[0]).toMatchObject({ event: 'checkout', status: 'payment_declined', paymentId: 5, failureCode: 'card_declined' });
    });

    test('402 without a payment object is still handled', async () => {
      mockFetch([...base, chargeRoute(async () => ({ status: 402, body: { error: 'no funds', code: 'insufficient_funds' } }))]);
      const res = await checkout();
      expect(res.body.code).toBe('insufficient_funds');
      expect(readLog()[0].paymentId).toBeUndefined();
    });

    test('400 from payment-service releases the stock and returns 400', async () => {
      mockFetch([...base, chargeRoute(async () => ({ status: 400, body: { error: 'invalid card number' } }))]);
      const res = await checkout();
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid card number' });
      expect(release).toHaveBeenCalledTimes(1);
      expect(readLog()[0].status).toBe('payment_failed');
    });

    test('500 from payment-service releases the stock and returns 502', async () => {
      mockFetch([...base, chargeRoute(async () => ({ status: 500, invalidJson: true }))]);
      const res = await checkout();
      expect(res.status).toBe(502);
      expect(res.body).toEqual({ error: 'payment-service unavailable' });
      expect(release).toHaveBeenCalledTimes(1);
      expect(readLog()[0].status).toBe('payment_failed');
    });

    test('payment fetch throwing releases the stock and returns 502', async () => {
      mockFetch([...base, chargeRoute(async () => { throw new Error('timeout'); })]);
      const res = await checkout();
      expect(res.status).toBe(502);
      expect(res.body.error).toBe('payment-service unavailable');
      expect(release).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledWith('payment charge failed:', 'timeout');
    });

    test('save failure after the charge rolls back, releases the stock and refunds', async () => {
      pool.on('INSERT INTO order_svc.orders', () => new Error('insert failed'));
      mockFetch([...base, chargeOk]);
      const res = await checkout();
      expect(res.status).toBe(500);
      expect(pool.calls.map(c => c.sql)).toContain('ROLLBACK');
      expect(release).toHaveBeenCalledTimes(1);
      expect(refund).toHaveBeenCalledTimes(1);
      expect(refund.mock.calls[0][0]).toEqual({ paymentId: 77 });
      expect(cartClear).not.toHaveBeenCalled();
      expect(readLog()[0]).toMatchObject({ status: 'save_failed', paymentId: 77 });
    });

    test('release and refund failing are only logged', async () => {
      pool.on('INSERT INTO order_svc.orders', () => new Error('insert failed'));
      mockFetch([cartOk, reserveOk, chargeOk,
        ['POST', '/internal/release', async () => { throw new Error('net down'); }],
        ['POST', '/internal/refund', async () => { throw new Error('pay down'); }]]);
      const res = await checkout();
      expect(res.status).toBe(500);
      expect(console.error).toHaveBeenCalledWith('stock release failed:', 'net down');
      expect(console.error).toHaveBeenCalledWith('payment refund failed:', 'pay down');
    });

    test('refund answering with an error status is logged', async () => {
      pool.on('INSERT INTO order_svc.orders', () => new Error('insert failed'));
      mockFetch([cartOk, reserveOk, chargeOk, releaseRoute, ['POST', '/internal/refund', async () => ({ status: 500 })]]);
      expect((await checkout()).status).toBe(500);
      expect(console.error).toHaveBeenCalledWith('payment refund failed: HTTP', 500);
    });

    test('ROLLBACK failing is ignored', async () => {
      pool.on('INSERT INTO order_svc.orders', () => new Error('insert failed'));
      pool.on('ROLLBACK', () => new Error('rollback failed'));
      mockFetch([...base, chargeOk]);
      expect((await checkout()).status).toBe(500);
    });

    test('cart clear failing after checkout still returns 201', async () => {
      insertOk();
      mockFetch([cartOk, reserveOk, chargeOk, ['DELETE', 'http://cart/cart', async () => { throw new Error('cart gone'); }]]);
      const res = await checkout();
      expect(res.status).toBe(201);
      expect(console.error).toHaveBeenCalledWith('cart clear failed:', 'cart gone');
    });
  });
});
