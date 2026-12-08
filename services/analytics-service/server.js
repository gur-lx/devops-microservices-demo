// Aggregates live numbers from the other services over HTTP.
// It owns no data itself, so the stats always match what the services hold.
const { requiredEnv, createApp, addHealthRoute, start } = require('./service-kit');

const SERVICE = 'analytics-service';
const app = createApp();
const startedAt = Date.now();

const URLS = {
  user: requiredEnv('USER_SERVICE_URL'),
  order: requiredEnv('ORDER_SERVICE_URL'),
  product: requiredEnv('PRODUCT_SERVICE_URL'),
  auth: requiredEnv('AUTH_SERVICE_URL'),
};

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

const valueOf = result => (result.status === 'fulfilled' ? result.value : null);
const stateOf = result => (result.status === 'fulfilled' ? 'up' : 'down');

// Revenue = sum of quantity x unit price. Shop orders store the price paid;
// older orders fall back to the current list price of the product with that name.
function revenue(orders, products) {
  if (!orders || !products) return null;
  const listPrice = new Map(products.map(p => [String(p.name).toLowerCase(), Number(p.price)]));
  const total = orders.reduce((sum, o) => {
    const unit = o.unitPrice ?? listPrice.get(String(o.product).toLowerCase()) ?? 0;
    return sum + Number(unit) * Number(o.quantity || 0);
  }, 0);
  return Math.round(total * 100) / 100;
}

addHealthRoute(app, SERVICE);

app.get('/stats', async (req, res) => {
  const [users, orders, products, accounts] = await Promise.allSettled([
    getJson(`${URLS.user}/users`),
    getJson(`${URLS.order}/orders`),
    getJson(`${URLS.product}/products`),
    getJson(`${URLS.auth}/accounts/count`),
  ]);
  const userList = valueOf(users);
  const orderList = valueOf(orders);
  const productList = valueOf(products);

  res.json({
    totalUsers: userList ? userList.length : null,
    totalOrders: orderList ? orderList.length : null,
    totalProducts: productList ? productList.length : null,
    totalRevenue: revenue(orderList, productList),
    registeredAccounts: valueOf(accounts)?.count ?? null,
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    sources: {
      'user-service': stateOf(users),
      'order-service': stateOf(orders),
      'product-service': stateOf(products),
      'auth-service': stateOf(accounts),
    },
  });
});

// Listen only when run directly (node server.js); tests import the app instead.
if (require.main === module) {
  start(app, { service: SERVICE, port: process.env.PORT || 3012 });
}

module.exports = { app };
