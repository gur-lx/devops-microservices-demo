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
