// App shell: two primary workspaces (Template Studio, Video Studio) and the Shared Library drawer.
import { $, h, toast } from './ui.js';
import { get } from './api.js';
import { createLibrary } from './library.js';
import { createTemplateStudio } from './template-studio.js';
import { createVideoStudio } from './video-studio.js';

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
addEventListener('keydown', (e) => { if (e.key === 'Escape') library.close(); });

get('/api/auth/status').then((a) => {
  if (!a.enabled) return;
  const b = $('#logoutBtn');
  b.classList.remove('hidden');
  b.addEventListener('click', async () => { await fetch('/api/auth/logout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); location.href = '/login'; });
}).catch(() => {});

get('/api/health').then((h2) => {
  $('#health').textContent = `engine ${h2.engineVersion} · ${h2.dependencies.playwright ? 'Chromium' : ''} · ${h2.ffmpeg.replace('ffmpeg version ', 'ffmpeg ').split(' ').slice(0, 2).join(' ')} · ${['127.0.0.1', 'localhost'].includes(location.hostname) ? 'local only' : 'hosted'}`;
}).catch(() => { $('#health').textContent = 'server not reachable'; });

show(location.hash === '#video' ? 'video' : 'template').catch((e) => toast(e.message, 'error'));
void h;
