// Orders, stored in PostgreSQL schema order_svc.
// Checkout is a small saga across services:
//   1. read the user's cart from cart-service (prices come from product-service there)
//   2. reserve stock in inventory-service (all items or none)
//   3. charge the card in payment-service; if it is refused, release the stock again
//   4. insert the order lines in one transaction; if that fails, release the stock and refund the payment
//   5. clear the cart
// The card number and CVC are only forwarded to payment-service. They are never stored or logged here.
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { requiredEnv, wrap, toId, createApp, addHealthRoute, startIfMain, appendLog } = require('./service-kit');

const SERVICE = 'order-service';
const CART_SERVICE_URL = requiredEnv('CART_SERVICE_URL');
const INVENTORY_SERVICE_URL = requiredEnv('INVENTORY_SERVICE_URL');
const PAYMENT_SERVICE_URL = requiredEnv('PAYMENT_SERVICE_URL');
const pool = new Pool({ connectionString: requiredEnv('DATABASE_URL') });
const app = createApp({ service: SERVICE });
const COLS = `id, user_id AS "userId", product, quantity, status,
  unit_price::float AS "unitPrice", checkout_ref AS "checkoutRef", payment_id AS "paymentId", created_at AS "createdAt"`;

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
    ALTER TABLE order_svc.orders ADD COLUMN IF NOT EXISTS payment_id INT;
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

// Give the reserved stock back. Never throws.
async function releaseStock(stockItems) {
  try {
    await callJson(`${INVENTORY_SERVICE_URL}/internal/release`, { method: 'POST', body: { items: stockItems } });
  } catch (err) {
    console.error('stock release failed:', err.message);
  }
}

// Reserve stock for all items: returns an error response ({ status, body }) or null.
async function reserveStock(stockItems) {
  const reserve = await callJson(`${INVENTORY_SERVICE_URL}/internal/reserve`, { method: 'POST', body: { items: stockItems } });
  if (reserve.status === 409) return { status: 409, body: { error: reserve.data.error, product: reserve.data.product } };
  if (!reserve.ok) return { status: 502, body: { error: 'inventory-service unavailable' } };
  return null;
}

// Charge the card. A network error or timeout is reported as status 0.
async function chargeCard(payload) {
  try {
    return await callJson(`${PAYMENT_SERVICE_URL}/internal/charge`, { method: 'POST', body: payload });
  } catch (err) {
    console.error('payment charge failed:', err.message);
    return { status: 0, ok: false, data: {} };
  }
}

// Take a payment back after the order could not be saved. Never throws.
async function refundPayment(paymentId) {
  try {
    const res = await callJson(`${PAYMENT_SERVICE_URL}/internal/refund`, { method: 'POST', body: { paymentId } });
    if (!res.ok) console.error('payment refund failed: HTTP', res.status);
  } catch (err) {
    console.error('payment refund failed:', err.message);
  }
}

// Insert all order lines in one transaction.
async function saveOrders(uid, items, checkoutRef, paymentId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const orders = [];
    for (const item of items) {
      const { rows } = await client.query(
        `INSERT INTO order_svc.orders (user_id, product, quantity, status, unit_price, checkout_ref, payment_id)
         VALUES ($1, $2, $3, 'paid', $4, $5, $6) RETURNING ${COLS}`,
        [uid, item.name, item.quantity, item.price, checkoutRef, paymentId]);
      orders.push(rows[0]);
    }
    await client.query('COMMIT');
    return orders;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const roundMoney = n => Math.round(n * 100) / 100;

// One orders.log line per checkout attempt that reached the charge. Contains no card data.
function logCheckout(ctx, status, extra = {}) {
  return appendLog('orders.log', SERVICE, {
    event: 'checkout',
    checkoutRef: ctx.checkoutRef,
    userId: ctx.userId,
    total: ctx.total,
    currency: 'USD',
    items: ctx.items.map(i => ({ product: i.name, quantity: i.quantity, unitPrice: i.price })),
    status,
    ...extra,
  });
}

// The charge did not succeed: give the stock back and map the answer to a response.
async function rejectCharge(ctx, stockItems, charge) {
  await releaseStock(stockItems);
  const paymentId = charge.data.payment ? charge.data.payment.id : undefined;
  if (charge.status === 402) {
    await logCheckout(ctx, 'payment_declined', { paymentId, failureCode: charge.data.code });
    return { status: 402, body: { error: charge.data.error, code: charge.data.code } };
  }
  await logCheckout(ctx, 'payment_failed');
  if (charge.status === 400) return { status: 400, body: { error: charge.data.error } };
  return { status: 502, body: { error: 'payment-service unavailable' } };
}

// Charged but could not save the orders: undo the stock reservation and the payment, then rethrow.
async function compensate(ctx, stockItems, paymentId, err) {
  await releaseStock(stockItems);
  await refundPayment(paymentId);
  await logCheckout(ctx, 'save_failed', { paymentId });
  throw err;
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
  await appendLog('orders.log', SERVICE, { event: 'order', orderId: rows[0].id, userId, product: rows[0].product, quantity: rows[0].quantity });
  res.status(201).json(rows[0]);
}));

// Turn the signed-in user's cart into paid orders. Body: { card: { number, expMonth, expYear, cvc, name } }.
app.post('/orders/checkout', wrap(async (req, res) => {
  const uid = toId(req.headers['x-user-id']);
  if (!uid) return res.status(401).json({ error: 'sign in required' });
  const card = req.body?.card;
  if (!card || typeof card !== 'object' || Array.isArray(card)) return res.status(400).json({ error: 'card details are required' });
  const userHeaders = { 'X-User-Id': String(uid) };

  const cart = await callJson(`${CART_SERVICE_URL}/cart`, { headers: userHeaders });
  if (!cart.ok) return res.status(502).json({ error: 'cart-service unavailable' });
  const items = cart.data.items || [];
  if (!items.length) return res.status(400).json({ error: 'your cart is empty' });

  const stockItems = items.map(i => ({ product: i.name, quantity: i.quantity }));
  const reserveError = await reserveStock(stockItems);
  if (reserveError) return res.status(reserveError.status).json(reserveError.body);

  const ctx = {
    checkoutRef: crypto.randomUUID(),
    userId: uid,
    items,
    total: roundMoney(items.reduce((sum, i) => sum + i.price * i.quantity, 0)),
  };
  const charge = await chargeCard({ userId: uid, checkoutRef: ctx.checkoutRef, amount: ctx.total, currency: 'USD', card });
  if (charge.status !== 201) {
    const rejected = await rejectCharge(ctx, stockItems, charge);
    return res.status(rejected.status).json(rejected.body);
  }

  const payment = charge.data.payment;
  let orders;
  try {
    orders = await saveOrders(uid, items, ctx.checkoutRef, payment.id);
  } catch (err) {
    return compensate(ctx, stockItems, payment.id, err);
  }
  await logCheckout(ctx, 'paid', { paymentId: payment.id });
  await callJson(`${CART_SERVICE_URL}/cart`, { method: 'DELETE', headers: userHeaders })
    .catch(e => console.error('cart clear failed:', e.message));
  res.status(201).json({ checkoutRef: ctx.checkoutRef, total: ctx.total, orders, payment });
}));

startIfMain(module, app, { service: SERVICE, port: process.env.PORT || 3003, pool, migrate });

module.exports = { app, pool, migrate };
