const request = require('supertest');
const { loadService } = require('./helpers');

const { app, pool, migrate } = loadService('inventory-service', { DATABASE_URL: 'postgres://test' });

const UPDATE = 'UPDATE inventory_svc.inventory SET stock = stock - $2';
const items = [{ product: 'Keyboard', quantity: 2 }, { product: 'Mouse', quantity: 1 }];
const sqls = () => pool.calls.map(c => c.sql);

beforeEach(() => pool.reset());

describe('inventory-service', () => {
  test('migrate creates the table and seeds starting stock', async () => {
    await migrate();
    expect(pool.calls[0].sql).toMatch(/CREATE TABLE IF NOT EXISTS inventory_svc.inventory/);
    expect(pool.calls.filter(c => /INSERT INTO inventory_svc.inventory/.test(c.sql))).toHaveLength(12);
  });

  test('GET /health', async () => {
    expect((await request(app).get('/health')).body.db).toBe('up');
    pool.on('SELECT 1', () => new Error('down'));
    expect((await request(app).get('/health')).status).toBe(503);
  });

  test('GET /inventory lists stock', async () => {
    pool.on('ORDER BY id', () => [{ id: 1, product: 'Keyboard', stock: 5 }]);
    const res = await request(app).get('/inventory');
    expect(res.body).toEqual([{ id: 1, product: 'Keyboard', stock: 5 }]);
  });

  test('GET /inventory/:id found, missing, invalid', async () => {
    pool.on('WHERE id = $1', ([id]) => (id === 1 ? [{ id: 1, product: 'Keyboard', stock: 5 }] : []));
    expect((await request(app).get('/inventory/1')).body.stock).toBe(5);
    expect((await request(app).get('/inventory/2')).status).toBe(404);
    expect((await request(app).get('/inventory/abc')).status).toBe(404);
  });

  describe('POST /internal/reserve', () => {
    test.each([
      ['missing items', {}],
      ['empty array', { items: [] }],
      ['more than 50 items', { items: Array.from({ length: 51 }, () => ({ product: 'A', quantity: 1 })) }],
      ['zero quantity', { items: [{ product: 'A', quantity: 0 }] }],
      ['fractional quantity', { items: [{ product: 'A', quantity: 1.5 }] }],
      ['missing product', { items: [{ quantity: 1 }] }],
    ])('rejects %s', async (_name, body) => {
      const res = await request(app).post('/internal/reserve').send(body);
      expect(res.status).toBe(400);
      expect(pool.calls).toHaveLength(0);
    });

    test('reserves all items and commits', async () => {
      pool.on(UPDATE, () => ({ rows: [], rowCount: 1 }));
      const res = await request(app).post('/internal/reserve').send({ items });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ reserved: items });
      expect(sqls()[0]).toBe('BEGIN');
      expect(sqls()).toContain('COMMIT');
      expect(sqls()).not.toContain('ROLLBACK');
    });

    test('409 with available stock when an item is short', async () => {
      pool.on(UPDATE, ([product]) => ({ rows: [], rowCount: product === 'Keyboard' ? 1 : 0 }));
      pool.on('SELECT stock', () => [{ stock: 3 }]);
      const res = await request(app).post('/internal/reserve').send({ items });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ product: 'Mouse', available: 3 });
      expect(sqls()).toContain('ROLLBACK');
      expect(sqls()).not.toContain('COMMIT');
    });

    test('409 with available 0 when the product has no row', async () => {
      const res = await request(app).post('/internal/reserve').send({ items: [items[0]] });
      expect(res.status).toBe(409);
      expect(res.body.available).toBe(0);
    });

    test('500 and rollback when a query throws', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      pool.on(UPDATE, () => new Error('boom'));
      pool.on('ROLLBACK', () => new Error('rollback failed'));
      const res = await request(app).post('/internal/reserve').send({ items });
      expect(res.status).toBe(500);
      expect(sqls()).toContain('ROLLBACK');
      console.error.mockRestore();
    });
  });

  describe('POST /internal/release', () => {
    test('rejects invalid bodies', async () => {
      expect((await request(app).post('/internal/release').send({ items: [] })).status).toBe(400);
    });

    test('adds stock back for every item', async () => {
      const res = await request(app).post('/internal/release').send({ items });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ released: items });
      const updates = pool.calls.filter(c => c.sql.includes('SET stock = stock + $2'));
      expect(updates).toHaveLength(2);
      expect(updates[0].params).toEqual(['Keyboard', 2]);
    });
  });
});
