// Admin page: account statistics and account management through /api/auth/admin/*.
// The API enforces the admin role; this page only hides the controls from everyone else.
(function () {
  const { api, escapeHtml, me, loginUrl, relativeTime, toast } = window.App;
  const PAGE_SIZE = 25;
  const state = { q: '', offset: 0, total: 0, self: null, pending: null };
  const $ = id => document.getElementById(id);
  const fullDate = iso => (iso ? new Date(iso).toLocaleString(undefined, {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  }) : '—');

  function renderStats(stats) {
    $('st-accounts').textContent = String(stats.accounts ?? 0);
    $('st-admins').textContent = String(stats.admins ?? 0);
    $('st-customers').textContent = String(stats.customers ?? 0);
    $('st-new').textContent = String(stats.newLast24h ?? 0);
    $('st-logins').textContent = String(stats.loginsLast24h ?? 0);
  }

  function roleSelect(account, isSelf) {
    const options = ['customer', 'admin'].map(role =>
      `<option value="${role}"${account.role === role ? ' selected' : ''}>${role}</option>`).join('');
    const disabled = isSelf ? ' disabled' : '';
    return `<select class="role-select" data-action="role" data-id="${account.id}"
      aria-label="Role for ${escapeHtml(account.username)}"${disabled}>${options}</select>`;
  }

  function rowHtml(account) {
    const isSelf = account.id === state.self?.id;
    const tag = isSelf ? '<span class="you-tag">(you)</span>' : '';
    const disabled = isSelf ? ' disabled' : '';
    return `<tr>
      <td>${escapeHtml(account.username)}${tag}</td>
      <td>${escapeHtml(account.fullName || '—')}</td>
      <td>${escapeHtml(account.email)}</td>
      <td>${roleSelect(account, isSelf)}</td>
      <td title="${escapeHtml(fullDate(account.createdAt))}">${escapeHtml(relativeTime(account.createdAt))}</td>
      <td title="${escapeHtml(fullDate(account.lastLoginAt))}">${escapeHtml(relativeTime(account.lastLoginAt))}</td>
      <td><button class="admin-danger" type="button" data-action="delete" data-id="${account.id}"
        data-username="${escapeHtml(account.username)}"${disabled}>Delete</button></td>
    </tr>`;
  }

  function renderAccounts(data) {
    state.total = data.total;
    const body = $('accounts-body');
    body.innerHTML = data.accounts.length
      ? data.accounts.map(rowHtml).join('')
      : '<tr><td colspan="7" class="empty-row">No accounts found.</td></tr>';
    const from = data.accounts.length ? state.offset + 1 : 0;
    const to = state.offset + data.accounts.length;
    $('result-count').textContent = `${data.total} account(s)`;
    $('page-info').textContent = `${from}–${to} of ${data.total}`;
    $('prev-btn').disabled = state.offset === 0;
    $('next-btn').disabled = to >= data.total;
  }

  async function loadStats() {
    renderStats(await api('/api/auth/admin/stats'));
  }

  async function loadAccounts() {
    const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(state.offset) });
    if (state.q) params.set('q', state.q);
    renderAccounts(await api(`/api/auth/admin/accounts?${params}`));
  }

  async function refresh() {
    try {
      await Promise.all([loadStats(), loadAccounts()]);
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  async function changeRole(select) {
    try {
      const account = await api(`/api/auth/admin/accounts/${select.dataset.id}`, {
        method: 'PATCH', body: { role: select.value },
      });
      toast(`${account.username} is now ${account.role}`, 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
    await refresh();
  }

  function askDelete(button) {
    state.pending = { id: button.dataset.id, username: button.dataset.username };
    $('delete-text').textContent = `This removes the sign-in for "${state.pending.username}". Their profile and orders are kept.`;
    $('delete-dialog').showModal();
  }

  async function confirmDelete() {
    const target = state.pending;
    state.pending = null;
    if (!target) return;
    try {
      await api(`/api/auth/admin/accounts/${target.id}`, { method: 'DELETE' });
      toast(`Deleted ${target.username}`, 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
    if (state.offset > 0 && state.offset >= state.total - 1) state.offset = Math.max(0, state.offset - PAGE_SIZE);
    await refresh();
  }

  function onTableChange(event) {
    const select = event.target.closest('select[data-action="role"]');
    if (select) void changeRole(select);
  }

  function onTableClick(event) {
    const button = event.target.closest('button[data-action="delete"]');
    if (button) askDelete(button);
  }

  function onSearch(event) {
    event.preventDefault();
    state.q = $('search-input').value.trim();
    state.offset = 0;
    void refresh();
  }

  function page(step) {
    state.offset = Math.max(0, state.offset + step * PAGE_SIZE);
    void refresh();
  }

  function bind() {
    $('accounts-body').addEventListener('change', onTableChange);
    $('accounts-body').addEventListener('click', onTableClick);
    $('search-form').addEventListener('submit', onSearch);
    $('prev-btn').addEventListener('click', () => page(-1));
    $('next-btn').addEventListener('click', () => page(1));
    $('delete-dialog').addEventListener('close', () => {
      if ($('delete-dialog').returnValue === 'confirm') void confirmDelete();
      else state.pending = null;
    });
  }

  async function init() {
    const account = await me();
    if (!account) {
      location.replace(loginUrl());
      return;
    }
    if (account.role !== 'admin') {
      $('admin-denied').hidden = false;
      return;
    }
    state.self = account;
    $('admin-content').hidden = false;
    bind();
    await refresh();
  }
  void init();
}());
