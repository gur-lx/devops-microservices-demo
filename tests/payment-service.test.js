const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { loadService } = require('./helpers');

const LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'paylog-'));
const { app, pool, migrate } = loadService('payment-service', { DATABASE_URL: 'postgres://test', LOG_DIR });
const LOG_FILE = path.join(LOG_DIR, 'payments.log');

const NOW = new Date();
const FUTURE_YEAR = NOW.getFullYear() + 3;
const CARD = { number: '4242 4242 4242 4242', expMonth: 12, expYear: FUTURE_YEAR, cvc: '123', name: 'Demo User' };
const REQ = { userId: 7, checkoutRef: 'ref-1', amount: 19.999, card: CARD };
const U = { 'X-User-Id': '7' };

const dbRow = (p, id = 1) => ({
  id,
  user_id: p[0],
  checkout_ref: p[1],
  amount: p[2],
  currency: p[3],
  status: p[4],
  card_brand: p[5],
  card_last4: p[6],
  exp_month: p[7],
  exp_year: p[8],
  cardholder: p[9],
  failure_code: p[10],
  created_at: '2030-01-01T00:00:00.000Z',
  refunded_at: null,
});

const charge = (body = REQ) => request(app).post('/internal/charge').send(body);
const withCard = patch => ({ ...REQ, card: { ...CARD, ...patch } });
const readLog = () => fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n').map(l => JSON.parse(l));

beforeEach(() => {
  pool.reset();
  pool.on('INSERT INTO payment_svc.payments', params => [dbRow(params)]);
  jest.restoreAllMocks();
  fs.rmSync(LOG_FILE, { force: true });
});

afterAll(() => fs.rmSync(LOG_DIR, { recursive: true, force: true }));

describe('payment-service', () => {
  test('migrate creates the schema, table and index', async () => {
    await migrate();
    expect(pool.calls[0].sql).toMatch(/CREATE SCHEMA IF NOT EXISTS payment_svc/);
    expect(pool.calls[0].sql).toMatch(/CREATE TABLE IF NOT EXISTS payment_svc.payments/);
    expect(pool.calls[0].sql).toMatch(/CREATE INDEX IF NOT EXISTS payments_user_id_idx/);
  });

  test('GET /health', async () => {
    let res = await request(app).get('/health');
    expect(res.body).toEqual({ status: 'ok', service: 'payment-service', db: 'up' });
    pool.on('SELECT 1', () => new Error('down'));
    res = await request(app).get('/health');
    expect(res.status).toBe(503);
  });

  describe('POST /internal/charge validation', () => {
    test.each([
      ['non-digit number', withCard({ number: '4242abcd42424242' }), /digits only/],
      ['number too short', withCard({ number: '4242424242' }), /13-19/],
      ['number too long', withCard({ number: '4242424242424242424 2' }), /13-19/],
      ['Luhn failure', withCard({ number: '4242424242424241' }), /invalid/],
      ['missing number', withCard({ number: undefined }), /digits only/],
      ['amex with 3-digit CVC', withCard({ number: '378282246310005', cvc: '123' }), /4 digits/],
      ['visa with 4-digit CVC', withCard({ cvc: '1234' }), /3 digits/],
      ['non-string CVC', withCard({ cvc: 123 }), /3 digits/],
      ['non-digit CVC', withCard({ cvc: '12a' }), /3 digits/],
      ['month 0', withCard({ expMonth: 0 }), /month/],
      ['month 13', withCard({ expMonth: 13 }), /month/],
      ['month not a number', withCard({ expMonth: 'ab' }), /month/],
      ['month fractional', withCard({ expMonth: 1.5 }), /month/],
      ['month of wrong type', withCard({ expMonth: null }), /month/],
      ['3-digit year', withCard({ expYear: 123 }), /year/],
      ['missing year', withCard({ expYear: undefined }), /year/],
      ['expired card', withCard({ expMonth: 1, expYear: 2020 }), /expired/],
      ['expired 2-digit year', withCard({ expMonth: 1, expYear: 20 }), /expired/],
      ['previous month', withCard({ expMonth: NOW.getMonth() === 0 ? 12 : NOW.getMonth(), expYear: NOW.getMonth() === 0 ? NOW.getFullYear() - 1 : NOW.getFullYear() }), /expired/],
      ['name too short', withCard({ name: ' A ' }), /name/],
      ['name too long', withCard({ name: 'x'.repeat(61) }), /name/],
      ['name missing', withCard({ name: undefined }), /name/],
      ['bad userId', { ...REQ, userId: 'x' }, /userId/],
      ['zero userId', { ...REQ, userId: 0 }, /userId/],
      ['missing checkoutRef', { ...REQ, checkoutRef: undefined }, /checkoutRef/],
      ['empty checkoutRef', { ...REQ, checkoutRef: '' }, /checkoutRef/],
      ['long checkoutRef', { ...REQ, checkoutRef: 'x'.repeat(37) }, /checkoutRef/],
      ['string amount', { ...REQ, amount: '5' }, /amount/],
      ['zero amount', { ...REQ, amount: 0 }, /amount/],
      ['negative amount', { ...REQ, amount: -3 }, /amount/],
      ['tiny amount', { ...REQ, amount: 0.001 }, /amount/],
      ['infinite amount', { ...REQ, amount: 1e999 }, /amount/],
      ['bad currency', { ...REQ, currency: 'US' }, /currency/],
      ['non-string currency', { ...REQ, currency: 5 }, /currency/],
      ['missing card', { ...REQ, card: undefined }, /card is required/],
      ['non-object card', { ...REQ, card: 'x' }, /card is required/],
    ])('%s -> 400 and nothing stored', async (_n, body, message) => {
      const res = await charge(body);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(message);
      expect(pool.calls).toHaveLength(0);
      expect(fs.existsSync(LOG_FILE)).toBe(false);
    });

    test('no body -> 400', async () => {
      const res = await request(app).post('/internal/charge');
      expect(res.status).toBe(400);
    });
  });

  describe('POST /internal/charge success', () => {
    test('stores a succeeded payment and never returns the number or CVC', async () => {
      const res = await charge();
      expect(res.status).toBe(201);
      expect(res.body.payment).toEqual({
        id: 1,
        userId: 7,
        checkoutRef: 'ref-1',
        amount: 20,
        currency: 'USD',
        status: 'succeeded',
        brand: 'visa',
        last4: '4242',
        expMonth: 12,
        expYear: FUTURE_YEAR,
        cardholder: 'Demo User',
        failureCode: null,
        createdAt: '2030-01-01T00:00:00.000Z',
        refundedAt: null,
      });
      const text = JSON.stringify(res.body);
      expect(text).not.toContain('4242424242424242');
      expect(text).not.toContain('123"');
      const insert = pool.calls[0];
      expect(insert.params).toEqual([7, 'ref-1', 20, 'USD', 'succeeded', 'visa', '4242', 12, FUTURE_YEAR, 'Demo User', null]);
      expect(JSON.stringify(insert.params)).not.toContain('4242424242424242');
    });

    test('accepts dashes, string month/year, 2-digit year, lower-case currency and trims the name', async () => {
      const res = await charge({
        ...REQ,
        currency: 'eur',
        card: { number: '4242-4242-4242-4242', expMonth: '06', expYear: '40', cvc: '999', name: '  Jane Doe  ' },
      });
      expect(res.status).toBe(201);
      expect(res.body.payment).toMatchObject({ currency: 'EUR', expMonth: 6, expYear: 2040, cardholder: 'Jane Doe' });
    });

    test('accepts a 4-digit year and a numeric card number', async () => {
      const res = await charge(withCard({ number: 4242424242424242, expYear: String(FUTURE_YEAR) }));
      expect(res.status).toBe(201);
      expect(res.body.payment.expYear).toBe(FUTURE_YEAR);
    });

    test('a card is valid through the end of the current month', async () => {
      const res = await charge(withCard({ expMonth: NOW.getMonth() + 1, expYear: NOW.getFullYear() }));
      expect(res.status).toBe(201);
    });

    test.each([
      ['visa', '4111111111111111', '123'],
      ['mastercard', '5555555555554444', '123'],
      ['mastercard', '2223003122003222', '123'],
      ['amex', '378282246310005', '1234'],
      ['amex', '341111111111111', '1234'],
      ['discover', '6011111111111117', '123'],
      ['discover', '6500000000000002', '123'],
      ['card', '3530111333300000', '123'],
      ['card', '30569309025904', '123'],
    ])('brand %s for %s', async (brand, number, cvc) => {
      const res = await charge(withCard({ number, cvc }));
      expect(res.status).toBe(201);
      expect(res.body.payment.brand).toBe(brand);
      expect(res.body.payment.last4).toBe(number.slice(-4));
    });
  });

  describe('POST /internal/charge declines', () => {
    test.each([
      ['4000000000000002', 'card_declined', 'card declined'],
      ['4000 0000 0000 9995', 'insufficient_funds', 'insufficient funds'],
    ])('%s -> 402 %s', async (number, code, message) => {
      const res = await charge(withCard({ number }));
      expect(res.status).toBe(402);
      expect(res.body).toMatchObject({ error: message, code });
      expect(res.body.payment).toMatchObject({ status: 'declined', failureCode: code });
      const insert = pool.calls[0];
      expect(insert.params[4]).toBe('declined');
      expect(insert.params[10]).toBe(code);
    });
  });

  describe('payments.log', () => {
    test('records a payment with the last 4 digits but never the number or CVC', async () => {
      await charge(withCard({ cvc: '737' }));
      const raw = fs.readFileSync(LOG_FILE, 'utf8');
      expect(raw).toContain('4242');
      expect(raw).not.toContain('4242424242424242');
      expect(raw).not.toContain('4242 4242');
      expect(raw).not.toContain('737');
      const [entry] = readLog();
      expect(entry).toMatchObject({
        service: 'payment-service',
        event: 'payment',
        paymentId: 1,
        userId: 7,
        checkoutRef: 'ref-1',
        amount: 20,
        currency: 'USD',
        status: 'succeeded',
        failureCode: null,
        brand: 'visa',
        last4: '4242',
        expMonth: 12,
        expYear: FUTURE_YEAR,
        cardholder: 'Demo User',
      });
      expect(entry.time).toEqual(expect.any(String));
    });

    test('records declined attempts and refunds', async () => {
      await charge(withCard({ number: '4000000000000002' }));
      pool.on('UPDATE payment_svc.payments', () => [{ ...dbRow([7, 'ref-1', 20, 'USD', 'refunded', 'visa', '4242', 12, 2030, 'Demo User', null]), refunded_at: 'now' }]);
      await request(app).post('/internal/refund').send({ paymentId: 1 });
      const lines = readLog();
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatchObject({ event: 'payment', status: 'declined', failureCode: 'card_declined', last4: '0002' });
      expect(lines[1]).toMatchObject({ event: 'refund', paymentId: 1, userId: 7, checkoutRef: 'ref-1', amount: 20 });
    });
  });

  describe('POST /internal/refund', () => {
    test('refunds a succeeded payment', async () => {
      pool.on('UPDATE payment_svc.payments', params => {
        expect(params).toEqual([5]);
        return [dbRow([7, 'ref-1', 20, 'USD', 'refunded', 'visa', '4242', 12, 2030, 'Demo User', null], 5)];
      });
      const res = await request(app).post('/internal/refund').send({ paymentId: 5 });
      expect(res.status).toBe(200);
      expect(res.body.payment).toMatchObject({ id: 5, status: 'refunded' });
      expect(pool.calls[0].sql).toMatch(/status = 'succeeded'/);
    });

    test('unknown or not refundable -> 404', async () => {
      const res = await request(app).post('/internal/refund').send({ paymentId: 99 });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'payment not found' });
    });

    test.each([[{ paymentId: 'x' }], [{ paymentId: 0 }], [{}]])('invalid id %j -> 400', async body => {
      const res = await request(app).post('/internal/refund').send(body);
      expect(res.status).toBe(400);
      expect(pool.calls).toHaveLength(0);
    });

    test('works without a body -> 400', async () => {
      expect((await request(app).post('/internal/refund')).status).toBe(400);
    });
  });

  describe('reads', () => {
    const row = { ...dbRow([7, 'ref-1', 20, 'USD', 'succeeded', 'visa', '4242', 12, 2030, 'Demo User', null], 3) };

    test('GET /payments returns public fields only', async () => {
      pool.on('FROM payment_svc.payments ORDER BY id DESC LIMIT 100', () => [row]);
      const res = await request(app).get('/payments');
      expect(res.status).toBe(200);
      expect(res.body).toEqual([
        { id: 3, amount: 20, currency: 'USD', status: 'succeeded', brand: 'visa', last4: '4242', createdAt: '2030-01-01T00:00:00.000Z' },
      ]);
      expect(JSON.stringify(res.body)).not.toContain('Demo User');
    });

    test('GET /payments/mine requires a user', async () => {
      const res = await request(app).get('/payments/mine');
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'sign in required' });
      expect((await request(app).get('/payments/mine').set('X-User-Id', 'abc')).status).toBe(401);
      expect(pool.calls).toHaveLength(0);
    });

    test('GET /payments/mine returns full payments of the caller', async () => {
      pool.on('WHERE user_id = $1', params => {
        expect(params).toEqual([7]);
        return [row];
      });
      const res = await request(app).get('/payments/mine').set(U);
      expect(res.status).toBe(200);
      expect(res.body[0]).toMatchObject({ id: 3, userId: 7, cardholder: 'Demo User', last4: '4242', amount: 20 });
    });

    test('GET /payments/:id found, missing and invalid', async () => {
      pool.on('WHERE id = $1', params => (params[0] === 3 ? [row] : []));
      const ok = await request(app).get('/payments/3');
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ id: 3, amount: 20, currency: 'USD', status: 'succeeded', brand: 'visa', last4: '4242', createdAt: '2030-01-01T00:00:00.000Z' });
      expect((await request(app).get('/payments/4')).status).toBe(404);
      const calls = pool.calls.length;
      const bad = await request(app).get('/payments/abc');
      expect(bad.status).toBe(404);
      expect(bad.body).toEqual({ error: 'not found' });
      expect(pool.calls).toHaveLength(calls);
    });
  });

  test('database errors -> 500', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    pool.reset();
    pool.on('payment_svc.payments', () => new Error('db down'));
    expect((await charge()).status).toBe(500);
    expect((await request(app).get('/payments')).status).toBe(500);
    expect((await request(app).get('/payments/mine').set(U)).status).toBe(500);
    expect((await request(app).get('/payments/1')).status).toBe(500);
    expect((await request(app).post('/internal/refund').send({ paymentId: 1 })).status).toBe(500);
  });
});
