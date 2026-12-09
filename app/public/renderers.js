// "Render locally": connect your own computer so it renders your videos. Three views, one at a time:
//   empty      no computer yet: one button, "Connect this computer"
//   connecting three short steps for Windows, Mac or other, and a live "Connected" check
//   computers  a card per computer, with "Connect another computer"
// Everything technical (mode, queue, hardware, developer commands) sits in a collapsed "Advanced" section.
import { h, clear, toast, copyText } from './ui.js';
import { get, post, del, errMsg } from './api.js';
import { encodeCode } from './connection-code.js';
import { currentOS } from './os-detect.js';

const MODE_TEXT = {
  server: 'Videos are rendered on the server. To use your own computer instead, an administrator sets RENDER_MODE=auto (or agent) on the server.',
  auto: 'A connected computer renders when one is online; otherwise the server renders.',
  agent: 'Videos are rendered only by connected computers. A video waits in the queue until one is online.',
};
const OS_NAME = { windows: 'Windows PC', mac: 'Mac', linux: 'Linux PC' };
const connectLabel = (os) => (os === 'windows' ? 'Connect this Windows PC' : os === 'mac' ? 'Connect this Mac' : os === 'linux' ? 'Connect this computer' : 'Connect a computer');
const STEPS = {
  windows: ['Download', 'Install', 'Connected'],
  mac: ['Copy', 'Paste in Terminal', 'Connected'],
  other: ['Copy', 'Run', 'Connected'],
};

export function createRenderers({ onStatus } = {}) {
  const host = h('div');
  document.body.append(host);
  let timer = null;
  let poll = null;
  let created = null; // { id, name, secret, expiresAt, code }: shown once, right after creation
  let tab = 'windows';
  let installerUrl = '';
  let nameDraft = ''; // optional name for the next computer (Advanced): kept across redraws
  let advOpen = false; // is "Advanced" open: kept across redraws
  let adding = false; // "Connect another computer" was clicked
  let justConnected = ''; // name of the computer that has just come online

  const when = (iso) => { if (!iso) return 'never seen'; const s = Math.round((Date.now() - new Date(iso)) / 1000); return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`; };
  const days = (iso) => { const d = Math.max(0, Math.ceil((new Date(iso) - Date.now()) / 86400000)); return d === 1 ? '1 day' : `${d} days`; };
  const stopPolling = () => { clearInterval(poll); poll = null; };
  const startDownload = (url) => { const a = h('a', { href: url, rel: 'noopener' }); document.body.append(a); a.click(); a.remove(); };

  const macCommand = () => `curl -fsSL ${location.origin}/install/mac.sh | bash -s -- ${created.code}`;
  const macUninstall = () => 'bash "$HOME/Library/Application Support/SpeakSharp Render/uninstall.sh"';
  const manual = (win) => (win
    ? `cd "<your SpeakSharp folder>\\app"\n$env:AGENT_CONFIG="$HOME\\.speaksharp-agent\\config.json"\nnode agent/setup.mjs --code ${created.code} --config $env:AGENT_CONFIG\nnpm run agent`
    : `cd "<your SpeakSharp folder>/app"\nexport AGENT_CONFIG="$HOME/.speaksharp-agent/config.json"\nnode agent/setup.mjs --code ${created.code} --config "$AGENT_CONFIG"\nnpm run agent`);

  const box = (text, rows = 2) => h('textarea', { class: 'code', readOnly: true, style: { minHeight: `${rows * 22 + 12}px` }, value: text });
  const copyBtn = (text, what, label = 'Copy') => h('button', { class: 'small', text: label, onClick: () => copyText(text, what) });
  const linkBtn = (text, onClick) => h('button', { class: 'link', text, onClick });

  // "Windows PC", then "Windows PC 2" when that name is taken: nobody has to type a name
  const autoName = (os, agents) => {
    const base = OS_NAME[os] || 'My computer';
    const taken = new Set(agents.map((a) => String(a.name).trim().toLowerCase()));
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} ${n}`;
    return name;
  };

  // ---- the three views
  function stepper(os) {
    const labels = STEPS[os] || STEPS.other;
    return h('ol', { class: 'steps' }, labels.map((l, i) => h('li', { class: i === 0 ? 'done' : i === 1 ? 'current' : '' }, h('span', { class: 'n', text: i === 0 ? '✓' : String(i + 1) }), l)));
  }

  function stepsFor() {
    if (tab === 'windows') {
      return h('div', {},
        h('p', {}, 'The installer is downloading. Open ', h('b', { text: 'SpeakSharp-Render-Setup.exe' }), ' and paste the code when it asks (it is already copied).'),
        box(created.code, 2), h('div', { class: 'row-end' }, installerUrl ? h('button', { class: 'small', text: 'Download again', onClick: () => startDownload(installerUrl) }) : h('span', { class: 'muted', text: 'No download address is set on this server.' }), copyBtn(created.code, 'Code copied')),
        h('p', { class: 'muted small-print', text: 'If Windows says "Windows protected your PC", choose More info → Run anyway.' }));
    }
    if (tab === 'mac') {
      return h('div', {},
        h('p', {}, 'Open ', h('b', { text: 'Terminal' }), ' (Cmd+Space, type Terminal), paste this line and press Enter.'),
        box(macCommand(), 3), h('div', { class: 'row-end' }, h('a', { href: '/install/mac.sh', target: '_blank', rel: 'noopener', class: 'muted small-print', text: 'Read the script first' }), copyBtn(macCommand(), 'Command copied')),
        h('p', { class: 'muted small-print', text: 'The Mac installer is new. If it fails, tell us what Terminal printed.' }));
    }
    return h('div', {},
      h('p', { class: 'muted', text: 'For developers, or a computer that is neither Windows nor Mac. It needs this project (npm ci), FFmpeg and Chromium; see docs/AGENT.md.' }),
      h('label', { text: 'Windows (PowerShell)' }), box(manual(true), 4), h('div', { class: 'row-end' }, copyBtn(manual(true), 'Commands copied')),
      h('label', { text: 'macOS / Linux' }), box(manual(false), 4), h('div', { class: 'row-end' }, copyBtn(manual(false), 'Commands copied')));
  }

  function viewConnecting(st, status) {
    const os = tab === 'windows' ? 'windows' : tab === 'mac' ? 'mac' : 'other';
    return h('div', {},
      h('p', { class: 'muted', text: `Connecting "${created.name}". Follow these steps on that computer.` }),
      stepper(os),
      h('div', { class: 'tabs' }, [['windows', 'Windows'], ['mac', 'Mac'], ['other', 'Other']].map(([k, label]) => h('button', { class: tab === k ? 'active' : '', text: label, onClick: () => { tab = k; draw(); } }))),
      stepsFor(),
      status,
      h('p', { class: 'muted small-print', text: `The code works once and for ${st.pairDays || 7} days. After the computer connects, it stays connected until you remove it.` }),
      h('div', { class: 'toolbar' }, h('span'), h('button', { text: 'Done', onClick: () => { created = null; adding = false; stopPolling(); draw(); } })));
  }

  function viewEmpty(st, canGoBack) {
    const here = currentOS();
    const connect = (os) => async () => {
      try {
        const r = await post('/api/agents', { name: nameDraft.trim() || autoName(os, st.agents), pairing: true });
        nameDraft = '';
        adding = false;
        justConnected = '';
        created = { ...r, code: encodeCode({ url: location.origin, secret: r.secret, name: r.name, id: r.id }) };
        tab = os === 'mac' ? 'mac' : os === 'windows' ? 'windows' : 'other';
        // the installer starts by itself only when the computer being set up is the one this browser is on
        if (os === 'windows' && here === 'windows' && installerUrl) { navigator.clipboard?.writeText(created.code).catch(() => {}); startDownload(installerUrl); }
        draw();
      } catch (e) { toast(errMsg(e), 'error'); }
    };
    const main = ['windows', 'mac', 'linux'].includes(here) ? here : 'windows';
    const others = ['windows', 'mac', 'other'].filter((o) => o !== (main === 'linux' ? 'other' : main));
    const label = { windows: 'Windows', mac: 'Mac', other: 'Other' };
    return h('div', { class: 'empty' },
      h('p', { class: 'muted lead', text: 'Use your own computer to render your videos.' }),
      h('button', { id: 'connectBtn', class: 'primary big', text: connectLabel(here), onClick: connect(main) }),
      h('p', { class: 'muted small-print', text: `It renders only videos made by "${st.person || '?'}". Only connect computers you trust.` }),
      h('p', { class: 'muted small-print' }, 'Setting up a different computer? ', others.map((o, i) => [i ? ' · ' : '', linkBtn(label[o], connect(o))])),
      canGoBack ? h('div', { class: 'toolbar' }, linkBtn('← Back', () => { adding = false; draw(); }), h('span')) : null);
  }

  function viewComputers(st, yours) {
    const card = (a) => {
      const sub = a.pending ? `Waiting to connect · code expires in ${days(a.expiresAt)}`
        : a.online ? (a.holding ? `Online · paused${a.holdReason ? `: ${a.holdReason}` : ''}` : a.info?.busy ? 'Online · rendering now' : 'Online')
          : `Offline · seen ${when(a.lastSeen)}`;
      return h('div', { class: 'card' },
        h('span', { class: `dot ${a.online && !a.pending ? 'on' : ''}`, title: a.pending ? 'waiting for setup' : a.online ? 'online' : 'offline' }),
        h('div', { class: 'grow' }, h('b', { text: a.name }), h('div', { class: 'muted small-print', text: sub })),
        yours(a) ? h('button', { class: 'small danger', text: a.pending ? 'Cancel' : 'Remove', onClick: async () => { if (confirm(a.pending ? `Cancel the connection for "${a.name}"?` : `Remove "${a.name}"? It will stop receiving videos.`)) { try { await del(`/api/agents/${a.id}`); draw(); } catch (e) { toast(errMsg(e), 'error'); } } } }) : h('span', { class: 'muted small-print', text: 'not yours' }));
    };
    return h('div', {},
      justConnected ? h('div', { class: 'note ok', id: 'justConnected' }, h('b', { text: `✓ Connected: "${justConnected}" is online. ` }), 'Videos you queue now render on it.') : null,
      st.agents.map(card),
      h('div', { class: 'toolbar' }, linkBtn('+ Connect another computer', () => { adding = true; justConnected = ''; draw(); }), h('span')));
  }

  function advanced(st) {
    const details = st.agents.filter((a) => a.info);
    return h('details', { class: 'adv', open: advOpen, onToggle: (e) => { advOpen = e.target.open; } },
      h('summary', { text: 'Advanced' }),
      h('p', {}, h('b', { text: `Mode: ${st.mode}. ` }), MODE_TEXT[st.mode]),
      h('p', { class: 'muted', text: `Queue: ${st.queue.waiting} waiting, ${st.queue.running + st.queue.remoteRunning} rendering.` }),
      details.length ? h('div', {}, h('label', { text: 'Computer details' }), details.map((a) => h('p', { class: 'muted small-print', text: `${a.name}: ${a.info.cpus} threads, ${a.info.memGb} GB, ${a.info.os}${a.info.gpu ? `, GPU encoder: ${a.info.gpu}` : ''}${a.info.perf ? ` | ${a.info.perf}` : ''}${a.info.busy ? ` | rendering ${a.info.busy}` : ''}` }))) : null,
      st.mode === 'server' ? null : h('div', {},
        h('label', { text: 'Name for the next computer (optional)' }),
        h('input', { id: 'nameIn', placeholder: 'Leave empty to name it automatically, e.g. Windows PC', maxlength: 60, value: nameDraft, onInput: (e) => { nameDraft = e.target.value; }, onKeydown: (e) => { if (e.key === 'Enter') document.getElementById('connectBtn')?.click(); } })),
      h('label', { text: 'To remove the helper from a Mac, paste this in Terminal' }), box(macUninstall(), 2), h('div', { class: 'row-end' }, copyBtn(macUninstall(), 'Command copied')));
  }

  function statusLine(st) {
    const online = st.mode !== 'server' && st.mine > 0;
    const known = st.agents.some((a) => !a.pending);
    const queued = st.queue.waiting + st.queue.running + st.queue.remoteRunning;
    const text = st.mode === 'server' ? 'Local rendering is turned off on this server.'
      : online ? `Your computer is online and renders your videos.${queued ? ` ${queued} in the queue.` : ''}`
        : known ? `None of your computers is online. ${st.mode === 'agent' ? 'Videos wait in the queue until it is back.' : 'The server renders in the meantime.'}`
          : 'No computer connected yet.';
    return h('div', { class: `rc-status ${online ? 'on' : ''}`, id: 'rcStatus' }, h('span', { class: `dot ${online ? 'on' : ''}` }), text);
  }

  async function draw() {
    let st;
    try { st = await get('/api/render-status'); } catch (e) { toast(errMsg(e), 'error'); return; }
    onStatus?.(st);
    installerUrl = st.installerUrl || '';
    // a computer renders only its owner's videos, and only its owner can remove it
    const yours = (a) => !a.owner || a.owner.trim().toLowerCase() === String(st.person || '').trim().toLowerCase();
    const close = () => { clearInterval(timer); stopPolling(); clear(host); };
    const status = h('div', { class: 'note', id: 'pairStatus' });
    const hasAny = st.agents.length > 0;
    const view = st.mode === 'server' ? null
      : created ? viewConnecting(st, status)
        : hasAny && !adding ? viewComputers(st, yours)
          : viewEmpty(st, hasAny);
    clear(host).append(h('div', { class: 'modal', onClick: (e) => { if (e.target.classList.contains('modal')) close(); } }, h('div', { class: 'rc' },
      h('div', { class: 'row' }, h('h1', { text: created ? 'Connect this computer' : 'Render locally' }), h('button', { class: 'fixed', text: 'Close', onClick: close })),
      created ? null : statusLine(st),
      view,
      created ? null : advanced(st))));
    if (created) watch(status);
  }

  // while the steps are shown, say when the computer has come online, then move to the list by itself
  function watch(status) {
    const update = async () => {
      let st;
      try { st = await get('/api/render-status'); } catch { return; }
      if (!created) return;
      onStatus?.(st);
      const el = document.getElementById('pairStatus') || status;
      const waiting = st.agents.find((a) => a.id === created.id && a.pending);
      const online = st.agents.find((a) => !a.pending && a.name === created.name && a.online);
      if (online) { justConnected = online.name; created = null; adding = false; stopPolling(); draw(); }
      else if (waiting) { el.className = 'note warn'; el.replaceChildren(h('span', { class: 'dot wait' }), `Waiting for "${created.name}" to connect...`); }
      else { el.className = 'note'; el.textContent = 'The code was accepted. Waiting for the helper to start...'; }
    };
    update();
    if (!poll) poll = setInterval(update, 3000);
  }

  return { open: () => { created = null; nameDraft = ''; adding = false; justConnected = ''; stopPolling(); draw(); clearInterval(timer); timer = setInterval(() => { if (host.firstChild && !created && !nameDraft && document.activeElement?.tagName !== 'INPUT') draw(); }, 5000); } };
}
