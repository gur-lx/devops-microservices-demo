const request = require('supertest');
const { loadService } = require('./helpers');

const { app, pool, migrate } = loadService('user-service', { DATABASE_URL: 'postgres://test' });

beforeEach(() => pool.reset());

describe('user-service', () => {
  test('migrate creates the schema and seeds demo users', async () => {
    await migrate();
    expect(pool.calls[0].sql).toMatch(/CREATE TABLE IF NOT EXISTS user_svc.users/);
    expect(pool.calls[1].sql).toMatch(/INSERT INTO user_svc.users/);
  });

  test('GET /health reports the database state', async () => {
    let res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', service: 'user-service', db: 'up' });

    pool.on('SELECT 1', () => new Error('db down'));
    res = await request(app).get('/health');
    expect(res.status).toBe(503);
    expect(res.body.db).toBe('down');
  });

  test('GET /users lists users', async () => {
    pool.on('FROM user_svc.users ORDER BY id', () => [{ id: 1, name: 'Alice' }]);
    const res = await request(app).get('/users');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ id: 1, name: 'Alice' }]);
  });

  test('GET /users/:id returns one user, 404 when missing or invalid', async () => {
    pool.on('WHERE id = $1', ([id]) => (id === 1 ? [{ id: 1, name: 'Alice' }] : []));
    expect((await request(app).get('/users/1')).body).toEqual({ id: 1, name: 'Alice' });
    expect((await request(app).get('/users/2')).status).toBe(404);
    expect((await request(app).get('/users/abc')).status).toBe(404);
  });

  test('POST /users validates and creates', async () => {
    pool.on('INSERT INTO user_svc.users', ([name]) => [{ id: 3, name }]);
    const created = await request(app).post('/users').send({ name: '  Guri  ' });
    expect(created.status).toBe(201);
    expect(created.body).toEqual({ id: 3, name: 'Guri' });

    expect((await request(app).post('/users').send({})).status).toBe(400);
    expect((await request(app).post('/users').send({ name: 'x'.repeat(101) })).status).toBe(400);
  });

  test('database errors become a 500 JSON response', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    pool.on('FROM user_svc.users', () => new Error('boom'));
    const res = await request(app).get('/users');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'internal error' });
    console.error.mockRestore();
  });

  test('invalid JSON body becomes a 400', async () => {
    const res = await request(app).post('/users').set('Content-Type', 'application/json').send('{bad');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid JSON body' });
  });
});
