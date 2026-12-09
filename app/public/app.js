// App shell: two primary workspaces (Template Studio, Video Studio) and the Shared Library drawer.
import { $, h, toast } from './ui.js';
import { get, getPerson, setPerson } from './api.js';
import { openAccount, openForcedPassword } from './account.js';
import { ensurePerson } from './person.js';
import { createLibrary } from './library.js';
import { createTemplateStudio } from './template-studio.js';
import { createVideoStudio } from './video-studio.js';
import { createRenderers } from './renderers.js';

const main = $('#main');
const library = createLibrary($('#libraryHost'));
const workspaces = { template: createTemplateStudio({ library }), video: createVideoStudio({ library }) };
for (const w of Object.values(workspaces)) { w.el.classList.add('hidden'); main.append(w.el); }

let active = null;
async function show(name) {
  if (active === name) return;
  if (active) { workspaces[active].deactivate?.(); workspaces[active].el.classList.add('hidden'); }
  active = name;
  $('#navT').classList.toggle('active', name === 'template');
  $('#navV').classList.toggle('active', name === 'video');
  workspaces[name].el.classList.remove('hidden');
  await workspaces[name].activate();
  location.hash = name;
}
$('#navT').addEventListener('click', () => show('template'));
$('#navV').addEventListener('click', () => show('video'));
$('#libBtn').addEventListener('click', () => library.open());
// header says whether one of your own computers is rendering for you
const setRend = (s) => {
  const on = s.mode !== 'server' && s.mine > 0;
  $('#rendBtn .dot').classList.toggle('on', on);
  $('#rendLabel').textContent = s.mode === 'server' ? 'Render locally' : `Render locally · ${on ? 'On' : 'Off'}`;
};
const refreshRend = () => get('/api/render-status').then(setRend).catch(() => {});
const renderers = createRenderers({ onStatus: setRend });
$('#rendBtn').addEventListener('click', () => renderers.open());
refreshRend();
setInterval(refreshRend, 10000);
addEventListener('keydown', (e) => { if (e.key === 'Escape') library.close(); });

const logout = async () => { await fetch('/api/auth/logout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); location.href = '/login'; };
get('/api/auth/status').then((a) => {
  if (!a.enabled || a.mode === 'users') return; // with accounts, Log out lives in the account menu
  const b = $('#logoutBtn');
  b.classList.remove('hidden');
  b.addEventListener('click', logout);
}).catch(() => {});

// Server button: green dot when the server answers, grey dot when it does not (re-checked every 10 s, so a start-up blip heals itself).
// Hover or click it for the engine details.
const serverBtn = $('#serverBtn');
const setServer = (info) => {
  serverBtn.querySelector('.dot').classList.toggle('on', !!info);
  serverBtn.title = info || 'Server not reachable. Checking again every 10 seconds.';
};
const refreshServer = () => get('/api/health').then((h2) => {
  setServer(`Server connected: engine ${h2.engineVersion} · ${h2.dependencies.playwright ? 'Chromium' : ''} · ${h2.ffmpeg.replace('ffmpeg version ', 'ffmpeg ').split(' ').slice(0, 2).join(' ')} · ${['127.0.0.1', 'localhost'].includes(location.hostname) ? 'local only' : 'hosted'}`);
}).catch(() => setServer(null));
serverBtn.addEventListener('click', async () => { await refreshServer(); toast(serverBtn.title, serverBtn.querySelector('.dot').classList.contains('on') ? 'success' : 'error'); });
refreshServer();
setInterval(refreshServer, 10000);

// who is using this browser decides which computers render this person's videos
const showWho = () => { const b = $('#whoBtn'); b.textContent = `You: ${getPerson() || '(no name)'}`; b.classList.remove('hidden'); };
const start = () => show(location.hash === '#video' ? 'video' : 'template');
get('/api/auth/status').then(async (a) => {
  if (a.mode === 'users' && a.user) {
    // employee accounts: who you are comes from your login, nobody is asked to type a name
    setPerson(a.user.username);
    if (a.user.mustChangePassword) { openForcedPassword(a.user, { logout }); return; } // only a first password so far: choose your own before anything else
    const b = $('#whoBtn');
    b.textContent = a.user.displayName;
    b.classList.add('account-btn');
    b.title = 'Your account';
    b.classList.remove('hidden');
    b.addEventListener('click', () => openAccount(a.user, { logout, anchor: b }));
    refreshRend();
    return start();
  }
  $('#whoBtn').addEventListener('click', async () => { await ensurePerson({ force: true }); showWho(); refreshRend(); toast('Name changed. Videos you create from now on belong to it.', 'success'); });
  await ensurePerson();
  showWho();
  refreshRend();
  return start();
}).catch((e) => toast(e.message, 'error'));
void h;
