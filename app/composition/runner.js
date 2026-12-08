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
  const motions = payload.motions || {};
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
    // Motion presets from the shared library (an asset parameter of kind "motion", or listed in config.requiredAssets).
    // motion(id) -> { keyframes, options, transformOrigin? } (a copy); animate(el, id, { duration? easing? }) -> a PAUSED
    // Web Animation at time 0: seek it in renderAt, e.g. anim.currentTime = Math.max(0, (t - startAt) * 1000).
    motion(id) {
      const m = motions[id];
      if (!m) throw new Error(`motion: unknown preset "${id}". Make it an asset parameter (assetKind "motion") or list it in config.requiredAssets.`);
      return JSON.parse(JSON.stringify(m));
    },
    animate(el, id, o = {}) {
      const m = motions[id];
      if (!m) throw new Error(`animate: unknown preset "${id}". Make it an asset parameter (assetKind "motion") or list it in config.requiredAssets.`);
      if (m.transformOrigin) el.style.transformOrigin = m.transformOrigin;
      const duration = Number.isFinite(o.duration) && o.duration > 0 ? o.duration : (m.options?.duration || 1000);
      const anim = el.animate(m.keyframes, { duration, easing: o.easing || m.options?.easing || 'linear', fill: 'both' });
      anim.pause();
      anim.currentTime = 0;
      return anim;
    },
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

// Loading and decoding a source frame took about a third of the time of a frame. Frames are used in order, so the next few
// are requested ahead (their decoded image stays in the browser's cache): same pixels, but the wait overlaps with the screenshot.
const preloaded = new Map();
function prefetch(idx) {
  if (!payload.prefetch || idx < 0 || idx >= frameCount || preloaded.has(idx)) return;
  const im = new Image();
  im.src = `${base}/frames/${pad6(idx)}.png`;
  im.decode().catch(() => {});
  preloaded.set(idx, im);
  if (preloaded.size > 16) preloaded.delete(preloaded.keys().next().value);
}
async function applyFrame(idx) {
  if (mode === 'export') {
    if (idx === currentIdx) return;
    const dir = idx >= currentIdx ? 1 : -1; // forward, or backwards while a template rewinds the clip
    frame.src = `${base}/frames/${pad6(idx)}.png`;
    try { await frame.decode(); } catch { throw new Error(`Source frame ${idx} could not be loaded`); }
    currentIdx = idx;
    for (let k = 1; k <= 3; k++) prefetch(idx + dir * k);
  }
}

/** Export: set the exact source frame, render the template state for output frame i, wait for paint. */
async function renderFrame(i) {
  const t = i / FPS;
  const idx = sourceFrameIndex(segments, t, frameCount, FPS);
  const a0 = performance.now();
  await applyFrame(idx);
  const a1 = performance.now();
  await mod.renderAt(t, ctx);
  void $('stage').offsetHeight;
  const a2 = performance.now();
  await settle();
  const a3 = performance.now();
  return { t, idx, ms: { apply: a1 - a0, render: a2 - a1, settle: a3 - a2 } };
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

// ---------------------------------------------------------------- hybrid fast rendering support (see src/hybrid.js)
// Looks at the template WITHOUT taking screenshots (is it plain "video in a window + graphics"? when does its look change?),
// and shows the stage one layer at a time so the engine can capture "behind the video", "in front of the video" and "the
// exact shape of the video window" separately. Anything unusual makes the template ineligible: the normal renderer is used.
// one-pixel pictures made with a canvas (a hand-written GIF turned out transparent where white was wanted)
const solid = (color) => { const c = document.createElement('canvas'); c.width = c.height = 1; if (color) { const g = c.getContext('2d'); g.fillStyle = color; g.fillRect(0, 0, 1, 1); } return c.toDataURL('image/png'); };
const GIF_CLEAR = solid(null);
const GIF_WHITE = solid('#ffffff');
const VISUAL_PROPS = ['display', 'visibility', 'opacity', 'transform', 'translate', 'rotate', 'scale', 'transform-origin', 'position', 'top', 'left', 'right', 'bottom', 'width', 'height',
  'margin-top', 'margin-left', 'margin-right', 'margin-bottom', 'padding-top', 'padding-left', 'padding-right', 'padding-bottom', 'z-index', 'overflow-x', 'overflow-y', 'color',
  'background-color', 'background-image', 'background-position', 'background-size', 'border-top-width', 'border-top-color', 'border-left-width', 'border-left-color', 'border-right-width',
  'border-right-color', 'border-bottom-width', 'border-bottom-color', 'border-top-left-radius', 'border-top-right-radius', 'border-bottom-left-radius', 'border-bottom-right-radius',
  'box-shadow', 'text-shadow', 'filter', 'backdrop-filter', 'clip-path', 'mask-image', 'mix-blend-mode', 'outline-width', 'outline-color', 'font-family', 'font-size', 'font-weight',
  'font-style', 'letter-spacing', 'word-spacing', 'line-height', 'text-align', 'text-transform', 'text-decoration-line', 'white-space', 'object-fit', 'object-position', 'fill', 'stroke',
  'stroke-width', 'stroke-dashoffset', 'flex-direction', 'justify-content', 'align-items', 'gap', '-webkit-text-stroke-width', '-webkit-text-stroke-color'];
const hyb = (() => {
  const stageEl = () => $('stage');
  // the elements between the source frame and the stage (the "window" the video plays in)
  const chain = () => { const out = []; for (let n = frame.parentElement; n && n !== stageEl(); n = n.parentElement) out.push(n); return out; };
  const hash = (s) => {
    let h1 = 0xdeadbeef ^ s.length; let h2 = 0x41c6ce57 ^ s.length;
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0) * 4294967296 + (h1 >>> 0);
  };
  const styleKey = (el, props) => { const cs = getComputedStyle(el); let s = ''; for (const p of props) s += cs.getPropertyValue(p) + ';'; return s; };
  const FRAME_PROPS = ['display', 'visibility', 'opacity', 'transform', 'translate', 'rotate', 'scale', 'width', 'height', 'object-fit', 'object-position', 'filter'];
  // one number that changes whenever anything but the video picture changes
  const signature = () => {
    const st = stageEl();
    let s = styleKey(frame, FRAME_PROPS) + '@';
    for (const el of [st, ...st.querySelectorAll('*')]) {
      if (el === frame) continue;
      s += el.tagName + '|' + styleKey(el, VISUAL_PROPS);
      if (el.tagName === 'IMG') s += el.getAttribute('src');
      for (const n of el.childNodes) if (n.nodeType === 3) s += n.textContent;
      s += '#';
    }
    return hash(s);
  };
  // elements whose pixels the style fingerprint cannot see: a template with one is never fingerprinted as "unchanged"
  const blind = () => !!stageEl().querySelector('canvas, svg, video, iframe, object, embed');
  const structural = () => {
    const st = stageEl();
    const out = [];
    if (frame.tagName !== 'IMG') out.push('the source frame is not an image');
    if (blind()) out.push('the template uses canvas, svg, video, iframe or embed elements');
    for (const el of chain()) {
      if (el.children.length !== 1) out.push('the video window holds other content');
      for (const n of el.childNodes) if (n.nodeType === 3 && n.textContent.trim()) out.push('the video window holds text');
    }
    return out;
  };
  // things that would change the video picture in ways FFmpeg does not reproduce
  // a filter whose every function is a no-op (templates often animate between "blur(0px) brightness(1)" and a real blur)
  const NOOP = { blur: 0, brightness: 1, contrast: 1, saturate: 1, opacity: 1, grayscale: 0, sepia: 0, invert: 0, 'hue-rotate': 0 };
  const noFilter = (f) => {
    if (!f || f === 'none') return true;
    const rest = f.replace(/([a-z-]+)\(\s*([^)]*)\)/g, (m, fn, arg) => {
      const v = parseFloat(arg) / (arg.trim().endsWith('%') ? 100 : 1);
      return fn in NOOP && Number.isFinite(v) && Math.abs(v - NOOP[fn]) < 1e-6 ? '' : 'x';
    });
    return rest.trim() === '';
  };
  const unsafe = (el) => {
    const cs = getComputedStyle(el);
    if (!noFilter(cs.filter) || cs.backdropFilter !== 'none') return 'a filter on the video';
    if (cs.mixBlendMode !== 'normal') return 'a blend mode on the video';
    if (cs.clipPath !== 'none' || (cs.maskImage && cs.maskImage !== 'none')) return 'a clip-path or mask on the video';
    if (cs.boxShadow !== 'none') return 'a shadow on the video window';
    if (cs.backgroundImage !== 'none' || !/rgba\(0, 0, 0, 0\)|transparent/.test(cs.backgroundColor)) return 'a background on the video window';
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) if (parseFloat(cs['border' + side + 'Width']) > 0 && cs['border' + side + 'Style'] !== 'none') return 'a border on the video window';
    if (cs.transform !== 'none') { const m = new DOMMatrix(cs.transform); if (Math.abs(m.b) > 1e-6 || Math.abs(m.c) > 1e-6 || m.a <= 0 || m.d <= 0) return 'a rotation or skew on the video'; }
    if (cs.rotate !== 'none' && cs.rotate !== '0deg') return 'a rotation on the video';
    return '';
  };
  const render = async (i) => { await mod.renderAt(i / FPS, ctx); void stageEl().offsetHeight; };
  // Per output frame: sigs = a number that changes whenever anything but the video picture changes, src = which source frame the
  // engine shows, lay = whether FFmpeg can reproduce the video's treatment at that frame (no filter, blend, rotation ...). Frames
  // that FFmpeg cannot build are not a reason to reject the template: the browser draws just those.
  async function probe(total) {
    const problems = new Set(structural());
    const reasons = new Set();
    const sigs = new Array(total);
    const src = new Array(total);
    const lay = new Array(total);
    frame.src = GIF_CLEAR;
    try { await frame.decode(); } catch { /* a 1x1 placeholder */ }
    for (let i = 0; i < total; i++) {
      src[i] = sourceFrameIndex(segments, i / FPS, frameCount, FPS);
      await render(i);
      let ok = 1;
      for (const el of [frame, ...chain()]) { const u = unsafe(el); if (u) { reasons.add(u); ok = 0; } }
      lay[i] = ok;
      sigs[i] = signature();
    }
    currentIdx = -1;
    return { sigs, src, lay, problems: [...problems], reasons: [...reasons], blind: blind() };
  }
  // where the video is shown at frame i, in stage pixels (only for frames the engine wants to build from layers)
  async function geometryAt(i) {
    await render(i);
    const st = stageEl();
    const sr = st.getBoundingClientRect();
    const ch = chain();
    const clips = ch.filter((n) => { const o = getComputedStyle(n); return o.overflowX !== 'visible' || o.overflowY !== 'visible'; });
    if (clips.length > 1) return { ok: false, reason: 'more than one clipping container around the video' };
    const cs = getComputedStyle(frame);
    if (cs.display === 'none' || cs.visibility === 'hidden' || ch.some((n) => getComputedStyle(n).display === 'none' || getComputedStyle(n).visibility === 'hidden')) return { ok: true, hidden: true };
    let op = 1;
    for (const n of [frame, ...ch]) op *= parseFloat(getComputedStyle(n).opacity);
    if (Math.abs(op - 1) > 1e-6) return { ok: false, reason: 'the video is partly transparent' };
    if (cs.objectFit !== 'cover' && cs.objectFit !== 'fill') return { ok: false, reason: 'object-fit ' + cs.objectFit + ' is not supported' };
    if (cs.objectFit === 'cover' && !/^(50% 50%|center center)$/.test(cs.objectPosition)) return { ok: false, reason: 'the video is not centred in its window' };
    const r = frame.getBoundingClientRect();
    if (clips[0]) {
      const c = clips[0].getBoundingClientRect();
      if (Math.abs(c.left - r.left) > 0.5 || Math.abs(c.top - r.top) > 0.5 || Math.abs(c.width - r.width) > 0.5 || Math.abs(c.height - r.height) > 0.5) return { ok: false, reason: 'the video does not fill its window' };
    }
    const box = { x: r.left - sr.left, y: r.top - sr.top, w: r.width, h: r.height };
    if (![box.x, box.y, box.w, box.h].every((v) => Math.abs(v - Math.round(v)) < 0.02)) return { ok: false, reason: 'the video window is not on whole pixels' };
    return { ok: true, box: { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w), h: Math.round(box.h) }, fit: cs.objectFit };
  }
  // put the template in the state of frame i and wait until it is painted
  async function prepare(i) { await render(i); await settle(); }
  const saved = new Map();
  const setStyle = (el, css) => { if (!saved.has(el)) saved.set(el, el.getAttribute('style')); el.style.cssText += ';' + css; };
  const restore = () => { for (const [el, s] of saved) { if (s === null) el.removeAttribute('style'); else el.setAttribute('style', s); } saved.clear(); };
  // 'below' = everything behind the video; 'above' = everything in front of it (transparent background); 'mask' = white where the
  // video shows (its exact window shape, antialiased the way the browser clips it); 'normal' = put everything back
  async function show(kind) {
    restore();
    const st = stageEl();
    const kids = [...st.children];
    const topEl = chain().at(-1) || frame;
    const zi = (el) => parseInt(getComputedStyle(el).zIndex, 10) || 0;
    const above = (k) => k !== topEl && (zi(k) > zi(topEl) || (zi(k) === zi(topEl) && kids.indexOf(k) > kids.indexOf(topEl)));
    const hide = (el) => setStyle(el, 'visibility:hidden !important');
    if (kind === 'normal') { frame.src = GIF_CLEAR; currentIdx = -1; return true; }
    if (kind === 'below') { hide(topEl); kids.filter(above).forEach(hide); }
    else if (kind === 'above') {
      hide(topEl);
      kids.filter((k) => k !== topEl && !above(k)).forEach(hide);
      for (const el of [st, document.documentElement, document.body]) setStyle(el, 'background:transparent !important');
    } else if (kind === 'mask') {
      kids.filter((k) => k !== topEl).forEach(hide);
      setStyle(st, 'background:#000 !important');
      frame.src = GIF_WHITE;
      try { await frame.decode(); } catch { /* 1x1 */ }
    } else if (kind === 'hiddenVideo') { hide(topEl); }
    await settle();
    return true;
  }
  return { probe, geometryAt, prepare, show };
})();

window.__runner = { ready: null, info: () => info, renderFrame, checkLayout, mode, violations: () => [...violations], hybrid: mode === 'export' ? hyb : null };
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
