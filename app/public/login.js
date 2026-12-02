const form = document.getElementById('form');
const msg = document.getElementById('msg');
const go = document.getElementById('go');

// already logged in, or the server has no login at all: go straight to the app. With employee accounts the form also asks for a username.
let accounts = false;
fetch('/api/auth/status').then((r) => r.json()).then((j) => {
  if (!j.ok) return;
  if (!j.data.enabled || j.data.authenticated) { location.replace('/'); return; }
  accounts = j.data.mode === 'users';
  if (accounts) {
    document.getElementById('userRow').classList.remove('hidden');
    document.getElementById('intro').textContent = 'Log in with your username and password.';
    document.getElementById('user').required = true;
    document.getElementById('user').focus();
  }
}).catch(() => {});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  msg.textContent = '';
  go.disabled = true;
  try {
    const res = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: document.getElementById('user').value, password: document.getElementById('pw').value }) });
    const j = await res.json().catch(() => null);
    if (res.ok && j?.ok) { location.replace('/'); return; }
    msg.textContent = j?.error?.message || `Login failed (${res.status})`;
  } catch {
    msg.textContent = 'Cannot reach the server.';
  } finally { go.disabled = false; }
});
