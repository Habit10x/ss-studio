// "Render computers": see which computers are connected, connect a new one (shows a one-time command), revoke one.
import { h, clear, toast, copyText, pill } from './ui.js';
import { get, post, del, errMsg } from './api.js';

const MODE_TEXT = {
  server: 'Videos are rendered on the server. To use your own computer instead, an administrator sets RENDER_MODE=auto (or agent) on the server.',
  auto: 'A connected computer renders when one is online; otherwise the server renders.',
  agent: 'Videos are rendered only by connected computers. A video waits in the queue until one is online.',
};

export function createRenderers() {
  const host = h('div');
  document.body.append(host);
  let timer = null;
  let created = null; // { name, token }: shown once, right after creation

  const when = (iso) => { if (!iso) return 'never seen'; const s = Math.round((Date.now() - new Date(iso)) / 1000); return s < 60 ? `${s}s ago` : `${Math.round(s / 60)} min ago`; };

  const command = (win) => {
    const url = location.origin;
    return win
      ? `cd "<your SpeakSharp folder>\\app"\n$env:STUDIO_URL="${url}"; $env:AGENT_TOKEN="${created.token}"; npm run agent`
      : `cd "<your SpeakSharp folder>/app"\nSTUDIO_URL="${url}" AGENT_TOKEN="${created.token}" npm run agent`;
  };

  async function draw() {
    let st;
    try { st = await get('/api/render-status'); } catch (e) { toast(errMsg(e), 'error'); return; }
    const close = () => { clearInterval(timer); clear(host); };
    const nameIn = h('input', { placeholder: 'A name for this computer, e.g. Office PC', maxlength: 60 });
    const create = h('button', { class: 'primary', text: 'Create connection', onClick: async () => {
      try { created = await post('/api/agents', { name: nameIn.value }); draw(); } catch (e) { toast(errMsg(e), 'error'); }
    } });
    clear(host).append(h('div', { class: 'modal', onClick: (e) => { if (e.target.classList.contains('modal')) close(); } }, h('div', {},
      h('div', { class: 'row' }, h('h1', { text: 'Render computers' }), h('button', { class: 'fixed', text: 'Close', onClick: close })),
      h('div', { class: 'note' }, h('b', { text: `Mode: ${st.mode}. ` }), MODE_TEXT[st.mode]),
      h('div', { class: 'muted', text: `Queue: ${st.queue.waiting} waiting, ${st.queue.running + st.queue.remoteRunning} rendering.` }),
      h('h2', { text: 'Connected computers' }),
      st.agents.length ? h('table', {}, h('thead', {}, h('tr', {}, ['', 'Name', 'Details', 'Last seen', ''].map((c) => h('th', { text: c })))),
        h('tbody', {}, st.agents.map((a) => h('tr', {},
          h('td', {}, h('span', { class: `dot ${a.online ? 'on' : ''}`, title: a.online ? 'online' : 'offline' })),
          h('td', { text: a.name }),
          h('td', { class: 'muted', text: a.info ? `${a.info.cpus} threads, ${a.info.memGb} GB, ${a.info.os}` : '-' }),
          h('td', { text: a.online ? 'online now' : when(a.lastSeen) }),
          h('td', {}, h('button', { class: 'small danger', text: 'Revoke', onClick: async () => { if (confirm(`Revoke "${a.name}"? It will stop receiving videos.`)) { try { await del(`/api/agents/${a.id}`); draw(); } catch (e) { toast(errMsg(e), 'error'); } } } })))))) : h('p', { class: 'muted', text: 'No computer has been connected yet.' }),
      h('h2', { text: 'Connect a computer' }),
      created ? h('div', {},
        h('div', { class: 'note warn' }, h('b', { text: `"${created.name}" is created. ` }), 'Run one of these commands on that computer. The token is shown only now; if you lose it, revoke it and create a new one.'),
        h('p', { class: 'muted', text: 'The computer needs this project (npm ci), FFmpeg and Chromium (npx playwright install chromium). See docs/AGENT.md.' }),
        h('label', { text: 'Windows (PowerShell)' }), h('textarea', { class: 'code', readOnly: true, style: { minHeight: '70px' } }, command(true)),
        h('button', { class: 'small', text: 'Copy', onClick: () => copyText(command(true), 'Command copied') }),
        h('label', { text: 'macOS / Linux' }), h('textarea', { class: 'code', readOnly: true, style: { minHeight: '70px' } }, command(false)),
        h('button', { class: 'small', text: 'Copy', onClick: () => copyText(command(false), 'Command copied') }),
        h('div', { class: 'toolbar' }, h('span'), h('button', { text: 'Done', onClick: () => { created = null; draw(); } })))
        : h('div', {}, h('div', { class: 'row' }, nameIn, h('span', { class: 'fixed' }, create)),
          h('div', { class: 'note', text: 'Only connect computers you trust: they receive your source videos and run your templates. Anyone with a token can render your queued videos.' })))));
  }

  return { open: () => { created = null; draw(); clearInterval(timer); timer = setInterval(() => { if (host.firstChild && !created) draw(); }, 5000); } };
}
