// Shared by every page: session state, top navigation, API helper and toasts.
// The session lives in an HttpOnly cookie set by auth-service, so this script never sees the token;
// it only asks /api/auth/me who is signed in.
(function () {
  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  function money(n) {
    return `$${Number(n || 0).toFixed(2)}`;
  }

  // Display name for a card brand code from payment-service ('visa' -> 'Visa').
  const CARD_BRANDS = { visa: 'Visa', mastercard: 'Mastercard', amex: 'Amex', discover: 'Discover' };
  function cardLabel(brand, last4) {
    const name = CARD_BRANDS[String(brand || '').toLowerCase()] || 'Card';
    return `${name} •••• ${last4 || '????'}`;
  }

  function toast(message, kind) {
    let stack = document.getElementById('toast-stack');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'toast-stack';
      stack.className = 'toast-stack';
      stack.setAttribute('aria-live', 'polite');
      document.body.appendChild(stack);
    }
    const el = document.createElement('div');
    el.className = `toast toast-${kind || 'info'}`;
    el.textContent = message;
    stack.appendChild(el);
    setTimeout(() => el.classList.add('toast-out'), 3200);
    setTimeout(() => el.remove(), 3600);
  }

  // fetch wrapper: JSON in/out, throws Error(message) with .status on failure.
  async function api(path, { method = 'GET', body } = {}) {
    const res = await fetch(path, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
      cache: 'no-store',
    });
    const data = res.status === 204 ? null : await res.json().catch(() => null);
    if (!res.ok) {
      const err = new Error(data?.error || `request failed (HTTP ${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  // Only allow redirects to paths on this site (prevents open redirects via ?next=).
  function safeNext(fallback) {
    const next = new URLSearchParams(location.search).get('next');
    return next && next.startsWith('/') && !next.startsWith('//') ? next : (fallback || '/');
  }

  function loginUrl() {
    return `/login?next=${encodeURIComponent(location.pathname + location.search)}`;
  }

  let mePromise = null;
  function me(refresh) {
    if (!mePromise || refresh) {
      mePromise = fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store' })
        .then(r => (r.ok ? r.json() : null))
        .catch(() => null);
    }
    return mePromise;
  }

  async function logout() {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* cookie may already be gone */ }
    mePromise = Promise.resolve(null);
    location.href = '/login?signedout=1';
  }

  function initials(account) {
    const source = (account.fullName || account.username || '?').trim();
    const parts = source.split(/\s+/);
    return ((parts[0] || '')[0] + ((parts[1] || '')[0] || '')).toUpperCase();
  }

  const NAV = [
    { href: '/', label: 'Dashboard' },
    { href: '/docs', label: 'Docs' },
    { href: '/shop', label: 'Shop' },
    { href: '/account', label: 'My account' },
  ];

  // The Admin link is only shown to signed-in admins (the API enforces the role either way).
  async function renderNav() {
    const nav = document.getElementById('site-nav');
    if (!nav) return;
    const here = location.pathname.replace(/\/$/, '') || '/';
    const account = await me();
    const links = account?.role === 'admin' ? [...NAV, { href: '/admin', label: 'Admin' }] : NAV;
    nav.innerHTML = links.map(n =>
      `<a href="${n.href}" class="${here === n.href ? 'is-active' : ''}">${n.label}</a>`).join('');
  }

  async function renderAuthArea() {
    const box = document.getElementById('auth-area');
    if (!box) return null;
    const account = await me();
    if (!account) {
      box.innerHTML = `
        <a class="pipeline-chip pipeline-chip-link" href="${escapeHtml(loginUrl())}">Sign in</a>
        <a class="pipeline-chip pipeline-chip-link chip-primary" href="/register">Create account</a>`;
      return null;
    }
    box.innerHTML = `
      <a class="pipeline-chip auth-user" href="/account" title="My account">
        <span class="avatar">${escapeHtml(initials(account))}</span>
        <span>${escapeHtml(account.fullName || account.username)}</span>
      </a>
      <button class="pipeline-chip link-chip" id="signout-btn" type="button">Sign out</button>`;
    document.getElementById('signout-btn').addEventListener('click', logout);
    return account;
  }

  function relativeTime(iso) {
    if (!iso) return '—';
    const diff = (Date.now() - new Date(iso).getTime()) / 1000;
    if (diff < 60) return 'just now';
    if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)} h ago`;
    return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  }

  // Brand block and footer shared by the store pages (the HTML only carries the text).
  function renderChrome() {
    const brand = document.querySelector('[data-brand]');
    if (brand) {
      brand.innerHTML = `<span class="brand-mark">&lt;/&gt;</span>
        <div><h1>${escapeHtml(brand.dataset.brand)}</h1><p class="tagline">${escapeHtml(brand.dataset.tagline || '')}</p></div>`;
    }
    const footer = document.getElementById('site-footer');
    if (footer) {
      footer.innerHTML = '<p class="footer-author">Built by Gurpiyar Singh &middot; URN 2302529 &middot; DevOps Intern at AppSmartz, Mohali</p>';
    }
  }

  window.App = { escapeHtml, money, toast, cardLabel, api, safeNext, loginUrl, me, logout, initials, renderNav, renderAuthArea, relativeTime };
  document.addEventListener('DOMContentLoaded', () => { renderChrome(); void renderNav(); void renderAuthArea(); });
}());
