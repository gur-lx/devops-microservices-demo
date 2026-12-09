const path = require('path');
const request = require('supertest');
const kit = require(path.join(__dirname, '..', 'services', 'shared', 'service-kit.js'));

const tick = () => new Promise(r => setImmediate(r));

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.KIT_TEST_VAR;
});

describe('requiredEnv', () => {
  test('returns the value when set', () => {
    process.env.KIT_TEST_VAR = 'abc';
    expect(kit.requiredEnv('KIT_TEST_VAR')).toBe('abc');
  });

  test('logs and exits when missing', () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    const exit = jest.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    expect(() => kit.requiredEnv('KIT_TEST_VAR')).toThrow('exit');
    expect(err).toHaveBeenCalledWith('KIT_TEST_VAR must be set');
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe('toId', () => {
  test.each([['5', 5], ['0', null], ['-3', null], ['abc', null], [undefined, null]])('toId(%p) = %p', (input, expected) => {
    expect(kit.toId(input)).toBe(expected);
  });
});

describe('wrap', () => {
  test('forwards a rejection to next', async () => {
    const error = new Error('fail');
    const next = jest.fn();
    kit.wrap(async () => { throw error; })({}, {}, next);
    await tick();
    expect(next).toHaveBeenCalledWith(error);
  });
});

describe('createApp', () => {
  test('disables x-powered-by and limits the JSON body', async () => {
    const app = kit.createApp({ jsonLimit: '1kb' });
    app.post('/echo', (req, res) => res.json(req.body));
    kit.addErrorHandler(app);
    const ok = await request(app).post('/echo').send({ a: 1 });
    expect(ok.status).toBe(200);
    expect(ok.headers['x-powered-by']).toBeUndefined();
    const big = await request(app).post('/echo').send({ a: 'x'.repeat(2000) });
    expect(big.status).toBe(413);
    expect(big.body).toEqual({ error: 'request body too large' });
  });

  test('uses the default limit', async () => {
    const app = kit.createApp();
    app.post('/echo', (req, res) => res.json(req.body));
    kit.addErrorHandler(app);
    expect((await request(app).post('/echo').send({ a: 'x'.repeat(11000) })).status).toBe(413);
  });
});

describe('addHealthRoute', () => {
  test('without a pool', async () => {
    const app = kit.createApp();
    kit.addHealthRoute(app, 'svc');
    const res = await request(app).get('/health');
    expect(res.body).toEqual({ status: 'ok', service: 'svc' });
  });

  test('with a pool up and down', async () => {
    const app = kit.createApp();
    const pool = { query: jest.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('x')) };
    kit.addHealthRoute(app, 'svc', pool);
    expect((await request(app).get('/health')).body).toEqual({ status: 'ok', service: 'svc', db: 'up' });
    const down = await request(app).get('/health');
    expect(down.status).toBe(503);
    expect(down.body).toEqual({ status: 'error', service: 'svc', db: 'down' });
  });
});

describe('addErrorHandler', () => {
  test('delegates to next when headers were already sent', () => {
    const app = { use: jest.fn() };
    kit.addErrorHandler(app);
    const handler = app.use.mock.calls[0][0];
    const err = new Error('late');
    const next = jest.fn();
    handler(err, {}, { headersSent: true }, next);
    expect(next).toHaveBeenCalledWith(err);
  });

  test('maps invalid JSON to 400 and unknown errors to 500', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const app = kit.createApp();
    app.get('/boom', () => { throw new Error('boom'); });
    kit.addErrorHandler(app);
    expect((await request(app).get('/boom')).status).toBe(500);
    const bad = await request(app).post('/x').set('Content-Type', 'application/json').send('{bad');
    expect(bad.status).toBe(400);
  });
});

describe('start', () => {
  const makeApp = () => {
    const close = jest.fn(cb => cb && cb());
    const app = {
      listen: jest.fn((port, cb) => { cb(); return { close }; }),
      use: jest.fn(),
    };
    return { app, close };
  };

  test('migrates, listens and closes on SIGTERM', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const on = jest.spyOn(process, 'on').mockImplementation(() => process);
    const { app, close } = makeApp();
    const migrate = jest.fn().mockResolvedValue();
    const pool = { end: jest.fn() };
    kit.start(app, { service: 'svc', port: 1234, pool, migrate });
    await tick();
    expect(migrate).toHaveBeenCalled();
    expect(app.listen).toHaveBeenCalledWith(1234, expect.any(Function));
    const call = on.mock.calls.find(c => c[0] === 'SIGTERM');
    call[1]();
    expect(close).toHaveBeenCalled();
    expect(pool.end).toHaveBeenCalled();
  });

  test('works without migrate or pool', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const on = jest.spyOn(process, 'on').mockImplementation(() => process);
    const { app, close } = makeApp();
    kit.start(app, { service: 'svc', port: 1 });
    await tick();
    expect(app.listen).toHaveBeenCalled();
    on.mock.calls.find(c => c[0] === 'SIGTERM')[1]();
    expect(close).toHaveBeenCalled();
  });

  test('exits with 1 when migrate rejects', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    const exit = jest.spyOn(process, 'exit').mockImplementation(() => undefined);
    const { app } = makeApp();
    kit.start(app, { service: 'svc', port: 1, migrate: () => Promise.reject(new Error('nope')) });
    await tick();
    expect(app.listen).not.toHaveBeenCalled();
    expect(err).toHaveBeenCalledWith('svc: startup failed:', 'nope');
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe('startIfMain', () => {
  function fakeApp() {
    const server = { close: jest.fn(cb => cb && cb()), setMaxListeners: jest.fn() };
    return { server, app: { use: jest.fn(), listen: jest.fn((port, cb) => { cb(); return server; }) } };
  }

  test('does nothing when the module is not the entry point', () => {
    const { app } = fakeApp();
    expect(kit.startIfMain({ id: 'not-main' }, app, { service: 'svc', port: 1 })).toBe(false);
    expect(app.listen).not.toHaveBeenCalled();
  });

  test('starts the app when the module is the entry point, applying maxListeners', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const on = jest.spyOn(process, 'on').mockImplementation(() => process);
    const { app, server } = fakeApp();
    expect(kit.startIfMain(require.main, app, { service: 'svc', port: 1234, maxListeners: 30 })).toBe(true);
    await tick();
    await tick();
    expect(app.listen).toHaveBeenCalledWith(1234, expect.any(Function));
    expect(server.setMaxListeners).toHaveBeenCalledWith(30);
    log.mockRestore();
    on.mockRestore();
  });
});
describe('appendLog', () => {
  const fs = require('fs');
  const os = require('os');
  const savedDir = process.env.LOG_DIR;
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kitlog-')); });
  afterEach(() => {
    if (savedDir === undefined) delete process.env.LOG_DIR;
    else process.env.LOG_DIR = savedDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  test('writes one JSON line with time, service and the record, then appends', async () => {
    process.env.LOG_DIR = tmp;
    await kit.appendLog('a.log', 'svc', { event: 'one', n: 1 });
    let lines = fs.readFileSync(path.join(tmp, 'a.log'), 'utf8').split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe('');
    const first = JSON.parse(lines[0]);
    expect(first).toMatchObject({ service: 'svc', event: 'one', n: 1 });
    expect(new Date(first.time).toISOString()).toBe(first.time);
    await kit.appendLog('a.log', 'svc', { event: 'two' });
    lines = fs.readFileSync(path.join(tmp, 'a.log'), 'utf8').trim().split('\n');
    expect(lines.map(l => JSON.parse(l).event)).toEqual(['one', 'two']);
  });
  test('creates the folder when it is missing', async () => {
    process.env.LOG_DIR = path.join(tmp, 'nested', 'logs');
    await kit.appendLog('b.log', 'svc', { event: 'x' });
    expect(fs.existsSync(path.join(tmp, 'nested', 'logs', 'b.log'))).toBe(true);
  });
  test('defaults to ./logs in the working directory', async () => {
    delete process.env.LOG_DIR;
    jest.spyOn(process, 'cwd').mockReturnValue(tmp);
    await kit.appendLog('c.log', 'svc', { event: 'x' });
    expect(fs.existsSync(path.join(tmp, 'logs', 'c.log'))).toBe(true);
  });
  test('reports write errors on stderr and resolves', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    const file = path.join(tmp, 'afile');
    fs.writeFileSync(file, 'x');
    process.env.LOG_DIR = file;
    await expect(kit.appendLog('d.log', 'svc', { event: 'x' })).resolves.toBeUndefined();
    expect(err).toHaveBeenCalledWith('svc: could not write d.log:', expect.any(String));
  });
});
describe('metrics', () => {
  const express = require('express');
  function metricsApp() {
    const app = kit.createApp({ service: 'demo' });
    kit.addHealthRoute(app, 'demo');
    app.get('/items/:id', (req, res) => res.json({ id: req.params.id }));
    app.get('/boom', (req, res) => res.status(500).json({ error: 'x' }));
    const router = express.Router();
    router.get('/list', (req, res) => res.json([]));
    app.use('/v1', router);
    app.get('/weird', (req, res) => {
      res.locals.metricsRoute = 'a"b\\c\nd';
      res.json({});
    });
    return app;
  }
  const scrape = async app => (await request(app).get('/metrics')).text;
  test('serves the Prometheus content type with gauges', async () => {
    const res = await request(metricsApp()).get('/metrics');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain; version=0\.0\.4/);
    expect(res.text).toMatch(/process_uptime_seconds\{service="demo"\} \d/);
    expect(res.text).toMatch(/nodejs_heap_used_bytes\{service="demo"\} \d+/);
    expect(res.text).toContain('# TYPE http_requests_total counter');
    expect(res.text).toContain('# TYPE http_request_duration_seconds histogram');
  });
  test('counts requests by route pattern, method and status', async () => {
    const app = metricsApp();
    await request(app).get('/items/1');
    await request(app).get('/items/2');
    await request(app).get('/boom');
    const text = await scrape(app);
    expect(text).toContain('http_requests_total{service="demo",method="GET",route="/items/:id",status="200"} 2');
    expect(text).toContain('http_requests_total{service="demo",method="GET",route="/boom",status="500"} 1');
  });
  test('prefixes the route with the router base url', async () => {
    const app = metricsApp();
    await request(app).get('/v1/list');
    expect(await scrape(app)).toContain('route="/v1/list",status="200"} 1');
  });
  test('labels requests without a route as unmatched', async () => {
    const app = metricsApp();
    await request(app).get('/nope/123');
    expect(await scrape(app)).toContain('route="unmatched",status="404"} 1');
  });
  test('does not count /metrics and /health', async () => {
    const app = metricsApp();
    await request(app).get('/health');
    await request(app).get('/metrics');
    const text = await scrape(app);
    expect(text).not.toContain('route="/metrics"');
    expect(text).not.toContain('route="/health"');
    expect(text).not.toContain('http_requests_total{');
  });
  test('renders cumulative histogram buckets, sum and count', async () => {
    const app = metricsApp();
    await request(app).get('/items/1');
    const text = await scrape(app);
    const labels = 'service="demo",method="GET",route="/items/:id"';
    expect(text).toContain(`http_request_duration_seconds_bucket{${labels},le="0.005"}`);
    expect(text).toContain(`http_request_duration_seconds_bucket{${labels},le="5"} 1`);
    expect(text).toContain(`http_request_duration_seconds_bucket{${labels},le="+Inf"} 1`);
    expect(text).toMatch(/http_request_duration_seconds_sum\{service="demo",method="GET",route="\/items\/:id"\} [\d.e-]+/);
    expect(text).toContain(`http_request_duration_seconds_count{${labels}} 1`);
  });
  test('puts slow requests only in the larger buckets', async () => {
    const app = kit.createApp({ service: 'slow' });
    app.get('/slow', (req, res) => setTimeout(() => res.json({}), 60));
    await request(app).get('/slow');
    const text = await scrape(app);
    expect(text).toContain('route="/slow",le="0.05"} 0');
    expect(text).toContain('route="/slow",le="0.25"} 1');
  });
  test('escapes backslash, quote and newline in label values', async () => {
    const app = metricsApp();
    await request(app).get('/weird');
    expect(await scrape(app)).toContain(String.raw`route="a\"b\\c\nd"`);
  });
  test('createApp without a service has no /metrics', async () => {
    expect((await request(kit.createApp()).get('/metrics')).status).toBe(404);
  });
});
