// Shop page: catalog (product-service) + live stock (inventory-service) + cart (cart-service)
// + checkout (order-service). Cart and checkout need a session; browsing does not.
(function () {
  const { api, escapeHtml, money, toast, me, loginUrl } = window.App;
  const LOW_STOCK = 10;

  const state = { products: [], stock: new Map(), category: 'All', query: '', sort: 'featured', account: null, cart: null };
  const grid = document.getElementById('product-grid');
  const cartBody = document.getElementById('cart-body');
  const badge = document.getElementById('cart-badge');
  const clearBtn = document.getElementById('cart-clear');

  // ---------- catalog ----------
  async function loadCatalog() {
    try {
      const [products, inventory] = await Promise.all([api('/api/products'), api('/api/inventory')]);
      state.products = products;
      state.stock = new Map(inventory.map(i => [i.product, i.stock]));
      renderCategories();
      renderProducts();
    } catch (err) {
      grid.innerHTML = `<div class="empty-state">Could not load the catalog: ${escapeHtml(err.message)}</div>`;
    }
  }

  async function refreshStock() {
    try {
      const inventory = await api('/api/inventory');
      state.stock = new Map(inventory.map(i => [i.product, i.stock]));
      renderProducts();
    } catch { /* keep last known stock */ }
  }

  function renderCategories() {
    const counts = new Map();
    state.products.forEach(p => counts.set(p.category, (counts.get(p.category) || 0) + 1));
    const cats = [['All', state.products.length], ...[...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))];
    const chips = cats.map(([c, n]) =>
      `<button type="button" class="chip ${c === state.category ? 'is-active' : ''}" data-cat="${escapeHtml(c)}">${escapeHtml(c)} <span>${n}</span></button>`
    ).join('');
    document.getElementById('categories').innerHTML = `<legend class="sr-only">Category</legend>${chips}`;
  }

  function visibleProducts() {
    const q = state.query.toLowerCase();
    const list = state.products.filter(p =>
      (state.category === 'All' || p.category === state.category)
      && (!q || p.name.toLowerCase().includes(q) || (p.description || '').toLowerCase().includes(q)));
    const sorters = {
      'price-asc': (a, b) => a.price - b.price,
      'price-desc': (a, b) => b.price - a.price,
      name: (a, b) => a.name.localeCompare(b.name),
      featured: (a, b) => a.id - b.id,
    };
    return list.sort(sorters[state.sort]);
  }

  function stockBadge(stock) {
    if (stock === undefined) return '<span class="stock stock-unknown">stock unknown</span>';
    if (stock <= 0) return '<span class="stock stock-out">Out of stock</span>';
    if (stock <= LOW_STOCK) return `<span class="stock stock-low">Only ${stock} left</span>`;
    return `<span class="stock stock-ok">In stock &middot; ${stock}</span>`;
  }

  function renderProducts() {
    const list = visibleProducts();
    if (!list.length) {
      grid.innerHTML = '<div class="empty-state">No products match your search.</div>';
      return;
    }
    grid.innerHTML = list.map(p => {
      const stock = state.stock.get(p.name);
      const out = stock !== undefined && stock <= 0;
      const max = Math.max(1, Math.min(20, stock || 20));
      return `
        <article class="product-card ${out ? 'is-out' : ''}">
          <div class="product-icon" aria-hidden="true">${escapeHtml(p.icon || '📦')}</div>
          <span class="product-cat">${escapeHtml(p.category)}</span>
          <h3>${escapeHtml(p.name)}</h3>
          <p class="product-desc">${escapeHtml(p.description)}</p>
          <div class="product-meta">
            <span class="product-price">${money(p.price)}</span>
            ${stockBadge(stock)}
          </div>
          <div class="product-actions">
            <label class="qty"><span class="sr-only">Quantity</span>
              <input type="number" min="1" max="${max}" value="1" data-qty="${p.id}" ${out ? 'disabled' : ''}>
            </label>
            <button class="btn-primary add-btn" type="button" data-add="${p.id}" ${out ? 'disabled' : ''}>
              ${out ? 'Sold out' : 'Add to cart'}
            </button>
          </div>
        </article>`;
    }).join('');
  }

  // ---------- cart ----------
  async function loadCart() {
    if (!state.account) return renderCart();
    try {
      state.cart = await api('/api/cart');
    } catch (err) {
      if (err.status === 401) state.account = null;
      state.cart = null;
    }
    renderCart();
  }

  function renderCart() {
    if (!state.account) {
      badge.textContent = '0';
      clearBtn.hidden = true;
      cartBody.innerHTML = `
        <div class="empty-state">
          <p>Sign in to add products to your cart and check out.</p>
          <a class="btn-primary" href="${escapeHtml(loginUrl())}">Sign in</a>
          <p class="muted">or <a href="/register?next=/shop">create an account</a></p>
        </div>`;
      return;
    }
    const cart = state.cart || { items: [], count: 0, subtotal: 0 };
    badge.textContent = String(cart.count);
    clearBtn.hidden = !cart.items.length;
    if (!cart.items.length) {
      cartBody.innerHTML = '<div class="empty-state"><p>Your cart is empty.</p><p class="muted">Add something from the catalog.</p></div>';
      return;
    }
    cartBody.innerHTML = `
      <ul class="cart-list">
        ${cart.items.map(i => `
          <li class="cart-line">
            <span class="cart-icon" aria-hidden="true">${escapeHtml(i.icon || '📦')}</span>
            <div class="cart-info">
              <strong>${escapeHtml(i.name)}</strong>
              <span class="muted">${money(i.price)} each</span>
            </div>
            <div class="stepper" role="group" aria-label="Quantity of ${escapeHtml(i.name)}">
              <button type="button" data-step="${i.productId}" data-to="${i.quantity - 1}" aria-label="Decrease">&minus;</button>
              <span>${i.quantity}</span>
              <button type="button" data-step="${i.productId}" data-to="${i.quantity + 1}" aria-label="Increase" ${i.quantity >= 20 ? 'disabled' : ''}>+</button>
            </div>
            <span class="cart-line-total">${money(i.lineTotal)}</span>
            <button class="remove-btn" type="button" data-remove="${i.productId}" aria-label="Remove ${escapeHtml(i.name)}">&times;</button>
          </li>`).join('')}
      </ul>
      <div class="cart-summary">
        <div><span>Items</span><span>${cart.count}</span></div>
        <div><span>Shipping</span><span>Free</span></div>
        <div class="cart-total"><span>Total</span><span>${money(cart.subtotal)}</span></div>
      </div>
      <button class="btn-primary checkout-btn" id="checkout-btn" type="button">Checkout &middot; ${money(cart.subtotal)}</button>
      <p class="muted cart-note">Stock is reserved when you check out.</p>`;
  }

  async function cartAction(fn, successMsg) {
    try {
      state.cart = await fn();
      renderCart();
      if (successMsg) toast(successMsg, 'ok');
    } catch (err) {
      if (err.status === 401) {
        toast('Please sign in first.', 'info');
        location.href = loginUrl();
        return;
      }
      toast(err.message, 'err');
    }
  }

  // ---------- card payment (test mode) ----------
  // Card data lives only in the form inputs: it is never stored or logged, and the
  // number and CVC are cleared whenever the modal closes.
  const payModal = document.getElementById('pay-modal');
  const payForm = document.getElementById('pay-form');
  const payInputs = {
    name: document.getElementById('pay-name'),
    number: document.getElementById('pay-number'),
    exp: document.getElementById('pay-exp'),
    cvc: document.getElementById('pay-cvc'),
  };
  const payMsg = document.getElementById('pay-msg');
  const paySubmit = document.getElementById('pay-submit');
  let paySending = false;

  function digitsOf(value) {
    return String(value).replace(/\D/g, '');
  }

  function detectBrand(digits) {
    if (/^3[47]/.test(digits)) return 'Amex';
    if (digits.startsWith('4')) return 'Visa';
    if (/^(6011|65)/.test(digits)) return 'Discover';
    const p2 = Number.parseInt(digits.slice(0, 2), 10);
    const p4 = digits.length >= 4 ? Number.parseInt(digits.slice(0, 4), 10) : Number.NaN;
    if ((p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720)) return 'Mastercard';
    return '';
  }

  function formatCardNumber(digits, brand) {
    if (brand === 'Amex') {
      return [digits.slice(0, 4), digits.slice(4, 10), digits.slice(10, 15)].filter(Boolean).join(' ');
    }
    return (digits.slice(0, 16).match(/.{1,4}/g) || []).join(' ');
  }

  function cvcLength() {
    return detectBrand(digitsOf(payInputs.number.value)) === 'Amex' ? 4 : 3;
  }

  function luhnValid(digits) {
    let sum = 0;
    for (let i = 0; i < digits.length; i += 1) {
      let d = Number.parseInt(digits[digits.length - 1 - i], 10);
      if (i % 2 === 1) {
        d *= 2;
        if (d > 9) d -= 9;
      }
      sum += d;
    }
    return sum % 10 === 0;
  }

  function parseExpiry(value) {
    const [mm, yy] = value.split('/');
    const month = Number.parseInt(mm, 10);
    const year = 2000 + Number.parseInt(yy, 10);
    if (Number.isNaN(month) || Number.isNaN(year) || !/^\d{2}$/.test(yy || '')) return null;
    return { month, year };
  }

  function expiryProblem(value) {
    const exp = parseExpiry(value);
    if (!exp || exp.month < 1 || exp.month > 12) return 'Enter the expiry as MM/YY.';
    const now = new Date();
    const expired = exp.year < now.getFullYear() || (exp.year === now.getFullYear() && exp.month < now.getMonth() + 1);
    return expired ? 'This card has expired.' : '';
  }

  // Returns { field, message } for the first problem, or null when the form looks valid.
  function validateCard() {
    const digits = digitsOf(payInputs.number.value);
    if (payInputs.name.value.trim().length < 2) return { field: 'name', message: 'Enter the cardholder name.' };
    if (digits.length < 12 || !luhnValid(digits)) return { field: 'number', message: 'Card number is invalid.' };
    const expMsg = expiryProblem(payInputs.exp.value);
    if (expMsg) return { field: 'exp', message: expMsg };
    if (digitsOf(payInputs.cvc.value).length !== cvcLength()) {
      return { field: 'cvc', message: `CVC must be ${cvcLength()} digits.` };
    }
    return null;
  }

  function clearPayErrors() {
    Object.values(payInputs).forEach(input => input.classList.remove('is-invalid'));
    payMsg.textContent = '';
    payMsg.classList.remove('auth-msg-err');
  }

  function showPayError(message, field) {
    clearPayErrors();
    payMsg.textContent = message;
    payMsg.classList.add('auth-msg-err');
    if (field && payInputs[field]) {
      payInputs[field].classList.add('is-invalid');
      payInputs[field].focus();
    }
  }

  function setPaySending(sending) {
    paySending = sending;
    paySubmit.disabled = sending;
    if (sending) {
      paySubmit.textContent = 'Processing…';
      return;
    }
    paySubmit.textContent = `Pay ${money(state.cart?.subtotal ?? 0)}`;
  }

  function openPayModal() {
    if (!state.cart?.items.length) return;
    clearPayErrors();
    document.getElementById('pay-total').textContent = money(state.cart.subtotal);
    setPaySending(false);
    updateBrand();
    payModal.showModal();
    payInputs.name.focus();
  }

  function closePayModal() {
    if (payModal.open) payModal.close();
  }

  // Runs for every way the dialog closes (Cancel, Escape, backdrop, successful payment).
  function resetPayForm() {
    payInputs.number.value = '';
    payInputs.cvc.value = '';
    clearPayErrors();
    updateBrand();
  }

  function updateBrand() {
    const brand = detectBrand(digitsOf(payInputs.number.value));
    document.getElementById('pay-brand').textContent = brand;
    payInputs.cvc.maxLength = cvcLength();
    payInputs.cvc.placeholder = cvcLength() === 4 ? '1234' : '123';
  }

  function onNumberInput() {
    const digits = digitsOf(payInputs.number.value);
    const brand = detectBrand(digits);
    const limited = brand === 'Amex' ? digits.slice(0, 15) : digits.slice(0, 16);
    payInputs.number.value = formatCardNumber(limited, brand);
    payInputs.number.classList.remove('is-invalid');
    updateBrand();
  }

  function onExpiryInput(e) {
    let digits = digitsOf(payInputs.exp.value).slice(0, 4);
    if (digits.length === 1 && Number.parseInt(digits, 10) > 1) digits = `0${digits}`;
    const deleting = e.inputType?.startsWith('delete');
    const withSlash = digits.length > 2 || (digits.length === 2 && !deleting)
      ? `${digits.slice(0, 2)}/${digits.slice(2)}`
      : digits;
    payInputs.exp.value = withSlash;
    payInputs.exp.classList.remove('is-invalid');
  }

  function receiptPaymentText(payment) {
    const holder = payment.cardholder ? ` · ${payment.cardholder}` : '';
    return `Paid with ${window.App.cardLabel(payment.brand, payment.last4)}${holder}`;
  }

  function describePayError(err) {
    if (err.status === 402) {
      const reason = err.message.charAt(0).toUpperCase() + err.message.slice(1);
      return `${reason}. Try 4242 4242 4242 4242.`;
    }
    return err.message;
  }

  function handlePayError(err) {
    if (err.status === 401) {
      toast('Please sign in first.', 'info');
      location.href = loginUrl();
    } else if (err.status === 409) {
      closePayModal();
      toast(err.message, 'err');
      void refreshStock();
    } else {
      showPayError(describePayError(err));
    }
  }

  function buildCardBody() {
    const exp = parseExpiry(payInputs.exp.value);
    return {
      card: {
        number: digitsOf(payInputs.number.value),
        expMonth: exp.month,
        expYear: exp.year,
        cvc: digitsOf(payInputs.cvc.value),
        name: payInputs.name.value.trim(),
      },
    };
  }

  async function submitPayment(e) {
    e.preventDefault();
    if (paySending) return;
    const problem = validateCard();
    if (problem) {
      showPayError(problem.message, problem.field);
      return;
    }
    clearPayErrors();
    setPaySending(true);
    try {
      const result = await api('/api/orders/checkout', { method: 'POST', body: buildCardBody() });
      closePayModal();
      state.cart = { items: [], count: 0, subtotal: 0 };
      renderCart();
      void refreshStock();
      showReceipt(result);
    } catch (err) {
      handlePayError(err);
    }
    setPaySending(false);
  }

  function receiptRow(o) {
    return `<tr><td>${escapeHtml(o.product)}</td><td>${o.quantity}</td><td>${money(o.unitPrice * o.quantity)}</td></tr>`;
  }

  function showReceiptPayment(payment) {
    const box = document.getElementById('receipt-payment');
    box.hidden = !payment;
    if (!payment) return;
    document.getElementById('receipt-method').textContent = receiptPaymentText(payment);
    const pill = document.getElementById('receipt-pay-status');
    pill.textContent = payment.status;
    pill.className = `status-pill status-${payment.status}`;
  }

  function showReceipt(result) {
    document.getElementById('receipt-ref').textContent =
      `Order reference ${result.checkoutRef.slice(0, 8).toUpperCase()} · ${result.orders.length} item line(s)`;
    const rows = result.orders.map(receiptRow).join('');
    document.getElementById('receipt-body').innerHTML =
      `${rows}<tr class="total-row"><td colspan="2">Total</td><td>${money(result.total)}</td></tr>`;
    showReceiptPayment(result.payment);
    document.getElementById('receipt').showModal();
    document.getElementById('receipt-close').focus();
  }

  // ---------- events ----------
  document.getElementById('categories').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cat]');
    if (!btn) return;
    state.category = btn.dataset.cat;
    renderCategories();
    renderProducts();
  });
  let searchTimer;
  document.getElementById('search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { state.query = e.target.value.trim(); renderProducts(); }, 150);
  });
  document.getElementById('sort').addEventListener('change', (e) => { state.sort = e.target.value; renderProducts(); });

  grid.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-add]');
    if (!btn) return;
    if (!state.account) {
      location.href = loginUrl();
      return;
    }
    const id = Number(btn.dataset.add);
    const qtyInput = grid.querySelector(`[data-qty="${id}"]`);
    const quantity = Math.max(1, Math.min(20, Number.parseInt(qtyInput.value, 10) || 1));
    const product = state.products.find(p => p.id === id);
    void cartAction(() => api('/api/cart', { method: 'POST', body: { productId: id, quantity } }),
      `Added ${quantity} × ${product?.name ?? 'item'} to your cart`);
  });

  cartBody.addEventListener('click', (e) => {
    const step = e.target.closest('[data-step]');
    const remove = e.target.closest('[data-remove]');
    if (step) {
      const id = Number(step.dataset.step);
      const to = Number(step.dataset.to);
      void cartAction(() => api(`/api/cart/${id}`, { method: 'PATCH', body: { quantity: to } }));
    } else if (remove) {
      void cartAction(() => api(`/api/cart/${Number(remove.dataset.remove)}`, { method: 'DELETE' }), 'Removed from cart');
    } else if (e.target.id === 'checkout-btn') {
      openPayModal();
    }
  });
  clearBtn.addEventListener('click', () => void cartAction(() => api('/api/cart', { method: 'DELETE' }), 'Cart cleared'));

  document.getElementById('cart-toggle').addEventListener('click', () => {
    document.getElementById('cart-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  const receipt = document.getElementById('receipt');
  document.getElementById('receipt-close').addEventListener('click', () => receipt.close());
  receipt.addEventListener('click', (e) => { if (e.target === receipt) receipt.close(); });
  // Escape closes the open <dialog> natively.

  payForm.addEventListener('submit', (e) => void submitPayment(e));
  payInputs.number.addEventListener('input', onNumberInput);
  payInputs.exp.addEventListener('input', onExpiryInput);
  payInputs.cvc.addEventListener('input', () => {
    payInputs.cvc.value = digitsOf(payInputs.cvc.value).slice(0, cvcLength());
    payInputs.cvc.classList.remove('is-invalid');
  });
  payInputs.name.addEventListener('input', () => payInputs.name.classList.remove('is-invalid'));
  payModal.addEventListener('close', resetPayForm);
  document.getElementById('pay-cancel').addEventListener('click', closePayModal);
  payModal.addEventListener('click', (e) => { if (e.target === payModal) closePayModal(); });
  payModal.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-test-card]');
    if (!btn) return;
    payInputs.number.value = btn.dataset.testCard;
    onNumberInput();
    payInputs.exp.focus();
  });

  // ---------- start ----------
  void loadCatalog();
  void me().then(account => {
    state.account = account;
    return loadCart();
  });
  setInterval(() => void refreshStock(), 20000);
}());
