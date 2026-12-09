// FAKE payment gateway (test mode): no real money moves and no real card network is called.
// order-service calls POST /internal/charge on the private network (the API gateway cannot reach /internal/*).
// PCI-DSS rule: the full card number and the CVC are validated in memory only. They are never
// stored, logged or returned. Only brand, last 4 digits, expiry and cardholder name are kept.
const { Pool } = require('pg');
const { requiredEnv, wrap, toId, createApp, addHealthRoute, startIfMain, appendLog } = require('./service-kit');

const SERVICE = 'payment-service';
const LOG_FILE = 'payments.log';
const pool = new Pool({ connectionString: requiredEnv('DATABASE_URL') });
const app = createApp({ service: SERVICE });

// Test cards: number -> [failure code, message]. Any other valid card succeeds.
const DECLINES = {
  4000000000000002: ['card_declined', 'card declined'],
  4000000000009995: ['insufficient_funds', 'insufficient funds'],
};

const COLUMNS = `id, user_id, checkout_ref, amount::float AS amount, currency, status, card_brand, card_last4,
  exp_month, exp_year, cardholder, failure_code, created_at, refunded_at`;
const PUBLIC_COLUMNS = 'id, amount::float AS amount, currency, status, card_brand, card_last4, created_at';

async function migrate() {
  await pool.query(`
    CREATE SCHEMA IF NOT EXISTS payment_svc;
    CREATE TABLE IF NOT EXISTS payment_svc.payments (
      id           SERIAL PRIMARY KEY,
      user_id      INT NOT NULL,
      checkout_ref VARCHAR(36) NOT NULL,
      amount       NUMERIC(10,2) NOT NULL CHECK (amount > 0),
      currency     VARCHAR(3) NOT NULL DEFAULT 'USD',
      status       VARCHAR(20) NOT NULL,
      card_brand   VARCHAR(20) NOT NULL,
      card_last4   CHAR(4) NOT NULL,
      exp_month    SMALLINT NOT NULL,
      exp_year     SMALLINT NOT NULL,
      cardholder   VARCHAR(60) NOT NULL,
      failure_code VARCHAR(40),
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      refunded_at  TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS payments_user_id_idx ON payment_svc.payments (user_id);`);
}

// ---- card validation (pure functions) ----

function luhnValid(digits) {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.codePointAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

function brandOf(number) {
  const p2 = Number.parseInt(number.slice(0, 2), 10);
  const p4 = Number.parseInt(number.slice(0, 4), 10);
  if (number.startsWith('4')) return 'visa';
  if ((p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720)) return 'mastercard';
  if (p2 === 34 || p2 === 37) return 'amex';
  if (p4 === 6011 || p2 === 65) return 'discover';
  return 'card';
}

function toInt(value) {
  if (typeof value === 'number') return Number.isInteger(value) ? value : null;
  return typeof value === 'string' && /^\d{1,4}$/.test(value.trim()) ? Number.parseInt(value, 10) : null;
}

function numberError(number) {
  if (!/^\d+$/.test(number)) return 'card number must contain digits only';
  if (number.length < 13 || number.length > 19) return 'card number must have 13-19 digits';
  if (!luhnValid(number)) return 'card number is invalid';
  return null;
}

function cvcError(cvc, brand) {
  const length = brand === 'amex' ? 4 : 3;
  if (typeof cvc !== 'string' || !new RegExp(String.raw`^\d{${length}}$`).test(cvc)) return `security code must be ${length} digits`;
  return null;
}

function expiryError(expMonth, expYear, now = new Date()) {
  const month = toInt(expMonth);
  if (month === null || month < 1 || month > 12) return 'expiry month must be 1-12';
  let year = toInt(expYear);
  if (year === null || (year > 99 && year < 1000)) return 'expiry year is invalid';
  if (year < 100) year += 2000;
  // valid through the end of the expiry month
  if (year * 12 + month - 1 < now.getFullYear() * 12 + now.getMonth()) return 'card has expired';
  return null;
}

function nameError(name) {
  if (typeof name !== 'string' || name.trim().length < 2 || name.trim().length > 60) return 'cardholder name must be 2-60 characters';
  return null;
}

// Returns { error } or { card } (card holds only what may be stored).
function checkCard(card) {
  if (!card || typeof card !== 'object') return { error: 'card is required' };
  const number = typeof card.number === 'string' || typeof card.number === 'number'
    ? String(card.number).replaceAll(/[\s-]/g, '') : '';
  const brand = brandOf(number);
  const error = numberError(number) || cvcError(card.cvc, brand) || expiryError(card.expMonth, card.expYear) || nameError(card.name);
  if (error) return { error };
  const year = toInt(card.expYear);
  return {
    card: {
      number,
      brand,
      last4: number.slice(-4),
      expMonth: toInt(card.expMonth),
      expYear: year < 100 ? year + 2000 : year,
      cardholder: card.name.trim(),
    },
  };
}

function checkRequest(body) {
  const userId = toId(body?.userId);
  if (!userId) return { error: 'userId must be a positive integer' };
  const checkoutRef = body.checkoutRef;
  if (typeof checkoutRef !== 'string' || !checkoutRef || checkoutRef.length > 36) return { error: 'checkoutRef is required (max 36 characters)' };
  if (typeof body.amount !== 'number' || !Number.isFinite(body.amount) || Math.round(body.amount * 100) < 1) return { error: 'amount must be a number greater than 0' };
  const currency = body.currency ?? 'USD';
  if (typeof currency !== 'string' || !/^[A-Za-z]{3}$/.test(currency)) return { error: 'currency must be 3 letters' };
  const checked = checkCard(body.card);
  if (checked.error) return { error: checked.error };
  return {
    userId,
    checkoutRef,
    amount: Math.round(body.amount * 100) / 100,
    currency: currency.toUpperCase(),
    card: checked.card,
  };
}

// ---- mapping ----

const toPayment = r => ({
  id: r.id,
  userId: r.user_id,
  checkoutRef: r.checkout_ref,
  amount: r.amount,
  currency: r.currency,
  status: r.status,
  brand: r.card_brand,
  last4: r.card_last4,
  expMonth: r.exp_month,
  expYear: r.exp_year,
  cardholder: r.cardholder,
  failureCode: r.failure_code,
  createdAt: r.created_at,
  refundedAt: r.refunded_at,
});

const toPublic = r => ({
  id: r.id,
  amount: r.amount,
  currency: r.currency,
  status: r.status,
  brand: r.card_brand,
  last4: r.card_last4,
  createdAt: r.created_at,
});

async function insertPayment(req) {
  const decline = DECLINES[req.card.number];
  const { rows } = await pool.query(
    `INSERT INTO payment_svc.payments
       (user_id, checkout_ref, amount, currency, status, card_brand, card_last4, exp_month, exp_year, cardholder, failure_code)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING ${COLUMNS}`,
    [req.userId, req.checkoutRef, req.amount, req.currency, decline ? 'declined' : 'succeeded', req.card.brand,
      req.card.last4, req.card.expMonth, req.card.expYear, req.card.cardholder, decline ? decline[0] : null]);
  return { payment: toPayment(rows[0]), decline };
}

addHealthRoute(app, SERVICE, pool);

app.post('/internal/charge', wrap(async (req, res) => {
  const checked = checkRequest(req.body);
  if (checked.error) return res.status(400).json({ error: checked.error });
  const { payment, decline } = await insertPayment(checked);
  await appendLog(LOG_FILE, SERVICE, {
    event: 'payment',
    paymentId: payment.id,
    userId: payment.userId,
    checkoutRef: payment.checkoutRef,
    amount: payment.amount,
    currency: payment.currency,
    status: payment.status,
    failureCode: payment.failureCode,
    brand: payment.brand,
    last4: payment.last4,
    expMonth: payment.expMonth,
    expYear: payment.expYear,
    cardholder: payment.cardholder,
  });
  if (decline) return res.status(402).json({ error: decline[1], code: decline[0], payment });
  res.status(201).json({ payment });
}));

app.post('/internal/refund', wrap(async (req, res) => {
  const id = toId(req.body?.paymentId);
  if (!id) return res.status(400).json({ error: 'paymentId must be a positive integer' });
  const { rows } = await pool.query(
    `UPDATE payment_svc.payments SET status = 'refunded', refunded_at = now()
     WHERE id = $1 AND status = 'succeeded' RETURNING ${COLUMNS}`, [id]);
  if (!rows.length) return res.status(404).json({ error: 'payment not found' });
  const payment = toPayment(rows[0]);
  await appendLog(LOG_FILE, SERVICE, {
    event: 'refund',
    paymentId: payment.id,
    userId: payment.userId,
    checkoutRef: payment.checkoutRef,
    amount: payment.amount,
  });
  res.json({ payment });
}));

app.get('/payments', wrap(async (req, res) => {
  const { rows } = await pool.query(`SELECT ${PUBLIC_COLUMNS} FROM payment_svc.payments ORDER BY id DESC LIMIT 100`);
  res.json(rows.map(toPublic));
}));

app.get('/payments/mine', wrap(async (req, res) => {
  const uid = toId(req.headers['x-user-id']);
  if (!uid) return res.status(401).json({ error: 'sign in required' });
  const { rows } = await pool.query(
    `SELECT ${COLUMNS} FROM payment_svc.payments WHERE user_id = $1 ORDER BY id DESC LIMIT 100`, [uid]);
  res.json(rows.map(toPayment));
}));

app.get('/payments/:id', wrap(async (req, res) => {
  const id = toId(req.params.id);
  const { rows } = id
    ? await pool.query(`SELECT ${PUBLIC_COLUMNS} FROM payment_svc.payments WHERE id = $1`, [id])
    : { rows: [] };
  if (!rows.length) return res.status(404).json({ error: 'not found' });
  res.json(toPublic(rows[0]));
}));

startIfMain(module, app, { service: SERVICE, port: process.env.PORT || 3006, pool, migrate });

module.exports = { app, pool, migrate };
