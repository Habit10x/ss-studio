// Preview panel: a sandboxed iframe running the SAME composition runner as the export (preview mode),
// plus play / scrub / frame-step and an "Exact frame" button that renders the real export frame.
import { h, fmtTime, problemList, clear } from './ui.js';
import { post, previewFrame, errMsg } from './api.js';

const FPS = 30;

export function createPreviewPanel({ buildRequest, extraButtons = [] }) {
  const st = { t: 0, playing: false, duration: 12, info: null, ready: false, seq: 0, last: 0, raf: 0, loaded: false };
  const iframe = h('iframe', { sandbox: 'allow-scripts', title: 'Sandboxed creative preview' });
  const ph = h('div', { class: 'ph', text: 'Choose a source video to see the preview' });
  const box = h('div', { class: 'preview' }, iframe, ph);
  const problems = h('div');
  const clock = h('span', { class: 'mono', text: '0.0 / 0.0s' });
  const seekEl = h('input', { type: 'range', min: 0, max: 12, step: '0.0333333', value: 0, 'aria-label': 'Scrub' });
  const playBtn = h('button', { text: 'Play', class: 'fixed' });
  const markers = h('div', { class: 'row' });
  const modalHost = h('div');

  const send = () => { try { iframe.contentWindow?.postMessage({ type: 'seek', t: st.t, playing: st.playing }, '*'); } catch { /* iframe not ready */ } };
  const setT = (t, { fromPlay = false } = {}) => {
    st.t = Math.max(0, Math.min(st.duration, t));
    seekEl.value = st.t;
    clock.textContent = `${st.t.toFixed(2)} / ${st.duration.toFixed(1)}s  (frame ${Math.round(st.t * FPS)})`;
    if (st.ready) send();
    if (!fromPlay && st.playing) { /* keep playing */ }
  };
  const stop = () => { st.playing = false; playBtn.textContent = 'Play'; cancelAnimationFrame(st.raf); if (st.ready) send(); };
  const tick = (now) => {
    if (!st.playing) return;
    const dt = Math.min(0.1, (now - st.last) / 1000 || 0);
    st.last = now;
    setT(st.t + dt, { fromPlay: true });
    if (st.t >= st.duration - 1e-3) return stop();
    st.raf = requestAnimationFrame(tick);
  };
  playBtn.addEventListener('click', () => {
    if (!st.ready) return;
    if (st.playing) return stop();
    if (st.t >= st.duration - 1e-3) st.t = 0;
    st.playing = true;
    playBtn.textContent = 'Pause';
    st.last = performance.now();
    st.raf = requestAnimationFrame(tick);
  });
  seekEl.addEventListener('input', () => { if (st.playing) stop(); setT(Number(seekEl.value)); });

  addEventListener('message', (e) => {
    if (e.source !== iframe.contentWindow) return;
    const m = e.data;
    if (m?.type === 'ready') {
      st.ready = true;
      st.info = m.info;
      st.duration = m.info.duration;
      seekEl.max = st.duration;
      renderMarkers();
      setT(Math.min(st.t, st.duration));
    } else if (m?.type === 'error') {
      clear(problems).append(problemList([{ message: `Preview error: ${m.message}` }], 'bad') || '');
    }
  });

  function renderMarkers() {
    clear(markers);
    const cps = st.info?.checkpoints || [];
    const pick = (...names) => cps.find((c) => names.includes(c.name));
    const reveal = pick('settled', 'middle');
    const end = pick('cta', 'end');
    markers.append(
      h('button', { text: 'Opening', onClick: () => { stop(); setT(0); } }),
      reveal ? h('button', { text: 'Reveal', onClick: () => { stop(); setT(reveal.t); } }) : null,
      h('button', { text: 'CTA / end', onClick: () => { stop(); setT(end ? end.t : st.duration - 1 / FPS); } }),
    );
  }

  async function refresh() {
    const my = ++st.seq;
    let body;
    try { body = buildRequest(); } catch (e) { body = null; }
    if (!body) { stop(); st.ready = false; ph.textContent = 'Choose a source video to see the preview'; ph.classList.remove('hidden'); iframe.removeAttribute('src'); clear(problems); return; }
    try {
      const r = await post('/api/preview', body);
      if (my !== st.seq) return;
      await loadSession(r);
    } catch (e) {
      if (my !== st.seq) return;
      stop(); st.ready = false;
      clear(problems).append(problemList([{ message: errMsg(e) }], 'bad') || '');
    }
  }

  /** Loads a session response ({valid, url, errors, warnings}) produced by any preview endpoint. */
  async function loadSession(r) {
    clear(problems);
    if (!r.valid) {
      stop(); st.ready = false; iframe.removeAttribute('src');
      ph.textContent = 'The template or inputs have problems (see below)'; ph.classList.remove('hidden');
      problems.append(problemList(r.errors, 'bad', 'Fix these to see the preview') || '', problemList(r.warnings, 'warn') || '');
      return;
    }
    ph.classList.add('hidden');
    stop(); st.ready = false;
    iframe.src = r.url;
    st.loaded = true;
    problems.append(problemList(r.warnings, 'warn', 'Heads up') || '');
  }

  async function exact() {
    let body;
    try { body = buildRequest(); } catch { body = null; }
    if (!body) return;
    const btn = exactBtn;
    btn.disabled = true; btn.textContent = 'Rendering...';
    try {
      const f = await previewFrame({ ...body, t: st.t });
      const close = () => clear(modalHost);
      clear(modalHost).append(h('div', { class: 'modal', onClick: (e) => { if (e.target.classList.contains('modal')) close(); } }, h('div', {},
        h('div', { class: 'row' }, h('h1', { text: `Exact export frame ${f.frame}` }), h('button', { class: 'fixed', text: 'Close', onClick: close })),
        h('p', { class: 'muted', text: `This is the real export pipeline (source frame decoded by FFmpeg, template rendered by Chromium) at ${(f.frame / FPS).toFixed(2)}s. The MP4 will contain exactly this picture.` }),
        problemList(f.warnings.map((m) => ({ message: m })), 'warn', 'Layout warnings'),
        h('img', { src: f.url, alt: 'Exact frame', style: { maxHeight: '72vh', maxWidth: '100%', display: 'block', margin: '10px auto', borderRadius: '8px' } }))));
    } catch (e) {
      clear(problems).append(problemList([{ message: errMsg(e) }], 'bad') || '');
    } finally { btn.disabled = false; btn.textContent = 'Exact frame'; }
  }
  const exactBtn = h('button', { text: 'Exact frame', title: 'Render this moment through the real export pipeline', onClick: exact });

  const el = h('div', {},
    h('div', { class: 'row' }, h('b', { text: 'Creative preview' }), h('small', { class: 'fixed', style: { textAlign: 'right' }, text: '9:16 · 30 fps' })),
    box,
    h('div', { class: 'row' }, playBtn,
      h('button', { class: 'fixed', text: '-1f', title: 'Step back one frame', onClick: () => { stop(); setT(st.t - 1 / FPS); } }),
      h('button', { class: 'fixed', text: '+1f', title: 'Step forward one frame', onClick: () => { stop(); setT(st.t + 1 / FPS); } }),
      clock),
    seekEl, markers,
    h('div', { class: 'row', style: { marginTop: '8px' } }, h('button', { text: 'Refresh preview', onClick: refresh }), exactBtn, ...extraButtons),
    h('div', { class: 'note', text: 'Preview timing is approximate. "Exact frame" and the exported MP4 are authoritative.' }),
    problems, modalHost);

  return { el, refresh, loadSession, setT, stop, get t() { return st.t; }, get duration() { return st.duration; }, destroy: () => { stop(); } };
}

export { fmtTime };
