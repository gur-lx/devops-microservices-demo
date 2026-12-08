// Shared test helpers.
//
// fakePool(): a stand-in for pg.Pool. Register SQL handlers with `on(pattern, handler)`;
// the first handler whose pattern matches the SQL text answers the query. Unmatched
// queries return no rows. `client` (from pool.connect()) uses the same handlers and
// records BEGIN/COMMIT/ROLLBACK in `pool.calls` like any other query.
//
// loadService(dir, env): sets env vars, installs the fake pool for `pg`, requires
// services/<dir>/server.js in isolation and adds the shared error handler (which
// start() normally adds), then returns { app, pool, migrate }.
const path = require('path');

function fakePool() {
  const handlers = [];
  const calls = [];
  const pool = {
    calls,
    on(pattern, handler) {
      handlers.push({ pattern, handler });
      return pool;
    },
    reset() {
      handlers.length = 0;
      calls.length = 0;
    },
    async query(sql, params = []) {
      const text = String(sql);
      calls.push({ sql: text, params });
      const match = handlers.find(h => (h.pattern instanceof RegExp ? h.pattern.test(text) : text.includes(h.pattern)));
      if (!match) return { rows: [], rowCount: 0 };
      const result = await match.handler(params, text);
      if (result instanceof Error) throw result;
      const rows = (result && result.rows) || (Array.isArray(result) ? result : []);
      return { rows, rowCount: result && result.rowCount !== undefined ? result.rowCount : rows.length };
    },
    async connect() {
      return { query: (sql, params) => pool.query(sql, params), release() {} };
    },
    end: async () => {},
  };
  return pool;
}

function loadService(dir, env = {}) {
  let loaded;
  const pool = fakePool();
  jest.isolateModules(() => {
    Object.assign(process.env, env);
    jest.doMock('pg', () => ({ Pool: jest.fn(() => pool) }));
    // eslint-disable-next-line global-require
    loaded = require(path.join(__dirname, '..', 'services', dir, 'server.js'));
    // eslint-disable-next-line global-require
    require(path.join(__dirname, '..', 'services', 'shared', 'service-kit.js')).addErrorHandler(loaded.app);
  });
  return { ...loaded, pool };
}

// Replace global fetch with a router: routes is an array of [method, urlSubstring, responder].
// responder(body, url) returns { status, body } (status defaults to 200) or throws.
function mockFetch(routes) {
  const fn = jest.fn(async (url, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    const route = routes.find(([m, part]) => m === method && String(url).includes(part));
    if (!route) throw new Error(`unexpected fetch ${method} ${url}`);
    const body = options.body ? JSON.parse(options.body) : undefined;
    const res = await route[2](body, String(url), options);
    const status = res.status || 200;
    return {
      status,
      ok: status >= 200 && status < 300,
      json: async () => {
        if (res.invalidJson) throw new Error('invalid json');
        return res.body;
      },
    };
  });
  global.fetch = fn;
  return fn;
}

module.exports = { fakePool, loadService, mockFetch };
