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

// Express app with JSON parsing and without the X-Powered-By header.
function createApp({ jsonLimit = '10kb' } = {}) {
  const app = express();
  app.disable('x-powered-by');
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

module.exports = { requiredEnv, wrap, toId, createApp, addHealthRoute, addErrorHandler, start, startIfMain, appendLog };
