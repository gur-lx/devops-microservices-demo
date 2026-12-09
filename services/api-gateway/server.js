const express = require('express');
const { createProxyMiddleware } = require('http-proxy-middleware');
const swaggerUi = require('swagger-ui-express');
const jwt = require('jsonwebtoken');
const openapiSpec = require('./openapi');
const { requiredEnv, startIfMain, addMetrics } = require('./service-kit');


const app = express();
app.disable('x-powered-by');
addMetrics(app, 'api-gateway');
const PORT = process.env.PORT || 8080;

const SERVICES = {
  'user-service': { url: requiredEnv('USER_SERVICE_URL'), apiPath: '/api/users', targetPath: '/users' },
  'product-service': { url: requiredEnv('PRODUCT_SERVICE_URL'), apiPath: '/api/products', targetPath: '/products' },
  'order-service': { url: requiredEnv('ORDER_SERVICE_URL'), apiPath: '/api/orders', targetPath: '/orders' },
  'cart-service': { url: requiredEnv('CART_SERVICE_URL'), apiPath: '/api/cart', targetPath: '/cart' },
  'inventory-service': { url: requiredEnv('INVENTORY_SERVICE_URL'), apiPath: '/api/inventory', targetPath: '/inventory' },
  'payment-service': { url: requiredEnv('PAYMENT_SERVICE_URL'), apiPath: '/api/payments', targetPath: '/payments' },
  'notification-service': { url: requiredEnv('NOTIFICATION_SERVICE_URL'), apiPath: '/api/notifications', targetPath: '/notifications' },
  'review-service': { url: requiredEnv('REVIEW_SERVICE_URL'), apiPath: '/api/reviews', targetPath: '/reviews' },
  'auth-service': { url: requiredEnv('AUTH_SERVICE_URL'), apiPath: '/api/auth', targetPath: '' },
  'shipping-service': { url: requiredEnv('SHIPPING_SERVICE_URL'), apiPath: '/api/shipments', targetPath: '/shipments' },
  'search-service': { url: requiredEnv('SEARCH_SERVICE_URL'), apiPath: '/api/search', targetPath: '/search' },
  'analytics-service': { url: requiredEnv('ANALYTICS_SERVICE_URL'), apiPath: '/api/stats', targetPath: '/stats' },
};

// Metrics label for proxied requests: the api prefix that matched (keeps cardinality low).
const METRIC_PREFIXES = ['/api/health', ...Object.values(SERVICES).map(s => s.apiPath)];
app.use((req, res, next) => {
  const prefix = METRIC_PREFIXES.find(p => req.path === p || req.path.startsWith(`${p}/`));
  if (prefix) res.locals.metricsRoute = prefix;
  next();
});
// Internal endpoints such as /metrics must never be reachable through the proxies
// (auth-service is mounted at '' so /api/auth/metrics would otherwise reach it).
function decodedPath(req) {
  try {
    return decodeURIComponent(req.path);
  } catch {
    return req.path;
  }
}
app.use('/api', (req, res, next) => {
  if (/(^|\/)metrics\/?$/i.test(decodedPath(req))) return res.status(404).json({ error: 'not found' });
  next();
});
// ---------- Authentication ----------
// auth-service signs a JWT and stores it in the HttpOnly "sid" cookie. The gateway verifies it
// once here and forwards the caller's identity to the services as X-User-* headers. Those headers
// are always removed from the incoming request first, so a client can never forge them.
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 16) {
  console.error('JWT_SECRET must be set (at least 16 characters)');
  process.exit(1);
}
const IDENTITY_HEADERS = ['x-user-id', 'x-account-id', 'x-username', 'x-user-role'];

function readToken(req) {
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Bearer ')) return auth.slice(7);
  const pair = String(req.headers.cookie || '').split(';').map(c => c.trim()).find(c => c.startsWith('sid='));
  return pair ? decodeURIComponent(pair.slice(4)) : null;
}

// Routes that need a signed-in user. Reads stay public so the dashboard works for visitors;
// every write and every per-user resource requires a session.
function requiresAuth(req) {
  const path = req.path;
  if (!path.startsWith('/api/') || path.startsWith('/api/auth/') || path.startsWith('/api/health/')) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') return true;
  return path === '/api/cart' || path.startsWith('/api/cart/') || path === '/api/orders/mine' || path === '/api/payments/mine';
}

app.use((req, res, next) => {
  IDENTITY_HEADERS.forEach(h => delete req.headers[h]);
  const token = readToken(req);
  if (token) {
    try {
      const claims = jwt.verify(token, JWT_SECRET);
      if (claims.uid) req.headers['x-user-id'] = String(claims.uid);
      req.headers['x-account-id'] = String(claims.sub);
      req.headers['x-username'] = String(claims.username || '');
      req.headers['x-user-role'] = String(claims.role || 'customer');
      req.user = claims;
    } catch { /* invalid or expired token: treated as anonymous */ }
  }
  if (requiresAuth(req)) {
    if (!req.user) return res.status(401).json({ error: 'sign in required' });
    if (!req.user.uid) return res.status(403).json({ error: 'account has no user profile' });
  }
  next();
});

app.get('/health', (req, res) => res.json({ status: 'ok', service: 'api-gateway' }));

app.get('/version', (req, res) => res.json({
  version: process.env.BUILD_VERSION || 'dev',
  domain: process.env.BUILD_DOMAIN || null,
  serviceCount: Object.keys(SERVICES).length,
}));

app.get('/api-docs.json', (req, res) => res.json(openapiSpec));
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(openapiSpec, {
  customSiteTitle: 'Microservices Demo API Docs',
}));

// Mounted at app-level (not via app.use('/api/x', ...)) so Express does
// NOT strip the prefix from req.url before the proxy sees it — pathRewrite
// needs the full original path to rewrite it correctly.
// Health-check passthroughs (checked before the general routes below, since
// pathFilter matches by prefix and '/api/health/*' would otherwise never be reached).
Object.entries(SERVICES).forEach(([name, { url }]) => {
  app.use(createProxyMiddleware({
    pathFilter: `/api/health/${name}`,
    target: url,
    changeOrigin: true,
    pathRewrite: { [`^/api/health/${name}`]: '/health' },
  }));
});

Object.entries(SERVICES).forEach(([, { url, apiPath, targetPath }]) => {
  app.use(createProxyMiddleware({
    pathFilter: apiPath,
    target: url,
    changeOrigin: true,
    pathRewrite: { [`^${apiPath}`]: targetPath },
  }));
});

// Each proxy middleware adds one 'close' listener to the server; 24 proxies exceed Node's default of 10.
startIfMain(module, app, { service: 'api-gateway', port: PORT, maxListeners: Object.keys(SERVICES).length * 2 + 5 });

module.exports = { app };
