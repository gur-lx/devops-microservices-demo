const HEALTH_ENDPOINTS = {
  'frontend': '/',
  'api-gateway': '/gateway-health',
  'user-service': '/api/health/user-service',
  'product-service': '/api/health/product-service',
  'order-service': '/api/health/order-service',
  'cart-service': '/api/health/cart-service',
  'inventory-service': '/api/health/inventory-service',
  'payment-service': '/api/health/payment-service',
  'notification-service': '/api/health/notification-service',
  'review-service': '/api/health/review-service',
  'auth-service': '/api/health/auth-service',
  'shipping-service': '/api/health/shipping-service',
  'search-service': '/api/health/search-service',
  'analytics-service': '/api/health/analytics-service',
  // No direct route to the database: user-service runs SELECT 1 on every health check
  // and reports the result in its "db" field.
  'postgres': '/api/health/user-service',
};

function setTheme(theme) {
  const isLight = theme === 'light';
  document.documentElement.dataset.theme = isLight ? 'light' : 'dark';
  const toggle = document.getElementById('theme-toggle');
  if (!toggle) return;
  toggle.setAttribute('aria-pressed', String(isLight));
  toggle.setAttribute('aria-label', isLight ? 'Switch to dark mode' : 'Switch to light mode');
  toggle.querySelector('.theme-toggle-icon').textContent = isLight ? '☾' : '☀';
  toggle.querySelector('.theme-toggle-label').textContent = isLight ? 'Dark mode' : 'Light mode';
}

const savedTheme = localStorage.getItem('dashboard-theme');
setTheme(savedTheme === 'light' ? 'light' : 'dark');
document.getElementById('theme-toggle').addEventListener('click', () => {
  const nextTheme = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  localStorage.setItem('dashboard-theme', nextTheme);
  setTheme(nextTheme);
});

// Escape dynamic/server-provided values before injecting into innerHTML.
// Backends keep data in memory with minimal validation, so a value like a
// user name could contain HTML; escaping here prevents stored/reflected XSS.
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

// Only write to the DOM when the value actually changed. The dashboard
// re-polls health/stats/deploy-info on timers (every 8s / 30s); rewriting
// identical text each cycle forces needless repaints that read as a flicker.
function setText(el, value) {
  const next = String(value);
  if (el && el.textContent !== next) el.textContent = next;
}

function buildHealthGrid() {
  const grid = document.getElementById('health-grid');
  grid.innerHTML = Object.keys(HEALTH_ENDPOINTS).map(service => `
    <div class="health-card" data-service="${service}">
      <div class="health-top">
        <span class="dot dot-pending"></span>
        <span class="health-name">${service}</span>
      </div>
      <div class="health-meta">
        <span class="latency">&mdash;</span>
        <span class="status-text">checking&hellip;</span>
      </div>
    </div>
  `).join('');
}

async function checkHealth(service, path) {
  const card = document.querySelector(`.health-card[data-service="${service}"]`);
  const dot = card.querySelector('.dot');
  const latencyEl = card.querySelector('.latency');
  const statusEl = card.querySelector('.status-text');

  const started = performance.now();
  try {
    const res = await fetch(path, { cache: 'no-store' });
    const elapsed = Math.round(performance.now() - started);
    if (!res.ok) throw new Error('bad status');
    if (service === 'postgres') {
      const data = await res.json().catch(() => ({}));
      if (data.db !== 'up') throw new Error('db down');
    }
    if (dot.className !== 'dot dot-ok') dot.className = 'dot dot-ok';
    card.classList.add('is-ok');
    card.classList.remove('is-down');
    setText(latencyEl, `${elapsed}ms`);
    setText(statusEl, 'healthy');
  } catch (err) {
    console.warn(`${service} health check failed:`, err.message);
    if (dot.className !== 'dot dot-down') dot.className = 'dot dot-down';
    card.classList.add('is-down');
    card.classList.remove('is-ok');
    setText(latencyEl, '—');
    setText(statusEl, 'unreachable');
  }
}

function pollHealth() {
  Object.entries(HEALTH_ENDPOINTS).forEach(([service, path]) => checkHealth(service, path));
}

async function loadUsers() {
  const body = document.getElementById('users-body');
  const count = document.getElementById('users-count');
  try {
    const res = await fetch('/api/users', { cache: 'no-store' });
    const users = await res.json();
    count.textContent = users.length;
    body.innerHTML = users.map(u => `<tr><td>${escapeHtml(u.id)}</td><td>${escapeHtml(u.name)}</td></tr>`).join('');
  } catch (err) {
    console.warn('load users failed:', err.message);
    body.innerHTML = '<tr><td colspan="2" class="empty-row">could not reach user-service</td></tr>';
  }
}

async function loadProducts() {
  const body = document.getElementById('products-body');
  const count = document.getElementById('products-count');
  try {
    const res = await fetch('/api/products', { cache: 'no-store' });
    const products = await res.json();
    count.textContent = products.length;
    body.innerHTML = products.map(p => `<tr><td>${escapeHtml(p.id)}</td><td>${escapeHtml(p.name)}</td><td>$${Number(p.price).toFixed(2)}</td></tr>`).join('');
  } catch (err) {
    console.warn('load products failed:', err.message);
    body.innerHTML = '<tr><td colspan="3" class="empty-row">could not reach product-service</td></tr>';
  }
}

async function loadOrders() {
  const body = document.getElementById('orders-body');
  const count = document.getElementById('orders-count');
  try {
    const res = await fetch('/api/orders', { cache: 'no-store' });
    const orders = await res.json();
    count.textContent = orders.length;
    body.innerHTML = orders.map(o => `<tr><td>${escapeHtml(o.id)}</td><td>${escapeHtml(o.product)}</td><td>${escapeHtml(o.quantity)}</td><td>${escapeHtml(o.status)}</td></tr>`).join('');
  } catch (err) {
    console.warn('load orders failed:', err.message);
    body.innerHTML = '<tr><td colspan="4" class="empty-row">could not reach order-service</td></tr>';
  }
}

function paymentRow(p) {
  const card = window.App.cardLabel(p.brand, p.last4);
  const status = escapeHtml(p.status);
  return `<tr><td>${escapeHtml(p.id)}</td><td>$${Number(p.amount).toFixed(2)}</td><td class="card-cell">${escapeHtml(card)}</td><td><span class="status-pill status-${status}">${status}</span></td></tr>`;
}

async function loadPayments() {
  const body = document.getElementById('payments-body');
  const count = document.getElementById('payments-count');
  try {
    const res = await fetch('/api/payments', { cache: 'no-store' });
    if (!res.ok) throw new Error('bad status');
    const payments = await res.json();
    count.textContent = payments.length;
    body.innerHTML = payments.map(paymentRow).join('');
  } catch (err) {
    console.warn('load payments failed:', err.message);
    body.innerHTML = '<tr><td colspan="4" class="empty-row">could not reach payment-service</td></tr>';
  }
}

async function loadInventory() {
  const body = document.getElementById('inventory-body');
  const count = document.getElementById('inventory-count');
  try {
    const res = await fetch('/api/inventory', { cache: 'no-store' });
    const inventory = await res.json();
    count.textContent = inventory.length;
    body.innerHTML = inventory.map(i => `<tr><td>${escapeHtml(i.id)}</td><td>${escapeHtml(i.product)}</td><td>${escapeHtml(i.stock)}</td></tr>`).join('');
  } catch (err) {
    console.warn('load inventorys failed:', err.message);
    body.innerHTML = '<tr><td colspan="3" class="empty-row">could not reach inventory-service</td></tr>';
  }
}

const STAT_IDS = ['stat-users', 'stat-accounts', 'stat-orders', 'stat-products', 'stat-revenue', 'stat-uptime'];
const lastStats = {};

function formatUptime(seconds) {
  const s = Number(seconds) || 0;
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

// Briefly highlight a tile when its number changes, so a new user/order is visible at once.
function setStat(id, value) {
  const el = document.getElementById(id);
  const text = value === null || value === undefined ? '—' : String(value);
  if (lastStats[id] !== undefined && lastStats[id] !== text && id !== 'stat-uptime') {
    const tile = el.closest('.stat-tile');
    // Remove and re-add on the next frame so the CSS animation restarts.
    tile.classList.remove('stat-bump');
    requestAnimationFrame(() => tile.classList.add('stat-bump'));
  }
  lastStats[id] = text;
  setText(el, text);
}

async function loadStats() {
  try {
    const res = await fetch('/api/stats', { cache: 'no-store' });
    if (!res.ok) throw new Error('bad status');
    const stats = await res.json();
    setStat('stat-users', stats.totalUsers);
    setStat('stat-accounts', stats.registeredAccounts);
    setStat('stat-orders', stats.totalOrders);
    setStat('stat-products', stats.totalProducts);
    setStat('stat-revenue', stats.totalRevenue === null ? null : `$${Number(stats.totalRevenue).toFixed(2)}`);
    setStat('stat-uptime', formatUptime(stats.uptimeSeconds));
    renderSources(stats.sources || {});
    setText(document.getElementById('stats-updated'), `updated ${new Date().toLocaleTimeString()}`);
  } catch (err) {
    console.warn('load stats failed:', err.message);
    STAT_IDS.forEach(id => setStat(id, null));
    setText(document.getElementById('stats-updated'), 'analytics unreachable');
  }
}

function renderSources(sources) {
  const box = document.getElementById('stats-sources');
  const html = Object.entries(sources).map(([name, state]) =>
    `<span class="source-chip ${state === 'up' ? 'is-up' : 'is-down'}"><span class="dot ${state === 'up' ? 'dot-ok' : 'dot-down'}"></span>${escapeHtml(name)}</span>`
  ).join('');
  if (box.innerHTML !== html) box.innerHTML = html;
}

const toast = window.App.toast;

// ---- API Console: fires a real request and animates it hop by hop ----

const HOP_DELAY_MS = 220;

const flowNodes = {
  browser: document.querySelector('.flow-node[data-node="browser"]'),
  frontend: document.querySelector('.flow-node[data-node="frontend"]'),
  gateway: document.querySelector('.flow-node[data-node="gateway"]'),
  target: document.querySelector('.flow-node[data-node="target"]'),
};
const flowArrows = {
  'browser-frontend': document.querySelector('.flow-arrow[data-arrow="browser-frontend"]'),
  'frontend-gateway': document.querySelector('.flow-arrow[data-arrow="frontend-gateway"]'),
  'gateway-target': document.querySelector('.flow-arrow[data-arrow="gateway-target"]'),
};
const flowTargetLabel = document.getElementById('flow-target-label');
const flowTargetSub = document.getElementById('flow-target-sub');
const consoleLog = document.getElementById('console-log');

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function clearFlowClasses() {
  Object.values(flowNodes).forEach(n => n.classList.remove('hop-active', 'hop-response', 'hop-error'));
  Object.values(flowArrows).forEach(a => a.classList.remove('hop-active', 'hop-response', 'hop-error'));
}

function log(text, cls) {
  const line = document.createElement('div');
  line.className = `log-line ${cls || ''}`;
  const time = new Date().toLocaleTimeString();
  line.textContent = `[${time}] ${text}`;
  consoleLog.appendChild(line);
  while (consoleLog.children.length > 40) {
    consoleLog.firstChild.remove();
  }
}

async function animateForward(skipGatewayHop) {
  clearFlowClasses();
  flowNodes.browser.classList.add('hop-active');
  await sleep(HOP_DELAY_MS);

  flowNodes.browser.classList.remove('hop-active');
  flowArrows['browser-frontend'].classList.add('hop-active');
  flowNodes.frontend.classList.add('hop-active');
  await sleep(HOP_DELAY_MS);

  if (skipGatewayHop) {
    flowArrows['frontend-gateway'].classList.add('hop-active');
    flowNodes.gateway.classList.add('hop-active');
    return;
  }

  flowArrows['frontend-gateway'].classList.add('hop-active');
  flowNodes.gateway.classList.add('hop-active');
  await sleep(HOP_DELAY_MS);

  flowArrows['gateway-target'].classList.add('hop-active');
  flowNodes.target.classList.add('hop-active');
}

async function animateReturn(ok, skipGatewayHop) {
  const cls = ok ? 'hop-response' : 'hop-error';
  clearFlowClasses();
  flowNodes.target.classList.add(cls);
  flowArrows['gateway-target'].classList.add(cls);
  await sleep(HOP_DELAY_MS);

  if (!skipGatewayHop) {
    flowNodes.gateway.classList.add(cls);
    flowArrows['frontend-gateway'].classList.add(cls);
    await sleep(HOP_DELAY_MS);
  }

  flowNodes.frontend.classList.add(cls);
  flowArrows['browser-frontend'].classList.add(cls);
  await sleep(HOP_DELAY_MS);

  flowNodes.browser.classList.add(cls);
  await sleep(HOP_DELAY_MS);
  clearFlowClasses();
}

let requestInFlight = false;

function logResponse({ method, path, target, res, data, statusText, elapsed }) {
  const line = `← ${target} responded ${statusText} (${elapsed}ms)`;
  if (res.ok) {
    log(line, 'log-ok');
    if (Array.isArray(data)) {
      log(`  payload: ${data.length} record(s)`, 'log-dim');
    } else if (data && typeof data === 'object') {
      log(`  payload: ${JSON.stringify(data)}`, 'log-dim');
    }
    if (method !== 'GET') toast(`${method} ${path} → ${res.status}`, 'ok');
    return;
  }
  log(line, 'log-err');
  if (data?.error) log(`  error: ${data.error}`, 'log-err');
  if (res.status === 401) log('  hint: write requests need a session — sign in first (the gateway checks the cookie)', 'log-dim');
  if (method !== 'GET') toast(data?.error || `${method} ${path} failed (${res.status})`, 'err');
}

async function sendApiRequest({ method, path, target, targetPort, skipGatewayHop, body }) {
  if (requestInFlight) return;
  requestInFlight = true;
  document.querySelectorAll('.api-btn').forEach(b => (b.disabled = true));

  flowTargetLabel.textContent = target;
  flowTargetSub.textContent = targetPort || '';

  log(`→ dispatching ${method} ${path}`, 'log-req');
  const started = performance.now();

  const forward = animateForward(skipGatewayHop);

  let ok = false;
  let statusText = '';
  try {
    const res = await fetch(path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
    const elapsed = Math.round(performance.now() - started);
    await forward;
    ok = res.ok;
    statusText = `${res.status} ${res.statusText}`;
    const data = await res.json().catch(() => null);
    logResponse({ method, path, target, res, data, statusText, elapsed });
    await animateReturn(ok, skipGatewayHop);
  } catch (err) {
    console.warn('API request failed:', err.message);
    await forward;
    log(`✕ request failed — ${target} unreachable`, 'log-err');
    if (method !== 'GET') toast(`${target} unreachable`, 'err');
    await animateReturn(false, skipGatewayHop);
  }

  requestInFlight = false;
  document.querySelectorAll('.api-btn').forEach(b => (b.disabled = false));

  void refreshData();
}

function refreshData() {
  return Promise.all([loadUsers(), loadProducts(), loadOrders(), loadPayments(), loadInventory(), loadStats()]);
}

document.querySelectorAll('.api-btn[data-path]').forEach(btn => {
  btn.addEventListener('click', () => {
    void sendApiRequest({
      method: btn.dataset.method,
      path: btn.dataset.path,
      target: btn.dataset.target,
      targetPort: btn.dataset.targetPort,
      skipGatewayHop: btn.dataset.skipGatewayHop === 'true',
    });
  });
});

document.getElementById('add-user-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = document.getElementById('new-user-name');
  const name = input.value.trim();
  if (!name) return;
  void sendApiRequest({
    method: 'POST',
    path: '/api/users',
    target: 'user-service',
    targetPort: ':3001',
    body: { name },
  });
  input.value = '';
});

document.getElementById('add-order-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = document.getElementById('new-order-product');
  const product = input.value.trim();
  if (!product) return;
  void sendApiRequest({
    method: 'POST',
    path: '/api/orders',
    target: 'order-service',
    targetPort: ':3003',
    body: { product, quantity: 1 },
  });
  input.value = '';
});

async function loadDeployInfo() {
  try {
    const res = await fetch('/version', { cache: 'no-store' });
    const data = await res.json();
    setText(document.getElementById('deploy-build'), `#${data.version}`);
    setText(document.getElementById('deploy-domain'), data.domain || 'localhost');
    setText(document.getElementById('deploy-services'), data.serviceCount);
  } catch (err) {
    console.warn('load deploy info failed:', err.message);
    setText(document.getElementById('deploy-build'), 'unreachable');
  }
}

buildHealthGrid();
pollHealth();
void refreshData();
void loadDeployInfo();
setInterval(pollHealth, 8000);
setInterval(loadStats, 8000);
setInterval(() => { void loadUsers(); void loadOrders(); void loadPayments(); }, 15000);
setInterval(loadDeployInfo, 30000);
