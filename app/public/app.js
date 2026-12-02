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
const renderers = createRenderers();
$('#rendBtn').addEventListener('click', () => renderers.open());
// header shows how many computers are rendering for you
const refreshRend = () => get('/api/render-status').then((s) => { $('#rendBtn').textContent = s.mode === 'server' ? 'Render computers' : `Render computers (${s.mine} of yours online)`; }).catch(() => {});
refreshRend();
setInterval(refreshRend, 10000);
addEventListener('keydown', (e) => { if (e.key === 'Escape') library.close(); });

const logout = async () => { await fetch('/api/auth/logout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); location.href = '/login'; };
get('/api/auth/status').then((a) => {
  if (!a.enabled) return;
  const b = $('#logoutBtn');
  b.classList.remove('hidden');
  b.addEventListener('click', logout);
}).catch(() => {});

get('/api/health').then((h2) => {
  $('#health').textContent = `engine ${h2.engineVersion} · ${h2.dependencies.playwright ? 'Chromium' : ''} · ${h2.ffmpeg.replace('ffmpeg version ', 'ffmpeg ').split(' ').slice(0, 2).join(' ')} · ${['127.0.0.1', 'localhost'].includes(location.hostname) ? 'local only' : 'hosted'}`;
}).catch(() => { $('#health').textContent = 'server not reachable'; });

// who is using this browser decides which computers render this person's videos
const showWho = () => { const b = $('#whoBtn'); b.textContent = `You: ${getPerson() || '(no name)'}`; b.classList.remove('hidden'); };
const start = () => show(location.hash === '#video' ? 'video' : 'template');
get('/api/auth/status').then(async (a) => {
  if (a.mode === 'users' && a.user) {
    // employee accounts: who you are comes from your login, nobody is asked to type a name
    setPerson(a.user.username);
    if (a.user.mustChangePassword) { openForcedPassword(a.user, { logout }); return; } // only a first password so far: choose your own before anything else
    const b = $('#whoBtn');
    b.textContent = `You: ${a.user.displayName}`;
    b.title = 'Your account: change your password, log out' + (a.user.role === 'admin' ? ', manage the team' : '');
    b.classList.remove('hidden');
    b.addEventListener('click', () => openAccount(a.user, { logout }));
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
