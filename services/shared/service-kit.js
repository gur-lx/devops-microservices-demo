// Shared building blocks for the Node.js services: config, Express setup, health check,
// error handling and startup. Every image is built with ./services as the context,
// so each Dockerfile copies this file in next to its server.js.
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

// Read a required setting from the environment; stop the process if it is missing.
function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`${name} must be set`);
    process.exit(1);
  }
  return value;
}

// Route handler wrapper that forwards async errors to the Express error handler.
const wrap = fn => (req, res, next) => fn(req, res).catch(next);

// Positive integer from a path parameter or header, otherwise null.
const toId = v => (/^\d+$/.test(String(v)) && Number(v) > 0 ? Number(v) : null);

// ---------- Prometheus metrics ----------
// A tiny registry that renders the Prometheus text exposition format (version 0.0.4),
// so the services need no extra npm dependency.
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];
const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4';
const UNTIMED_PATHS = new Set(['/metrics', '/health']);
// Escape a label value: backslash, double quote and newline.
function escapeLabel(value) {
  return String(value).replaceAll('\\', String.raw`\\`).replaceAll('"', String.raw`\"`).replaceAll('\n', String.raw`\n`);
}
function formatLabels(labels) {
  const pairs = Object.entries(labels).map(([k, v]) => `${k}="${escapeLabel(v)}"`);
  return pairs.length ? `{${pairs.join(',')}}` : '';
}
function createRegistry(service) {
  const counters = new Map();
  const histograms = new Map();
  const startedAt = Date.now();
  function observe(method, route, status, seconds) {
    const counterKey = JSON.stringify([method, route, status]);
    const counter = counters.get(counterKey) || { labels: { method, route, status }, value: 0 };
    counter.value += 1;
    counters.set(counterKey, counter);
    const histKey = JSON.stringify([method, route]);
    const hist = histograms.get(histKey) || { labels: { method, route }, counts: BUCKETS.map(() => 0), sum: 0, count: 0 };
    BUCKETS.forEach((le, i) => { if (seconds <= le) hist.counts[i] += 1; });
    hist.sum += seconds;
    hist.count += 1;
    histograms.set(histKey, hist);
  }
  function renderHistogram(hist) {
    const base = { service, ...hist.labels };
    const lines = BUCKETS.map((le, i) => `http_request_duration_seconds_bucket${formatLabels({ ...base, le })} ${hist.counts[i]}`);
    lines.push(
      `http_request_duration_seconds_bucket${formatLabels({ ...base, le: '+Inf' })} ${hist.count}`,
      `http_request_duration_seconds_sum${formatLabels(base)} ${hist.sum}`,
      `http_request_duration_seconds_count${formatLabels(base)} ${hist.count}`,
    );
    return lines;
  }
  function render() {
    const lines = ['# HELP http_requests_total Total HTTP requests.', '# TYPE http_requests_total counter'];
    counters.forEach(c => lines.push(`http_requests_total${formatLabels({ service, ...c.labels })} ${c.value}`));
    lines.push('# HELP http_request_duration_seconds HTTP request duration in seconds.', '# TYPE http_request_duration_seconds histogram');
    histograms.forEach(h => lines.push(...renderHistogram(h)));
    const svc = formatLabels({ service });
    lines.push(
      '# HELP process_uptime_seconds Seconds since the service started.',
      '# TYPE process_uptime_seconds gauge',
      `process_uptime_seconds${svc} ${(Date.now() - startedAt) / 1000}`,
      '# HELP nodejs_heap_used_bytes Node.js heap in use.',
      '# TYPE nodejs_heap_used_bytes gauge',
      `nodejs_heap_used_bytes${svc} ${process.memoryUsage().heapUsed}`,
    );
    return `${lines.join('\n')}\n`;
  }
  return { observe, render };
}
// Low-cardinality route label: the Express route pattern, or a label set by the app
// (the gateway uses the api prefix for proxied requests), or 'unmatched'.
function routeLabel(req, res) {
  if (res.locals?.metricsRoute) return res.locals.metricsRoute;
  const pattern = req.route?.path;
  if (pattern === undefined) return 'unmatched';
  return `${req.baseUrl || ''}${pattern}`;
}
// Time every request (except /metrics and /health) and serve GET /metrics.
function addMetrics(app, service) {
  const registry = createRegistry(service);
  app.use((req, res, next) => {
    if (UNTIMED_PATHS.has(req.path)) return next();
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const seconds = Number(process.hrtime.bigint() - start) / 1e9;
      registry.observe(req.method, routeLabel(req, res), res.statusCode, seconds);
    });
    next();
  });
  app.get('/metrics', (req, res) => {
    res.setHeader('Content-Type', METRICS_CONTENT_TYPE);
    res.end(registry.render());
  });
}
// Express app with JSON parsing and without the X-Powered-By header.
function createApp({ jsonLimit = '10kb', service } = {}) {
  const app = express();
  app.disable('x-powered-by');
  if (service) addMetrics(app, service);
  app.use(express.json({ limit: jsonLimit }));
  return app;
}

// GET /health: 200 when the service (and its database, if any) answers, 503 otherwise.
function addHealthRoute(app, service, pool) {
  app.get('/health', async (req, res) => {
    if (!pool) return res.json({ status: 'ok', service });
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', service, db: 'up' });
    } catch {
      res.status(503).json({ status: 'error', service, db: 'down' });
    }
  });
}

// Final error handler. Express recognises it by its four parameters.
function addErrorHandler(app) {
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON body' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'request body too large' });
    console.error(err);
    res.status(500).json({ error: 'internal error' });
  });
}

// Run the migration (if any), then listen. Closes the server and the pool on SIGTERM.
function start(app, { service, port, pool, migrate, maxListeners }) {
  addErrorHandler(app);
  Promise.resolve()
    .then(() => (migrate ? migrate() : undefined))
    .then(() => {
      const server = app.listen(port, () => console.log(`${service} listening on ${port}`));
      if (maxListeners) server.setMaxListeners(maxListeners);
      process.on('SIGTERM', () => server.close(() => (pool ? pool.end() : undefined)));
    })
    .catch(err => {
      console.error(`${service}: startup failed:`, err.message);
      process.exit(1);
    });
}

// Append one JSON line ({ time, service, ...record }) to <LOG_DIR>/<fileName>.
// LOG_DIR defaults to ./logs; in production it is a folder on the host mounted at /app/logs.
// Logging must never break a request, so write errors are only reported on stderr.
// Never pass passwords, full card numbers or CVCs in `record`.
function appendLog(fileName, service, record) {
  const dir = process.env.LOG_DIR || path.join(process.cwd(), 'logs');
  const line = `${JSON.stringify({ time: new Date().toISOString(), service, ...record })}\n`;
  return fs.promises.mkdir(dir, { recursive: true })
    .then(() => fs.promises.appendFile(path.join(dir, fileName), line))
    .catch(err => console.error(`${service}: could not write ${fileName}:`, err.message));
}

// Start the service only when its file is the program entry point (node server.js).
// Tests require the same file to get the app without opening a port.
function startIfMain(mod, app, options) {
  if (require.main !== mod) return false;
  start(app, options);
  return true;
}

module.exports = { requiredEnv, wrap, toId, createApp, addMetrics, addHealthRoute, addErrorHandler, start, startIfMain, appendLog };
