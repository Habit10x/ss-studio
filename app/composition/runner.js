// Composition runner: the engine side of the template contract.
// The SAME page is used by Template Studio / Video Studio previews (inside a sandboxed iframe) and by the
// Playwright export. Template code only ever sees the ctx object below. It never touches the network.
//
// Engine-owned things: the source frame element, original audio, encoding, frame timing and the wait
// for two animation frames before every capture (without it ~1 in 3 fresh renders differ by a few
// thousand pixels, found in the phase 0 spike).
import { sanitizeRichText } from '/shared/sanitize.js';
import { FPS, identitySegments, normalizeSegments, sourceFrameIndex, isRealtimeAt } from '/shared/segments.js';

const qs = new URLSearchParams(location.search);
const token = qs.get('s') || '';
const mode = qs.get('mode') === 'preview' ? 'preview' : 'export';
const base = `/s/${token}`;
const $ = (id) => document.getElementById(id);
const settle = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
const post = (msg) => { if (mode === 'preview' && parent !== window) parent.postMessage(msg, '*'); };
const pad6 = (n) => String(n).padStart(6, '0');
const cssEsc = (s) => String(s).replace(/["\\\n]/g, '');

// Anything the page's CSP refuses (network, eval, foreign frames ...) is recorded so the user is told about it.
const violations = [];
document.addEventListener('securitypolicyviolation', (e) => {
  let uri = e.blockedURI || '';
  try { const u = new URL(uri); uri = `${u.origin}${u.pathname.length > 30 ? `${u.pathname.slice(0, 27)}...` : u.pathname}`; } catch { /* inline, eval, data */ }
  const line = `${e.violatedDirective} blocked ${uri || '(inline)'}`;
  if (!violations.includes(line)) violations.push(line);
});

let payload; let mod; let ctx; let frame; let segments; let frameCount; let info; let currentIdx = -1; let totalDuration = 0;

function fit() {
  if (mode !== 'preview') return;
  const k = innerWidth / 1080;
  $('scaler').style.transform = `scale(${k})`;
  document.body.style.height = `${1920 * k}px`;
}

async function boot() {
  const res = await fetch(`${base}/payload.json`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Could not load the composition payload (${res.status})`);
  payload = await res.json();
  frameCount = payload.source.frameCount;
  const warnings = [];

  const fontStyle = document.createElement('style');
  fontStyle.textContent = payload.fonts
    .map((f) => `@font-face{font-family:"${cssEsc(f.family)}";src:url("${f.url}") format("${f.format}");font-weight:${Number(f.weight) || 400};font-style:${f.style === 'italic' ? 'italic' : 'normal'};font-display:block}`)
    .join('\n');
  const tplStyle = document.createElement('style');
  tplStyle.textContent = payload.template.css;
  document.head.append(fontStyle, tplStyle);

  const stage = $('stage');
  stage.style.cssText = 'position:relative;width:1080px;height:1920px;overflow:hidden;';
  stage.innerHTML = payload.template.html;
  for (const [k, v] of Object.entries(payload.params)) {
    if (typeof v === 'number' || typeof v === 'string') stage.style.setProperty(`--p-${k}`, String(v));
  }

  if (mode === 'export') {
    frame = new Image();
    frame.draggable = false;
  } else {
    frame = document.createElement('video');
    frame.muted = true; frame.playsInline = true; frame.preload = 'auto'; frame.src = `${base}/source`;
    await new Promise((r) => { frame.onloadeddata = r; frame.onerror = r; setTimeout(r, 8000); });
  }
  frame.id = 'source-frame';
  const holder = stage.querySelector('[data-source-frame], #source-frame');
  if (holder) holder.replaceWith(frame);

  const assets = payload.assets;
  ctx = {
    stage, frame,
    inputs: Object.freeze({ ...payload.inputs }),
    params: Object.freeze({ ...payload.params }),
    source: Object.freeze({ ...payload.source }),
    assets: Object.freeze(Object.fromEntries(Object.entries(assets).map(([id, a]) => [id, Object.freeze({ id, kind: a.kind, name: a.name })]))),
    assetUrl(id) {
      const a = assets[id];
      if (!a) throw new Error(`assetUrl: unknown asset "${id}". Declare it in config.requiredAssets / optionalAssets.`);
      return a.url;
    },
    setRichText(el, html) { el.innerHTML = sanitizeRichText(html); },
  };

  for (const f of payload.fonts) {
    try { await document.fonts.load(`${Number(f.weight) || 400} 16px "${cssEsc(f.family)}"`); } catch { warnings.push(`Font "${f.family}" ${f.weight} failed to load`); }
  }

  mod = await import(`${base}/template.js`);
  for (const fn of ['setup', 'renderAt', 'getDuration', 'getAudioEvents']) {
    if (typeof mod[fn] !== 'function') throw new Error(`Template contract: template.js must export function ${fn}`);
  }
  await mod.setup(ctx);
  await document.fonts.ready;

  totalDuration = Number(await mod.getDuration(ctx));
  if (!Number.isFinite(totalDuration) || totalDuration <= 0) throw new Error(`getDuration must return a positive number of seconds (got ${totalDuration})`);

  const rawEvents = await mod.getAudioEvents(ctx);
  if (!Array.isArray(rawEvents)) throw new Error('getAudioEvents must return an array');
  const audioEvents = JSON.parse(JSON.stringify(rawEvents));

  let segs = identitySegments(ctx.source.duration);
  const segErrors = [];
  if (typeof mod.getSourceSegments === 'function') {
    const norm = normalizeSegments(await mod.getSourceSegments(ctx), { sourceDuration: ctx.source.duration });
    segErrors.push(...norm.errors);
    warnings.push(...norm.warnings);
    if (!norm.errors.length) segs = norm.segments;
  }
  if (segErrors.length) throw new Error(`getSourceSegments: ${segErrors.join('; ')}`);
  segments = segs;

  const totalFrames = Math.ceil(totalDuration * FPS - 1e-6);
  let checkpoints = [
    { name: 'opening', t: 0 },
    { name: 'middle', t: Math.floor(totalFrames / 2) / FPS },
    { name: 'end', t: (totalFrames - 1) / FPS },
  ];
  if (typeof mod.getCheckpoints === 'function') {
    const c = await mod.getCheckpoints(ctx);
    if (Array.isArray(c)) checkpoints = c.filter((x) => x && Number.isFinite(x.t) && typeof x.name === 'string').map((x) => ({ name: x.name, t: Math.max(0, Math.min((totalFrames - 1) / FPS, x.t)) }));
  }
  info = { duration: totalDuration, totalFrames, audioEvents, segments, checkpoints, warnings, hasSourceSegments: typeof mod.getSourceSegments === 'function' };
  fit();
  addEventListener('resize', fit);
  // draw time 0 before announcing ready, so a template's default state (for example a visible CTA) never flashes
  if (mode === 'preview') await mod.renderAt(0, ctx);
  return info;
}

async function applyFrame(idx) {
  if (mode === 'export') {
    if (idx === currentIdx) return;
    frame.src = `${base}/frames/${pad6(idx)}.png`;
    try { await frame.decode(); } catch { throw new Error(`Source frame ${idx} could not be loaded`); }
    currentIdx = idx;
  }
}

/** Export: set the exact source frame, render the template state for output frame i, wait for paint. */
async function renderFrame(i) {
  const t = i / FPS;
  const idx = sourceFrameIndex(segments, t, frameCount, FPS);
  await applyFrame(idx);
  await mod.renderAt(t, ctx);
  void $('stage').offsetHeight;
  await settle();
  return { t, idx };
}

function isShown(el, stage) {
  let o = 1;
  for (let n = el; n && n !== stage.parentElement; n = n.parentElement) {
    const cs = getComputedStyle(n);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    o *= parseFloat(cs.opacity);
  }
  return o > 0.5;
}
function describe(el) {
  if (el.id) return `#${el.id}`;
  const c = (el.className && typeof el.className === 'string' ? el.className.trim().split(/\s+/)[0] : '');
  return el.tagName.toLowerCase() + (c ? `.${c}` : '');
}

/** Generic layout checks at a checkpoint: text outside the canvas, and declared overlap pairs. */
function checkLayout(name) {
  const stage = $('stage');
  const sr = stage.getBoundingClientRect();
  const k = sr.width / 1080 || 1;
  const out = [];
  for (const el of stage.querySelectorAll('*')) {
    if (!Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
    if (!isShown(el, stage)) continue;
    const r = el.getBoundingClientRect();
    const sides = [];
    if ((sr.left - r.left) / k > 2) sides.push('left');
    if ((r.right - sr.right) / k > 2) sides.push('right');
    if ((sr.top - r.top) / k > 2) sides.push('top');
    if ((r.bottom - sr.bottom) / k > 2) sides.push('bottom');
    if (sides.length) out.push({ type: 'overflow', checkpoint: name, message: `Text in ${describe(el)} runs outside the canvas (${sides.join(', ')}) at the "${name}" checkpoint` });
  }
  for (const c of payload.config.layoutChecks || []) {
    const want = c.at || 'settled';
    const has = info.checkpoints.some((x) => x.name === want);
    if (want !== name && !(want === 'settled' && !has && name === 'middle')) continue;
    const a = stage.querySelector(c.a);
    const b = stage.querySelector(c.b);
    if (!a || !b || !isShown(a, stage) || !isShown(b, stage)) continue;
    const ra = a.getBoundingClientRect();
    const rb = b.getBoundingClientRect();
    const ox = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
    const oy = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
    if (ox / k > 4 && oy / k > 4) out.push({ type: 'overlap', checkpoint: name, message: `${c.label || `${c.a} overlaps ${c.b}`} (${Math.round(oy / k)}px overlap) at the "${name}" checkpoint` });
  }
  return out;
}

// ---- preview mode: driven by postMessage from the Studio page (the video element seeks approximately).
let lastPlaying = false;
async function previewSeek(t, playing) {
  const idx = sourceFrameIndex(segments, t, frameCount, FPS);
  const want = (idx + 0.5) / FPS;
  if (frame.tagName === 'VIDEO') {
    if (playing && isRealtimeAt(segments, t)) {
      if (frame.paused) frame.play().catch(() => {});
      if (Math.abs(frame.currentTime - want) > 0.14) frame.currentTime = want;
    } else {
      if (!frame.paused) frame.pause();
      if (Math.abs(frame.currentTime - want) > 0.5 / FPS) frame.currentTime = want;
    }
  }
  lastPlaying = playing;
  await mod.renderAt(t, ctx);
}

window.__runner = { ready: null, info: () => info, renderFrame, checkLayout, mode, violations: () => [...violations] };
window.__runner.ready = boot().then((i) => { post({ type: 'ready', info: i }); return true; }).catch((e) => {
  window.__runnerError = e.message;
  post({ type: 'error', message: e.message });
  throw e;
});
window.__runner.ready.catch(() => {});

if (mode === 'preview') {
  addEventListener('message', async (e) => {
    if (e.source !== parent) return;
    const m = e.data;
    if (m?.type !== 'seek') return;
    try { await window.__runner.ready; await previewSeek(Number(m.t) || 0, !!m.playing); post({ type: 'seeked', t: m.t }); } catch (err) { post({ type: 'error', message: err.message }); }
  });
}
void lastPlaying;
