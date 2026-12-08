// Stock levels per product, stored in PostgreSQL schema inventory_svc.
const { Pool } = require('pg');
const { requiredEnv, wrap, toId, createApp, addHealthRoute, start } = require('./service-kit');

const SERVICE = 'inventory-service';
const pool = new Pool({ connectionString: requiredEnv('DATABASE_URL') });
const app = createApp({ jsonLimit: '20kb' });

// Starting stock for the shop catalog. Only inserted for products that have no stock row yet.
const STARTING_STOCK = [
  ['Keyboard', 120], ['Mouse', 85], ['Mechanical Keyboard', 40], ['Webcam HD', 35],
  ['27-inch Monitor', 15], ['Laptop Stand', 60], ['USB-C Hub', 50], ['Mouse Pad XL', 150],
  ['Wireless Headphones', 25], ['USB Microphone', 20], ['External SSD 1TB', 30], ['USB Flash Drive 64GB', 200],
];

async function migrate() {
  await pool.query(`
    CREATE SCHEMA IF NOT EXISTS inventory_svc;
    CREATE TABLE IF NOT EXISTS inventory_svc.inventory (
      id      SERIAL PRIMARY KEY,
      product VARCHAR(100) NOT NULL UNIQUE,
      stock   INT NOT NULL CHECK (stock >= 0)
    );`);
  for (const [product, stock] of STARTING_STOCK) {
    await pool.query(
      'INSERT INTO inventory_svc.inventory (product, stock) VALUES ($1, $2) ON CONFLICT (product) DO NOTHING',
      [product, stock]);
  }
}

// Validates [{ product, quantity }] sent by another service.
function parseItems(body) {
  const items = body?.items;
  if (!Array.isArray(items) || !items.length || items.length > 50) return null;
  const valid = items.every(i => typeof i.product === 'string' && i.product && Number.isInteger(i.quantity) && i.quantity > 0);
  return valid ? items : null;
}

const INVALID_ITEMS = { error: 'items must be a non-empty list of { product, quantity }' };

addHealthRoute(app, SERVICE, pool);

app.get('/inventory', wrap(async (req, res) => {
  const { rows } = await pool.query('SELECT id, product, stock FROM inventory_svc.inventory ORDER BY id');
  res.json(rows);
}));

app.get('/inventory/:id', wrap(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) return res.status(404).json({ error: 'not found' });
  const { rows } = await pool.query('SELECT id, product, stock FROM inventory_svc.inventory WHERE id = $1', [id]);
  if (!rows.length) return res.status(404).json({ error: 'not found' });
  res.json(rows[0]);
}));

// ---- Internal endpoints, called by order-service on the private network. ----
// The gateway only forwards /api/inventory -> /inventory, so /internal/* is unreachable from outside.

// Reserve stock for every item, or for none (single transaction).
app.post('/internal/reserve', wrap(async (req, res) => {
  const items = parseItems(req.body);
  if (!items) return res.status(400).json(INVALID_ITEMS);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const { product, quantity } of items) {
      const { rowCount } = await client.query(
        'UPDATE inventory_svc.inventory SET stock = stock - $2 WHERE product = $1 AND stock >= $2',
        [product, quantity]);
      if (!rowCount) {
        await client.query('ROLLBACK');
        const { rows } = await client.query('SELECT stock FROM inventory_svc.inventory WHERE product = $1', [product]);
        const left = rows.length ? rows[0].stock : 0;
        return res.status(409).json({ error: `not enough stock for ${product} (${left} left)`, product, available: left });
      }
    }
    await client.query('COMMIT');
    res.json({ reserved: items });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}));

// Give reserved stock back (compensation when a checkout fails after reserving).
app.post('/internal/release', wrap(async (req, res) => {
  const items = parseItems(req.body);
  if (!items) return res.status(400).json(INVALID_ITEMS);
  for (const { product, quantity } of items) {
    await pool.query('UPDATE inventory_svc.inventory SET stock = stock + $2 WHERE product = $1', [product, quantity]);
  }
  res.json({ released: items });
}));

// Listen only when run directly (node server.js); tests import the app instead.
if (require.main === module) {
  start(app, { service: SERVICE, port: process.env.PORT || 3005, pool, migrate });
}

module.exports = { app, pool, migrate };
