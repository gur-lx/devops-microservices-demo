const request = require('supertest');
const { loadService } = require('./helpers');

const load = dir => loadService(dir).app;

describe.each([
  ['notification-service'],
  ['review-service'],
  ['shipping-service'],
  ['search-service'],
])('%s common', dir => {
  test('GET /health and no X-Powered-By header', async () => {
    const res = await request(load(dir)).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', service: dir });
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('notification-service', () => {
  const app = load('notification-service');

  test('lists notifications', async () => {
    const res = await request(app).get('/notifications');
    expect(res.body).toHaveLength(2);
  });

  test('creates a notification or rejects invalid input', async () => {
    const res = await request(app).post('/notifications').send({ userId: 1, message: 'hi' });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ id: 3, userId: 1, message: 'hi' });
    expect((await request(app).post('/notifications').send({ userId: 1 })).status).toBe(400);
    expect((await request(app).post('/notifications')).status).toBe(400);
  });
});

describe('review-service', () => {
  const app = load('review-service');

  test('lists reviews', async () => {
    expect((await request(app).get('/reviews')).body).toHaveLength(2);
  });

  test('creates a review with and without a comment', async () => {
    const withComment = await request(app).post('/reviews').send({ productId: 1, rating: 3, comment: 'ok' });
    expect(withComment.status).toBe(201);
    expect(withComment.body.comment).toBe('ok');
    const without = await request(app).post('/reviews').send({ productId: 1, rating: 3 });
    expect(without.body.comment).toBe('');
  });

  test('rejects invalid reviews', async () => {
    expect((await request(app).post('/reviews').send({ productId: 1 })).status).toBe(400);
    expect((await request(app).post('/reviews')).status).toBe(400);
  });
});

describe('shipping-service', () => {
  const app = load('shipping-service');

  test('lists shipments', async () => {
    expect((await request(app).get('/shipments')).body).toHaveLength(2);
  });

  test('gets a shipment by id or 404', async () => {
    expect((await request(app).get('/shipments/2')).body.carrier).toBe('UPS');
    expect((await request(app).get('/shipments/99')).status).toBe(404);
  });
});

describe('search-service', () => {
  const app = load('search-service');

  test('returns the whole catalog without q', async () => {
    const res = await request(app).get('/search');
    expect(res.body.query).toBe('');
    expect(res.body.results).toHaveLength(6);
  });

  test('filters case-insensitively with q', async () => {
    const res = await request(app).get('/search?q=MO');
    expect(res.body.query).toBe('mo');
    expect(res.body.results).toEqual(['Mouse', 'Monitor']);
  });

  test('returns an empty list when nothing matches', async () => {
    expect((await request(app).get('/search?q=zzz')).body.results).toEqual([]);
  });
});
describe.each([
  ['notification-service', '/notifications'],
  ['review-service', '/reviews'],
  ['shipping-service', '/shipments'],
  ['search-service', '/search'],
])('%s metrics', (dir, route) => {
  test('GET /metrics exposes request metrics for the service', async () => {
    const app = load(dir);
    await request(app).get(route);
    const res = await request(app).get('/metrics');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain; version=0\.0\.4/);
    expect(res.text).toContain(`http_requests_total{service="${dir}",method="GET",route="${route}",status="200"} 1`);
    expect(res.text).toContain('http_request_duration_seconds_bucket');
    expect(res.text).toContain(`process_uptime_seconds{service="${dir}"}`);
  });
});
