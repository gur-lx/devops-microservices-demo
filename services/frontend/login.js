// Sign-in (/login) and registration (/register) pages.
// auth-service sets the HttpOnly session cookie; this script only sends the form and redirects.
(function () {
  const { api, safeNext, me } = window.App;
  const loginForm = document.getElementById('login-form');
  const registerForm = document.getElementById('register-form');
  const form = loginForm || registerForm;
  // After signing in, the documentation is the main destination.
  const next = safeNext('/docs');

  // Keep ?next= when switching between the two pages.
  const switchLink = document.getElementById('switch-link');
  if (switchLink && new URLSearchParams(location.search).get('next')) {
    switchLink.href += `?next=${encodeURIComponent(next)}`;
  }

  // Already signed in: go straight on.
  me().then(account => { if (account) location.replace(next); });

  const params = new URLSearchParams(location.search);
  const banner = document.getElementById('auth-banner');
  if (banner && params.get('signedout')) {
    banner.textContent = 'You have been signed out.';
    banner.hidden = false;
  } else if (banner && params.get('next')) {
    banner.textContent = /^\/(docs|api-docs)/.test(next)
      ? 'The documentation is available to signed-in users. Please sign in or create an account.'
      : 'Please sign in to continue.';
    banner.hidden = false;
  }

  document.querySelectorAll('.pw-toggle').forEach(btn => {
    btn.addEventListener('click', () => {
      const input = btn.previousElementSibling;
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.textContent = show ? 'hide' : 'show';
      btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    });
  });

  function setMessage(text, kind) {
    const el = form.querySelector('.auth-msg');
    el.textContent = text || '';
    el.className = `auth-msg ${kind ? `auth-msg-${kind}` : ''}`;
  }

  function markInvalid(input, invalid) {
    input.classList.toggle('is-invalid', invalid);
    input.setAttribute('aria-invalid', String(invalid));
  }

  function setBusy(busy, label) {
    const btn = form.querySelector('.auth-submit');
    btn.disabled = busy;
    btn.textContent = label;
  }

  if (loginForm) {
    loginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = loginForm.elements;
      const login = f.login.value.trim();
      const password = f.password.value;
      markInvalid(f.login, !login);
      markInvalid(f.password, !password);
      if (!login || !password) return setMessage('Enter your username or email and your password.', 'err');

      setBusy(true, 'Signing in…');
      setMessage('');
      try {
        const data = await api('/api/auth/login', { method: 'POST', body: { login, password } });
        setMessage(`Welcome back, ${data.account.fullName || data.account.username}.`, 'ok');
        location.replace(next);
      } catch (err) {
        setMessage(err.message, 'err');
        markInvalid(f.password, true);
        f.password.select();
        setBusy(false, 'Sign in');
      }
    });
  }

  if (registerForm) {
    const f = registerForm.elements;
    const meter = registerForm.querySelector('.pw-meter span');
    const hint = registerForm.querySelector('.pw-hint');
    f.password.addEventListener('input', () => {
      const v = f.password.value;
      let score = 0;
      if (v.length >= 8) score++;
      if (v.length >= 12) score++;
      if (/[a-z]/.test(v) && /[A-Z]/.test(v)) score++;
      if (/\d/.test(v)) score++;
      if (/[^A-Za-z0-9]/.test(v)) score++;
      const labels = ['too short', 'weak', 'fair', 'good', 'strong', 'very strong'];
      meter.style.width = `${(score / 5) * 100}%`;
      meter.dataset.level = String(score);
      hint.textContent = v ? `Strength: ${labels[score]}` : 'At least 8 characters with a letter and a digit.';
    });

    registerForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fullName = f.fullName.value.trim();
      const username = f.username.value.trim();
      const email = f.email.value.trim();
      const password = f.password.value;

      const checks = [
        [f.username, /^[A-Za-z0-9_.-]{3,30}$/.test(username), 'Username must be 3–30 characters: letters, digits, _ . -'],
        [f.email, Boolean(email) && f.email.checkValidity(), 'Enter a valid email address.'],
        [f.password, password.length >= 8 && /[A-Za-z]/.test(password) && /\d/.test(password),
          'Password needs at least 8 characters, including a letter and a digit.'],
        [f.confirm, password === f.confirm.value, 'Passwords do not match.'],
      ];
      checks.forEach(([input, ok]) => markInvalid(input, !ok));
      const failed = checks.find(([, ok]) => !ok);
      if (failed) {
        failed[0].focus();
        return setMessage(failed[2], 'err');
      }

      setBusy(true, 'Creating account…');
      setMessage('');
      try {
        const data = await api('/api/auth/register', { method: 'POST', body: { fullName, username, email, password } });
        setMessage(`Account created. Welcome, ${data.account.fullName || data.account.username}!`, 'ok');
        setTimeout(() => location.replace(next), 600);
      } catch (err) {
        setMessage(err.message, 'err');
        if (/username/.test(err.message)) markInvalid(f.username, true);
        if (/email/.test(err.message)) markInvalid(f.email, true);
        setBusy(false, 'Create account');
      }
    });
  }
}());
// Sign-in page. The session lives in an HttpOnly cookie set by
// auth-service, so this script never stores the token itself.
const { api } = window.portal;
const $ = id => document.getElementById(id);
const message = $('auth-message');
const params = new URLSearchParams(location.search);

// Only follow same-site paths like "/docs", never "//evil.example".
function safeNext(value) {
  if (!value?.startsWith('/') || value.startsWith('//')) return null;
  return value;
}
const nextPath = safeNext(params.get('next'));

function showMessage(text, kind) {
  window.portal.showMessage(message, text, kind);
}

function showTab(name) {
  const isLogin = name === 'login';
  $('login-form').hidden = !isLogin;
  $('register-form').hidden = isLogin;
  $('tab-login').classList.toggle('is-active', isLogin);
  $('tab-register').classList.toggle('is-active', !isLogin);
  $('tab-login').setAttribute('aria-selected', String(isLogin));
  $('tab-register').setAttribute('aria-selected', String(!isLogin));
  showMessage('');
}

function formatDate(value) {
  return value ? new Date(value).toLocaleString() : '—';
}

function roleLabel(user) {
  if (user.isPrimaryAdmin) return 'Main admin';
  return user.role === 'admin' ? 'Admin' : 'User';
}

function showProfile(user) {
  $('p-title').textContent = user.username;
  $('p-username').textContent = user.username;
  $('p-email').textContent = user.email;
  $('p-role').textContent = roleLabel(user);
  $('p-docs').textContent = user.canViewDocs ? 'Allowed' : 'No access (ask an admin)';
  $('p-created').textContent = formatDate(user.createdAt);
  $('p-last').textContent = formatDate(user.lastLoginAt);
  $('go-docs').hidden = !user.canViewDocs;
  $('go-admin').hidden = user.role !== 'admin';
  $('auth-forms').hidden = true;
  $('profile').hidden = false;
}

function showForms() {
  $('profile').hidden = true;
  $('auth-forms').hidden = false;
}

async function loadProfile() {
  try {
    const user = await api('/me');
    if (params.get('denied') === 'docs' && !user.canViewDocs) {
      showMessage('Your account does not have access to the documentation yet. Ask an admin to allow it.', 'info');
    }
    showProfile(user);
  } catch {
    showForms();
    if (nextPath) showMessage('Sign in to continue.', 'info');
  }
}

async function submit(form, path) {
  const button = form.querySelector('button[type="submit"]');
  const data = Object.fromEntries(new FormData(form));
  button.disabled = true;
  showMessage('Working…');
  try {
    await api(path, { method: 'POST', body: JSON.stringify(data) });
    form.reset();
    // A full page load so the header's "Signed in as" chip picks up the
    // new session.
    location.href = nextPath || '/login';
  } catch (err) {
    showMessage(err.message, 'error');
  } finally {
    button.disabled = false;
  }
}

$('tab-login').addEventListener('click', () => showTab('login'));
$('tab-register').addEventListener('click', () => showTab('register'));

$('login-form').addEventListener('submit', e => {
  e.preventDefault();
  submit(e.target, '/login');
});

$('register-form').addEventListener('submit', e => {
  e.preventDefault();
  submit(e.target, '/register');
});

$('logout').addEventListener('click', async () => {
  await api('/logout', { method: 'POST' }).catch(() => {});
  location.href = '/login';
});

loadProfile();
