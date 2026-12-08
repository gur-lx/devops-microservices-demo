// User profiles, stored in PostgreSQL schema user_svc.
const { Pool } = require('pg');
const { requiredEnv, wrap, toId, createApp, addHealthRoute, start } = require('./service-kit');

const SERVICE = 'user-service';
const pool = new Pool({ connectionString: requiredEnv('DATABASE_URL') });
const app = createApp();

async function migrate() {
  await pool.query(`
    CREATE SCHEMA IF NOT EXISTS user_svc;
    CREATE TABLE IF NOT EXISTS user_svc.users (
      id         SERIAL PRIMARY KEY,
      name       VARCHAR(100) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );`);
  // Demo users on a brand-new database only.
  await pool.query(`INSERT INTO user_svc.users (name)
    SELECT n FROM (VALUES ('Alice'), ('Bob')) AS v(n)
    WHERE NOT EXISTS (SELECT 1 FROM user_svc.users)`);
}

addHealthRoute(app, SERVICE, pool);

app.get('/users', wrap(async (req, res) => {
  const { rows } = await pool.query('SELECT id, name FROM user_svc.users ORDER BY id');
  res.json(rows);
}));

app.get('/users/:id', wrap(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) return res.status(404).json({ error: 'not found' });
  const { rows } = await pool.query('SELECT id, name FROM user_svc.users WHERE id = $1', [id]);
  if (!rows.length) return res.status(404).json({ error: 'not found' });
  res.json(rows[0]);
}));

app.post('/users', wrap(async (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name || name.length > 100) return res.status(400).json({ error: 'name is required (max 100 chars)' });
  const { rows } = await pool.query('INSERT INTO user_svc.users (name) VALUES ($1) RETURNING id, name', [name]);
  res.status(201).json(rows[0]);
}));

// Listen only when run directly (node server.js); tests import the app instead.
if (require.main === module) {
  start(app, { service: SERVICE, port: process.env.PORT || 3001, pool, migrate });
}

module.exports = { app, pool, migrate };
