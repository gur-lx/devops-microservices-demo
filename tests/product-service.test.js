const request = require('supertest');
const { loadService } = require('./helpers');

const { app, pool, migrate } = loadService('product-service', { DATABASE_URL: 'postgres://test' });

beforeEach(() => pool.reset());

describe('product-service', () => {
  test('migrate creates the schema and upserts every catalog entry', async () => {
    await migrate();
    expect(pool.calls[0].sql).toMatch(/CREATE TABLE IF NOT EXISTS product_svc.products/);
    const inserts = pool.calls.filter(c => /INSERT INTO product_svc.products/.test(c.sql));
    expect(inserts).toHaveLength(12);
    expect(inserts[0].params[0]).toBe('Keyboard');
  });

  test('GET /health reports the database state', async () => {
    let res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.db).toBe('up');
    pool.on('SELECT 1', () => new Error('down'));
    res = await request(app).get('/health');
    expect(res.status).toBe(503);
    expect(res.body.db).toBe('down');
  });

  test('GET /products without filters', async () => {
    pool.on('FROM product_svc.products', () => [{ id: 1, name: 'Keyboard' }]);
    const res = await request(app).get('/products');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ id: 1, name: 'Keyboard' }]);
    expect(pool.calls[0].sql).not.toMatch(/WHERE/);
    expect(pool.calls[0].params).toEqual([]);
  });

  test('GET /products with category filter', async () => {
    await request(app).get('/products?category=Audio');
    expect(pool.calls[0].sql).toMatch(/WHERE category = \$1/);
    expect(pool.calls[0].params).toEqual(['Audio']);
  });

  test('GET /products with search filter', async () => {
    await request(app).get('/products?q=usb');
    expect(pool.calls[0].sql).toMatch(/WHERE \(name ILIKE \$1 OR description ILIKE \$1\)/);
    expect(pool.calls[0].params).toEqual(['%usb%']);
  });

  test('GET /products with category and search', async () => {
    await request(app).get('/products?category=Audio&q=usb');
    expect(pool.calls[0].sql).toMatch(/category = \$1 AND \(name ILIKE \$2 OR description ILIKE \$2\)/);
    expect(pool.calls[0].params).toEqual(['Audio', '%usb%']);
  });

  test('GET /products/categories', async () => {
    pool.on('GROUP BY category', () => [{ category: 'Audio', count: 2 }]);
    const res = await request(app).get('/products/categories');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ category: 'Audio', count: 2 }]);
  });

  test('GET /products/:id found, not found and invalid', async () => {
    pool.on('WHERE id = $1', ([id]) => (id === 1 ? [{ id: 1, name: 'Keyboard' }] : []));
    const ok = await request(app).get('/products/1');
    expect(ok.status).toBe(200);
    expect(ok.body.name).toBe('Keyboard');
    expect((await request(app).get('/products/99')).status).toBe(404);
    expect((await request(app).get('/products/abc')).status).toBe(404);
  });
});
