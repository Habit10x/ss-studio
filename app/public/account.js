// Employee accounts in the browser: who you are, change your password, log out, and (administrators) manage and onboard the team.
import { h, clear, toast, pill, copyText } from './ui.js';
import { get, post, put, errMsg } from './api.js';

const host = () => {
  let el = document.getElementById('accountHost');
  if (!el) { el = h('div', { id: 'accountHost' }); document.body.append(el); }
  return el;
};
const close = () => clear(host());
const field = (label, input) => h('div', {}, h('label', { text: label }), input);
const modal = (...content) => clear(host()).append(h('div', { class: 'modal' }, h('div', { style: { maxWidth: '760px' } }, ...content)));

/** A person who only has the first password an administrator chose: nothing else works until they choose their own. */
export function openForcedPassword(user, { logout }) {
  const cur = h('input', { type: 'password', autocomplete: 'current-password' });
  const next = h('input', { type: 'password', autocomplete: 'new-password' });
  const again = h('input', { type: 'password', autocomplete: 'new-password' });
  const msg = h('div', { class: 'note warn hidden' });
  const go = async () => {
    msg.classList.add('hidden');
    if (next.value !== again.value) { msg.textContent = 'The two new passwords are not the same.'; msg.classList.remove('hidden'); return; }
    try { await post('/api/auth/password', { current: cur.value, next: next.value }); location.reload(); } catch (e) { msg.textContent = errMsg(e); msg.classList.remove('hidden'); }
  };
  modal(
    h('h1', { text: `Welcome, ${user.displayName}` }),
    h('p', { class: 'muted', text: 'The password you were given is only a first password. Choose your own now (at least 8 characters). You will need it every time you log in.' }),
    field('The password you were given', cur), field('Your new password', next), field('Your new password again', again), msg,
    h('div', { class: 'toolbar' }, h('button', { text: 'Log out', onClick: logout }), h('button', { class: 'primary', text: 'Choose my password', onClick: go })));
  setTimeout(() => cur.focus(), 50);
}

/** The signed-in person's menu. `logout` ends the session. */
export function openAccount(user, { logout }) {
  const cur = h('input', { type: 'password', autocomplete: 'current-password' });
  const next = h('input', { type: 'password', autocomplete: 'new-password' });
  const again = h('input', { type: 'password', autocomplete: 'new-password' });
  const msg = h('div', { class: 'note warn hidden' });
  const change = async () => {
    msg.classList.add('hidden');
    if (next.value !== again.value) { msg.textContent = 'The two new passwords are not the same.'; msg.classList.remove('hidden'); return; }
    try { await post('/api/auth/password', { current: cur.value, next: next.value }); toast('Password changed. Your other sessions were signed out.', 'success'); close(); } catch (e) { msg.textContent = errMsg(e); msg.classList.remove('hidden'); }
  };
  modal(
    h('div', { class: 'row' }, h('h1', { text: user.displayName }), h('button', { class: 'fixed', text: 'Close', onClick: close })),
    h('p', { class: 'muted', text: `Signed in as ${user.username} (${user.role === 'admin' ? 'administrator' : 'employee'}). Your videos render only on the computers you connect while signed in as you.` }),
    h('h3', { text: 'Change your password' }),
    field('Current password', cur), field('New password (at least 8 characters)', next), field('New password again', again), msg,
    h('div', { class: 'toolbar' }, user.role === 'admin' ? h('button', { text: 'Manage the team', onClick: () => openTeam(user) }) : h('span'),
      h('span', { style: { display: 'flex', gap: '8px' } }, h('button', { text: 'Log out', onClick: logout }), h('button', { class: 'primary', text: 'Change password', onClick: change }))));
}

/** What to hand a new employee: the address, their username and first password, and the steps. */
function onboardingCard(me, { username, password, name, reset = false }) {
  const text = [
    `SpeakSharp Studio`,
    `Address:   ${location.origin}`,
    `Username:  ${username}`,
    `Password:  ${password}   (a first password: you choose your own when you log in)`,
    ``,
    `1. Open the address on the computer you will render on and log in.`,
    `2. Choose your own password when asked.`,
    `3. Click "Render computers", then "Connect a computer", and follow the steps for your computer (Windows installer or one line on a Mac).`,
    `4. When the page says your computer is connected, your videos render on it.`,
  ].join('\n');
  modal(
    h('div', { class: 'row' }, h('h1', { text: reset ? `New password for ${name}` : `${name} can now log in` }), h('button', { class: 'fixed', text: 'Done', onClick: () => openTeam(me) })),
    h('p', { class: 'muted', text: 'Send this to them privately. The password is shown only now; it is only a first password and they must replace it when they first log in.' }),
    h('pre', { style: { whiteSpace: 'pre-wrap', background: '#f4f6f8', padding: '12px', borderRadius: '8px', fontSize: '13px' }, text }),
    h('div', { class: 'toolbar' }, h('span'), h('button', { class: 'primary', text: 'Copy', onClick: () => copyText(text, 'Login details copied') })));
}

/** Administrators: onboard employees, see who is ready, reset passwords, disable accounts. */
export async function openTeam(me) {
  let rows;
  try { rows = await get('/api/users'); } catch (e) { toast(errMsg(e), 'error'); return; }
  const when = (iso) => (iso ? iso.slice(0, 16).replace('T', ' ') : 'never');
  const tbody = h('tbody', {}, rows.map((u) => h('tr', {},
    h('td', {}, h('b', { text: u.username }), h('div', { class: 'muted', text: `${u.displayName} · ${u.role === 'admin' ? 'administrator' : 'employee'}` })),
    h('td', {}, pill(u.readiness.text.split(':')[0].slice(0, 40), u.readiness.level), u.readiness.text.includes(':') ? h('div', { class: 'muted', text: u.readiness.text.split(':').slice(1).join(':').trim() }) : null),
    h('td', {}, u.machines.length ? u.machines.map((m) => h('div', { class: 'muted', text: `${m.name} · ${m.online ? 'online' : 'offline'}${m.agentVersion ? ` · helper ${m.agentVersion}` : ''}${m.os ? ` · ${m.os.split(' ')[0]}` : ''}` })) : h('span', { class: 'muted', text: 'none' })),
    h('td', { class: 'muted', text: when(u.lastLoginAt) }),
    h('td', {}, u.username === me.username ? h('span', { class: 'muted', text: 'you' }) : h('button', { text: u.disabled ? 'Enable' : 'Disable', onClick: async () => {
      if (!u.disabled && !confirm(`Disable ${u.username}? They are signed out and their connected computers are removed.`)) return;
      try { await put(`/api/users/${encodeURIComponent(u.username)}`, { disabled: !u.disabled }); toast(`${u.username} ${u.disabled ? 'enabled' : 'disabled'}`, 'success'); openTeam(me); } catch (e) { toast(errMsg(e), 'error'); }
    } })))));
  const nu = h('input', { placeholder: 'username, e.g. anna', autocapitalize: 'none', maxlength: 30 });
  const nn = h('input', { placeholder: 'name shown, e.g. Anna Lee', maxlength: 60 });
  const np = h('input', { type: 'text', placeholder: 'first password (at least 8 characters)', autocomplete: 'off' });
  const nr = h('select', {}, h('option', { value: 'employee', text: 'employee' }), h('option', { value: 'admin', text: 'administrator' }));
  const add = async () => {
    const username = nu.value.trim().toLowerCase();
    try { await post('/api/users', { username, displayName: nn.value, password: np.value, role: nr.value }); onboardingCard(me, { username, password: np.value, name: nn.value.trim() || username }); } catch (e) { toast(errMsg(e), 'error'); }
  };
  const who = h('select', {}, rows.map((u) => h('option', { value: u.username, text: u.username })));
  const rp = h('input', { type: 'text', placeholder: 'new first password (at least 8 characters)', autocomplete: 'off' });
  const reset = async () => {
    const username = who.value;
    try { await put(`/api/users/${encodeURIComponent(username)}`, { password: rp.value }); const row = rows.find((r) => r.username === username); onboardingCard(me, { username, password: rp.value, name: row?.displayName || username, reset: true }); } catch (e) { toast(errMsg(e), 'error'); }
  };
  modal(
    h('div', { class: 'row' }, h('h1', { text: 'Team' }), h('button', { class: 'fixed', text: 'Close', onClick: close })),
    h('p', { class: 'muted', text: 'Each employee has their own username and password. Their videos, source videos and CSV batches are private to them and render only on the computers they connect. As an administrator you manage people and their computers, not their videos. A video waits while its owner\'s computer is off.' }),
    h('table', {}, h('thead', {}, h('tr', {}, ['Person', 'Ready to render?', 'Computers', 'Last login', ''].map((t) => h('th', { text: t })))), tbody),
    h('h3', { text: 'Add an employee' }), nu, nn, np, nr, h('div', { class: 'toolbar' }, h('span'), h('button', { class: 'primary', text: 'Add employee', onClick: add })),
    h('h3', { text: 'Set a new first password for someone' }), who, rp, h('div', { class: 'toolbar' }, h('span'), h('button', { text: 'Set password', onClick: reset })));
}
