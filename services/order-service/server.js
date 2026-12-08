// Orders, stored in PostgreSQL schema order_svc.
// Checkout is a small saga across services:
//   1. read the user's cart from cart-service (prices come from product-service there)
//   2. reserve stock in inventory-service (all items or none)
//   3. insert the order lines in one transaction; if that fails, release the stock again
//   4. clear the cart
const crypto = require('crypto');
const { Pool } = require('pg');
const { requiredEnv, wrap, toId, createApp, addHealthRoute, start } = require('./service-kit');

const SERVICE = 'order-service';
const CART_SERVICE_URL = requiredEnv('CART_SERVICE_URL');
const INVENTORY_SERVICE_URL = requiredEnv('INVENTORY_SERVICE_URL');
const pool = new Pool({ connectionString: requiredEnv('DATABASE_URL') });
const app = createApp();
const COLS = `id, user_id AS "userId", product, quantity, status,
  unit_price::float AS "unitPrice", checkout_ref AS "checkoutRef", created_at AS "createdAt"`;

async function migrate() {
  await pool.query(`
    CREATE SCHEMA IF NOT EXISTS order_svc;
    CREATE TABLE IF NOT EXISTS order_svc.orders (
      id         SERIAL PRIMARY KEY,
      user_id    INT NOT NULL,
      product    VARCHAR(100) NOT NULL,
      quantity   INT NOT NULL CHECK (quantity > 0),
      status     VARCHAR(20) NOT NULL DEFAULT 'processing',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE order_svc.orders ADD COLUMN IF NOT EXISTS unit_price   NUMERIC(10,2);
    ALTER TABLE order_svc.orders ADD COLUMN IF NOT EXISTS checkout_ref VARCHAR(36);
    CREATE INDEX IF NOT EXISTS orders_user_idx ON order_svc.orders (user_id);`);
}

async function callJson(url, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(3000),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

// Insert all order lines in one transaction; on failure give the reserved stock back.
async function saveOrders(uid, items, stockItems) {
  const checkoutRef = crypto.randomUUID();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const orders = [];
    for (const item of items) {
      const { rows } = await client.query(
        `INSERT INTO order_svc.orders (user_id, product, quantity, status, unit_price, checkout_ref)
         VALUES ($1, $2, $3, 'confirmed', $4, $5) RETURNING ${COLS}`,
        [uid, item.name, item.quantity, item.price, checkoutRef]);
      orders.push(rows[0]);
    }
    await client.query('COMMIT');
    return { checkoutRef, orders };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    await callJson(`${INVENTORY_SERVICE_URL}/internal/release`, { method: 'POST', body: { items: stockItems } })
      .catch(e => console.error('stock release failed:', e.message));
    throw err;
  } finally {
    client.release();
  }
}

addHealthRoute(app, SERVICE, pool);

app.get('/orders', wrap(async (req, res) => {
  const { rows } = await pool.query(`SELECT ${COLS} FROM order_svc.orders ORDER BY id`);
  res.json(rows);
}));

// Orders of the signed-in user, newest first.
app.get('/orders/mine', wrap(async (req, res) => {
  const uid = toId(req.headers['x-user-id']);
  if (!uid) return res.status(401).json({ error: 'sign in required' });
  const { rows } = await pool.query(
    `SELECT ${COLS} FROM order_svc.orders WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 100`, [uid]);
  res.json(rows);
}));

app.get('/orders/:id', wrap(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) return res.status(404).json({ error: 'not found' });
  const { rows } = await pool.query(`SELECT ${COLS} FROM order_svc.orders WHERE id = $1`, [id]);
  if (!rows.length) return res.status(404).json({ error: 'not found' });
  res.json(rows[0]);
}));

// Simple single-line order (used by the dashboard's API console).
app.post('/orders', wrap(async (req, res) => {
  const body = req.body || {};
  const userId = toId(req.headers['x-user-id']) || body.userId;
  const { product, quantity } = body;
  const valid = Number.isInteger(userId) && userId > 0
    && typeof product === 'string' && product.trim()
    && Number.isInteger(quantity) && quantity > 0;
  if (!valid) return res.status(400).json({ error: 'userId, product and quantity are required' });
  const { rows } = await pool.query(
    `INSERT INTO order_svc.orders (user_id, product, quantity) VALUES ($1, $2, $3) RETURNING ${COLS}`,
    [userId, product.trim().slice(0, 100), quantity]);
  res.status(201).json(rows[0]);
}));

// Turn the signed-in user's cart into confirmed orders.
app.post('/orders/checkout', wrap(async (req, res) => {
  const uid = toId(req.headers['x-user-id']);
  if (!uid) return res.status(401).json({ error: 'sign in required' });
  const userHeaders = { 'X-User-Id': String(uid) };

  const cart = await callJson(`${CART_SERVICE_URL}/cart`, { headers: userHeaders });
  if (!cart.ok) return res.status(502).json({ error: 'cart-service unavailable' });
  const items = cart.data.items || [];
  if (!items.length) return res.status(400).json({ error: 'your cart is empty' });

  const stockItems = items.map(i => ({ product: i.name, quantity: i.quantity }));
  const reserve = await callJson(`${INVENTORY_SERVICE_URL}/internal/reserve`, { method: 'POST', body: { items: stockItems } });
  if (reserve.status === 409) return res.status(409).json({ error: reserve.data.error, product: reserve.data.product });
  if (!reserve.ok) return res.status(502).json({ error: 'inventory-service unavailable' });

  const { checkoutRef, orders } = await saveOrders(uid, items, stockItems);
  await callJson(`${CART_SERVICE_URL}/cart`, { method: 'DELETE', headers: userHeaders })
    .catch(e => console.error('cart clear failed:', e.message));

  const total = Math.round(orders.reduce((sum, o) => sum + o.unitPrice * o.quantity, 0) * 100) / 100;
  res.status(201).json({ checkoutRef, total, orders });
}));

// Listen only when run directly (node server.js); tests import the app instead.
if (require.main === module) {
  start(app, { service: SERVICE, port: process.env.PORT || 3003, pool, migrate });
}

module.exports = { app, pool, migrate };
