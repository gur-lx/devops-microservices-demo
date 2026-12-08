// My account: profile from auth-service, orders from order-service, cart size from cart-service.
(function () {
  const { api, escapeHtml, money, me, logout, initials, loginUrl, relativeTime } = window.App;
  const set = (id, text) => { document.getElementById(id).textContent = text; };
  const fullDate = iso => (iso ? new Date(iso).toLocaleString(undefined, {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  }) : '—');

  function groupOrders(orders) {
    // Lines from one checkout share a checkoutRef; older single orders form their own group.
    const groups = new Map();
    orders.forEach(o => {
      const key = o.checkoutRef || `single-${o.id}`;
      if (!groups.has(key)) groups.set(key, { ref: o.checkoutRef, createdAt: o.createdAt, status: o.status, lines: [] });
      groups.get(key).lines.push(o);
    });
    return [...groups.values()];
  }

  function renderOrders(orders) {
    const box = document.getElementById('orders');
    if (!orders.length) {
      box.innerHTML = '<div class="empty-state"><p>No orders yet.</p><a class="btn-primary" href="/shop">Start shopping</a></div>';
      return;
    }
    box.innerHTML = groupOrders(orders).map(g => {
      const total = g.lines.reduce((s, l) => s + (l.unitPrice || 0) * l.quantity, 0);
      const ref = g.ref ? g.ref.slice(0, 8).toUpperCase() : `#${g.lines[0].id}`;
      return `
        <article class="order-card">
          <header>
            <div>
              <strong>Order ${escapeHtml(ref)}</strong>
              <span class="muted" title="${escapeHtml(fullDate(g.createdAt))}">${escapeHtml(relativeTime(g.createdAt))}</span>
            </div>
            <span class="status-pill status-${escapeHtml(g.status)}">${escapeHtml(g.status)}</span>
          </header>
          <table class="data-table">
            <tbody>
              ${g.lines.map(l => `<tr><td>${escapeHtml(l.product)}</td><td>&times; ${l.quantity}</td>
                <td class="num">${l.unitPrice != null ? money(l.unitPrice * l.quantity) : '—'}</td></tr>`).join('')}
              <tr class="total-row"><td colspan="2">Total</td><td class="num">${money(total)}</td></tr>
            </tbody>
          </table>
        </article>`;
    }).join('');
  }

  async function init() {
    const account = await me();
    if (!account) {
      location.replace(loginUrl());
      return;
    }
    document.getElementById('account-main').hidden = false;
    set('p-avatar', initials(account));
    set('p-name', account.fullName || account.username);
    set('p-username', `@${account.username}`);
    set('p-email', account.email);
    set('p-role', account.role || 'customer');
    set('p-since', fullDate(account.createdAt));
    set('p-last', fullDate(account.lastLoginAt));
    document.getElementById('p-signout').addEventListener('click', logout);

    const [orders, cart] = await Promise.all([
      api('/api/orders/mine').catch(() => []),
      api('/api/cart').catch(() => ({ count: 0 })),
    ]);
    renderOrders(orders);
    set('s-orders', String(groupOrders(orders).length));
    set('s-items', String(orders.reduce((s, o) => s + o.quantity, 0)));
    set('s-spent', money(orders.reduce((s, o) => s + (o.unitPrice || 0) * o.quantity, 0)));
    set('s-cart', String(cart.count || 0));
  }

  void init();
}());
