// "Render computers": see which computers are connected, connect a new one (the right steps for Windows or Mac), cancel or revoke one.
import { h, clear, toast, copyText, pill } from './ui.js';
import { get, post, del, errMsg } from './api.js';
import { encodeCode } from './connection-code.js';
import { currentOS } from './os-detect.js';

const MODE_TEXT = {
  server: 'Videos are rendered on the server. To use your own computer instead, an administrator sets RENDER_MODE=auto (or agent) on the server.',
  auto: 'A connected computer renders when one is online; otherwise the server renders.',
  agent: 'Videos are rendered only by connected computers. A video waits in the queue until one is online.',
};

export function createRenderers() {
  const host = h('div');
  document.body.append(host);
  let timer = null;
  let poll = null;
  let created = null; // { id, name, secret, expiresAt, code }: shown once, right after creation
  let tab = 'windows';
  let installerUrl = '';
  let nameDraft = ''; // what is typed in the name box: kept across redraws

  const when = (iso) => { if (!iso) return 'never seen'; const s = Math.round((Date.now() - new Date(iso)) / 1000); return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`; };
  const days = (iso) => { const d = Math.max(0, Math.ceil((new Date(iso) - Date.now()) / 86400000)); return d === 1 ? '1 day' : `${d} days`; };
  const stopPolling = () => { clearInterval(poll); poll = null; };
  const startDownload = (url) => { const a = h('a', { href: url, rel: 'noopener' }); document.body.append(a); a.click(); a.remove(); };

  const macCommand = () => `curl -fsSL ${location.origin}/install/mac.sh | bash -s -- ${created.code}`;
  const macUninstall = () => 'bash "$HOME/Library/Application Support/SpeakSharp Render/uninstall.sh"';
  const manual = (win) => (win
    ? `cd "<your SpeakSharp folder>\\app"\n$env:AGENT_CONFIG="$HOME\\.speaksharp-agent\\config.json"\nnode agent/setup.mjs --code ${created.code} --config $env:AGENT_CONFIG\nnpm run agent`
    : `cd "<your SpeakSharp folder>/app"\nexport AGENT_CONFIG="$HOME/.speaksharp-agent/config.json"\nnode agent/setup.mjs --code ${created.code} --config "$AGENT_CONFIG"\nnpm run agent`);

  const box = (text, rows = 3) => h('textarea', { class: 'code', readOnly: true, style: { minHeight: `${rows * 22 + 12}px` }, value: text });
  const copyBtn = (text, what) => h('button', { class: 'small', text: 'Copy', onClick: () => copyText(text, what) });

  function steps() {
    if (tab === 'windows') {
      return h('div', {},
        h('ol', {},
          h('li', {}, 'Download the installer ', installerUrl ? h('button', { class: 'small', text: 'Download again', onClick: () => startDownload(installerUrl) }) : h('span', { class: 'muted', text: '(no download address is set on this server)' }), ' (it starts by itself when you create the connection).'),
          h('li', {}, 'Open it. If Windows says "Windows protected your PC", choose ', h('b', { text: 'More info → Run anyway' }), ' (the installer is not code-signed yet).'),
          h('li', {}, 'On the "Connect this computer" page the code below is filled in for you (it was copied to your clipboard). If it is empty, paste it.'),
          h('li', {}, 'Finish. A quiet helper starts with Windows and renders your videos in the background. Remove it any time from Windows Settings → Apps.')),
        h('label', { text: 'Connection code' }), box(created.code, 3), copyBtn(created.code, 'Code copied'));
    }
    if (tab === 'mac') {
      return h('div', {},
        h('div', { class: 'note warn', text: 'The Mac installer is new and has not yet been tried on a real Mac. If it fails, please tell us what the Terminal printed.' }),
        h('ol', {},
          h('li', {}, 'Open ', h('b', { text: 'Terminal' }), ' (press Cmd+Space, type Terminal, press Enter).'),
          h('li', {}, 'Paste this one line and press Enter. It downloads what is needed into your own folder; it never asks for your password.'),
          h('li', {}, 'Wait for "Done". Your Mac then shows up as online here. It starts again whenever you log in.')),
        box(macCommand(), 3), copyBtn(macCommand(), 'Command copied'),
        h('p', { class: 'muted' }, 'Want to read the script first? ', h('a', { href: '/install/mac.sh', target: '_blank', rel: 'noopener', text: 'Open it' }), '.'),
        h('label', { text: 'To remove it later, paste this in Terminal' }), box(macUninstall(), 2), copyBtn(macUninstall(), 'Command copied'));
    }
    return h('div', {},
      h('p', { class: 'muted', text: 'For developers, or a computer that is neither Windows nor Mac. It needs this project (npm ci), FFmpeg and Chromium (npx playwright install chromium); see docs/AGENT.md.' }),
      h('label', { text: 'Windows (PowerShell)' }), box(manual(true), 4), copyBtn(manual(true), 'Commands copied'),
      h('label', { text: 'macOS / Linux' }), box(manual(false), 4), copyBtn(manual(false), 'Commands copied'));
  }

  async function draw() {
    let st;
    try { st = await get('/api/render-status'); } catch (e) { toast(errMsg(e), 'error'); return; }
    installerUrl = st.installerUrl || '';
    // a computer renders only its owner's videos, and only its owner can remove it
    const yours = (a) => !a.owner || a.owner.trim().toLowerCase() === String(st.person || '').trim().toLowerCase();
    const close = () => { clearInterval(timer); stopPolling(); clear(host); };
    const nameIn = h('input', { placeholder: 'A name for this computer, e.g. Office PC', maxlength: 60, value: nameDraft, onInput: (e) => { nameDraft = e.target.value; }, onKeydown: (e) => { if (e.key === 'Enter') create.click(); } });
    const create = h('button', { class: 'primary', text: 'Create connection', onClick: async () => {
      const os = currentOS();
      try {
        const r = await post('/api/agents', { name: nameIn.value, pairing: true });
        nameDraft = '';
        created = { ...r, code: encodeCode({ url: location.origin, secret: r.secret, name: r.name, id: r.id }) };
        tab = os === 'mac' ? 'mac' : os === 'linux' ? 'other' : 'windows';
        if (os === 'windows' && installerUrl) { navigator.clipboard?.writeText(created.code).catch(() => {}); startDownload(installerUrl); }
        draw();
      } catch (e) { toast(errMsg(e), 'error'); }
    } });
    const status = h('div', { class: 'note', id: 'pairStatus' });
    clear(host).append(h('div', { class: 'modal', onClick: (e) => { if (e.target.classList.contains('modal')) close(); } }, h('div', {},
      h('div', { class: 'row' }, h('h1', { text: 'Render computers' }), h('button', { class: 'fixed', text: 'Close', onClick: close })),
      h('div', { class: 'note' }, h('b', { text: `Mode: ${st.mode}. ` }), MODE_TEXT[st.mode]),
      h('div', { class: 'muted', text: `Queue: ${st.queue.waiting} waiting, ${st.queue.running + st.queue.remoteRunning} rendering.` }),
      h('h2', { text: 'Connected computers' }),
      st.agents.length ? h('table', {}, h('thead', {}, h('tr', {}, ['', 'Name', 'Belongs to', 'Details', 'Last seen', ''].map((c) => h('th', { text: c })))),
        h('tbody', {}, st.agents.map((a) => h('tr', {},
          h('td', {}, h('span', { class: `dot ${a.online ? 'on' : ''}`, title: a.pending ? 'waiting for setup' : a.online ? 'online' : 'offline' })),
          h('td', { text: a.name }),
          h('td', { class: yours(a) ? '' : 'muted', text: a.owner ? (yours(a) ? `${a.owner} (you)` : a.owner) : 'nobody (shared)' }),
          h('td', { class: 'muted', text: a.pending ? `waiting for setup (the code works once and expires in ${days(a.expiresAt)})` : a.info ? `${a.info.cpus} threads, ${a.info.memGb} GB, ${a.info.os}${a.info.gpu ? `, GPU encoder: ${a.info.gpu}` : ''}${a.info.perf ? ` | ${a.info.perf}` : ''}${a.info.busy ? ` | rendering ${a.info.busy}` : ''}` : '-' }),
          h('td', { text: a.pending ? 'not connected yet' : a.online ? 'online now' : when(a.lastSeen) }),
          h('td', {}, !yours(a) ? h('span', { class: 'muted', text: "not yours" }) : h('button', { class: 'small danger', text: a.pending ? 'Cancel' : 'Revoke', onClick: async () => { if (confirm(a.pending ? `Cancel the connection code for "${a.name}"?` : `Revoke "${a.name}"? It will stop receiving videos.`)) { try { await del(`/api/agents/${a.id}`); draw(); } catch (e) { toast(errMsg(e), 'error'); } } } })))))) : h('p', { class: 'muted', text: 'No computer has been connected yet.' }),
      h('h2', { text: 'Connect a computer' }),
      created ? h('div', {},
        h('div', { class: 'tabs' }, [['windows', 'Windows'], ['mac', 'Mac'], ['other', 'Other']].map(([k, label]) => h('button', { class: tab === k ? 'active' : '', text: label, onClick: () => { tab = k; draw(); } }))),
        status,
        steps(),
        h('p', { class: 'muted', text: `"${created.name}" is created. This code works once and for ${st.pairDays || 7} days; after the computer connects, the connection lasts until you uninstall it or revoke it here.` }),
        h('div', { class: 'toolbar' }, h('span'), h('button', { text: 'Done', onClick: () => { created = null; stopPolling(); draw(); } })))
        : h('div', {}, h('p', { class: 'muted', text: `This computer will render only the videos made by "${st.person || '?'}" (you). If you are not ${st.person || 'that person'}, close this and use "You: ..." at the top to change your name first.` }), h('div', { class: 'row' }, nameIn, h('span', { class: 'fixed' }, create)),
          h('div', { class: 'note', text: 'We detect your computer and show the right steps: Windows gets an installer (it downloads by itself), Mac gets one line to paste into Terminal. Only connect computers you trust: they receive your source videos and run your templates.' })))));
    if (created) watch(status);
  }

  // while the connection steps are shown, say when the computer has come online
  function watch(status) {
    const update = async () => {
      let st;
      try { st = await get('/api/render-status'); } catch { return; }
      const el = document.getElementById('pairStatus') || status;
      const waiting = st.agents.find((a) => a.id === created?.id && a.pending);
      const online = st.agents.find((a) => !a.pending && a.name === created?.name && a.online);
      if (online) { el.className = 'note'; el.replaceChildren(h('b', { text: `Connected: "${online.name}" is online. ` }), 'Videos you queue can now render on it.'); stopPolling(); }
      else if (waiting) { el.className = 'note warn'; el.textContent = `Waiting for "${created.name}" to connect (code valid for ${days(waiting.expiresAt)})...`; }
      else { el.className = 'note'; el.textContent = 'The code was accepted. Waiting for the helper to start...'; }
    };
    update();
    if (!poll) poll = setInterval(update, 3000);
  }

  return { open: () => { created = null; nameDraft = ''; stopPolling(); draw(); clearInterval(timer); timer = setInterval(() => { if (host.firstChild && !created && !nameDraft && document.activeElement?.tagName !== 'INPUT') draw(); }, 5000); } };
}
