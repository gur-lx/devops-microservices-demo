// Shopping cart per signed-in user, stored in PostgreSQL schema cart_svc.
// The caller's user id comes from the X-User-Id header, which only the API gateway sets
// (after verifying the session cookie). Product names and prices are read from product-service.
const { Pool } = require('pg');
const { requiredEnv, wrap, toId, createApp, addHealthRoute, start } = require('./service-kit');

const SERVICE = 'cart-service';
const PRODUCT_SERVICE_URL = requiredEnv('PRODUCT_SERVICE_URL');
const MAX_QTY = 20;
const pool = new Pool({ connectionString: requiredEnv('DATABASE_URL') });
const app = createApp();
const EMPTY_CART = Object.freeze({ items: [], count: 0, subtotal: 0 });
const round2 = n => Math.round(n * 100) / 100;

async function migrate() {
  await pool.query(`
    CREATE SCHEMA IF NOT EXISTS cart_svc;
    CREATE TABLE IF NOT EXISTS cart_svc.cart_items (
      user_id    INT NOT NULL,
      product_id INT NOT NULL,
      quantity   INT NOT NULL CHECK (quantity BETWEEN 1 AND ${MAX_QTY}),
      added_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, product_id)
    );`);
}

function requireUser(req, res, next) {
  const uid = toId(req.headers['x-user-id']);
  if (!uid) return res.status(401).json({ error: 'sign in required' });
  req.uid = uid;
  next();
}

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

function toLine(row, product) {
  return {
    productId: product.id,
    name: product.name,
    icon: product.icon,
    category: product.category,
    price: product.price,
    quantity: row.quantity,
    lineTotal: round2(product.price * row.quantity),
  };
}

async function cartFor(uid) {
  const { rows } = await pool.query(
    'SELECT product_id, quantity FROM cart_svc.cart_items WHERE user_id = $1 ORDER BY added_at', [uid]);
  if (!rows.length) return EMPTY_CART;
  const products = await getJson(`${PRODUCT_SERVICE_URL}/products`);
  const byId = new Map(products.map(p => [p.id, p]));
  const items = rows.filter(r => byId.has(r.product_id)).map(r => toLine(r, byId.get(r.product_id)));
  return {
    items,
    count: items.reduce((sum, i) => sum + i.quantity, 0),
    subtotal: round2(items.reduce((sum, i) => sum + i.lineTotal, 0)),
  };
}

addHealthRoute(app, SERVICE, pool);

app.get('/cart', requireUser, wrap(async (req, res) => {
  res.json(await cartFor(req.uid));
}));

// Add a product (or more of it). Body: { productId, quantity = 1 }
app.post('/cart', requireUser, wrap(async (req, res) => {
  const productId = toId(req.body?.productId);
  const quantity = req.body?.quantity ?? 1;
  if (!productId || !Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QTY) {
    return res.status(400).json({ error: `productId and a quantity of 1-${MAX_QTY} are required` });
  }
  if (!(await getJson(`${PRODUCT_SERVICE_URL}/products/${productId}`))) {
    return res.status(404).json({ error: 'product not found' });
  }
  await pool.query(
    `INSERT INTO cart_svc.cart_items AS c (user_id, product_id, quantity) VALUES ($1, $2, $3)
     ON CONFLICT (user_id, product_id) DO UPDATE SET quantity = LEAST(c.quantity + EXCLUDED.quantity, ${MAX_QTY})`,
    [req.uid, productId, quantity]);
  res.status(201).json(await cartFor(req.uid));
}));

// Set the quantity of one line. Quantity 0 removes it.
app.patch('/cart/:productId', requireUser, wrap(async (req, res) => {
  const productId = toId(req.params.productId);
  const quantity = req.body?.quantity;
  if (!productId || !Number.isInteger(quantity) || quantity < 0 || quantity > MAX_QTY) {
    return res.status(400).json({ error: `quantity must be 0-${MAX_QTY}` });
  }
  if (quantity === 0) {
    await pool.query('DELETE FROM cart_svc.cart_items WHERE user_id = $1 AND product_id = $2', [req.uid, productId]);
  } else {
    const { rowCount } = await pool.query(
      'UPDATE cart_svc.cart_items SET quantity = $3 WHERE user_id = $1 AND product_id = $2', [req.uid, productId, quantity]);
    if (!rowCount) return res.status(404).json({ error: 'item is not in the cart' });
  }
  res.json(await cartFor(req.uid));
}));

app.delete('/cart/:productId', requireUser, wrap(async (req, res) => {
  const productId = toId(req.params.productId);
  if (!productId) return res.status(404).json({ error: 'item is not in the cart' });
  await pool.query('DELETE FROM cart_svc.cart_items WHERE user_id = $1 AND product_id = $2', [req.uid, productId]);
  res.json(await cartFor(req.uid));
}));

app.delete('/cart', requireUser, wrap(async (req, res) => {
  await pool.query('DELETE FROM cart_svc.cart_items WHERE user_id = $1', [req.uid]);
  res.json(EMPTY_CART);
}));

// Listen only when run directly (node server.js); tests import the app instead.
if (require.main === module) {
  start(app, { service: SERVICE, port: process.env.PORT || 3004, pool, migrate });
}

module.exports = { app, pool, migrate };
