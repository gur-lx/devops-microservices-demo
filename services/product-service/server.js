// Product catalog, stored in PostgreSQL schema product_svc.
const { Pool } = require('pg');
const { requiredEnv, wrap, toId, createApp, addHealthRoute, start } = require('./service-kit');

const SERVICE = 'product-service';
const pool = new Pool({ connectionString: requiredEnv('DATABASE_URL') });
const app = createApp();
const COLS = 'id, name, price::float AS price, category, description, icon';

// Catalog used by the shop. Inserted only if a product with that name does not exist yet.
const CATALOG = [
  ['Keyboard', 29.99, 'Peripherals', 'Full-size wired keyboard with quiet membrane keys.', '⌨️'],
  ['Mouse', 14.99, 'Peripherals', 'Ergonomic optical mouse, 1600 DPI.', '🖱️'],
  ['Mechanical Keyboard', 69.99, 'Peripherals', 'Tenkeyless mechanical keyboard with brown switches and RGB backlight.', '⌨️'],
  ['Webcam HD', 49.99, 'Peripherals', '1080p webcam with dual microphones for video calls.', '📷'],
  ['27-inch Monitor', 199.99, 'Displays', '27-inch IPS monitor, 2560x1440, 75 Hz.', '🖥️'],
  ['Laptop Stand', 24.99, 'Accessories', 'Adjustable aluminium stand that raises the screen to eye level.', '💻'],
  ['USB-C Hub', 39.99, 'Accessories', '7-in-1 hub: HDMI, 3x USB-A, SD, microSD and 100 W pass-through.', '🔌'],
  ['Mouse Pad XL', 9.99, 'Accessories', 'Extra-large desk mat with stitched edges.', '🟫'],
  ['Wireless Headphones', 89.99, 'Audio', 'Over-ear Bluetooth headphones with active noise cancelling.', '🎧'],
  ['USB Microphone', 59.99, 'Audio', 'Cardioid condenser microphone for streaming and meetings.', '🎙️'],
  ['External SSD 1TB', 79.99, 'Storage', 'Portable USB-C SSD, up to 1050 MB/s.', '💾'],
  ['USB Flash Drive 64GB', 11.99, 'Storage', 'Compact USB 3.2 flash drive.', '🔑'],
];

async function migrate() {
  await pool.query(`
    CREATE SCHEMA IF NOT EXISTS product_svc;
    CREATE TABLE IF NOT EXISTS product_svc.products (
      id    SERIAL PRIMARY KEY,
      name  VARCHAR(100) NOT NULL UNIQUE,
      price NUMERIC(10,2) NOT NULL CHECK (price >= 0)
    );
    ALTER TABLE product_svc.products ADD COLUMN IF NOT EXISTS category    VARCHAR(40) NOT NULL DEFAULT 'General';
    ALTER TABLE product_svc.products ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
    ALTER TABLE product_svc.products ADD COLUMN IF NOT EXISTS icon        VARCHAR(16) NOT NULL DEFAULT '📦';`);
  for (const [name, price, category, description, icon] of CATALOG) {
    // New products are inserted; existing ones only get their empty catalog fields filled in.
    await pool.query(
      `INSERT INTO product_svc.products AS p (name, price, category, description, icon) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (name) DO UPDATE SET
         category    = CASE WHEN p.category = 'General' THEN EXCLUDED.category ELSE p.category END,
         description = CASE WHEN p.description = '' THEN EXCLUDED.description ELSE p.description END,
         icon        = CASE WHEN p.icon = '📦' THEN EXCLUDED.icon ELSE p.icon END`,
      [name, price, category, description, icon]);
  }
}

addHealthRoute(app, SERVICE, pool);

// GET /products?category=Audio&q=usb
app.get('/products', wrap(async (req, res) => {
  const where = [];
  const params = [];
  if (req.query.category) {
    params.push(String(req.query.category));
    where.push(`category = $${params.length}`);
  }
  if (req.query.q) {
    params.push(`%${String(req.query.q).slice(0, 50)}%`);
    where.push(`(name ILIKE $${params.length} OR description ILIKE $${params.length})`);
  }
  const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { rows } = await pool.query(`SELECT ${COLS} FROM product_svc.products ${filter} ORDER BY id`, params);
  res.json(rows);
}));

app.get('/products/categories', wrap(async (req, res) => {
  const { rows } = await pool.query(
    'SELECT category, count(*)::int AS count FROM product_svc.products GROUP BY category ORDER BY category');
  res.json(rows);
}));

app.get('/products/:id', wrap(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) return res.status(404).json({ error: 'not found' });
  const { rows } = await pool.query(`SELECT ${COLS} FROM product_svc.products WHERE id = $1`, [id]);
  if (!rows.length) return res.status(404).json({ error: 'not found' });
  res.json(rows[0]);
}));

// Listen only when run directly (node server.js); tests import the app instead.
if (require.main === module) {
  start(app, { service: SERVICE, port: process.env.PORT || 3002, pool, migrate });
}

module.exports = { app, pool, migrate };
