// Motion presets: small JSON files with Web Animations keyframes, stored in the shared library as assets of kind "motion".
//   { schemaVersion: 1, keyframes: [{ offset, opacity, transform, ... }], options: { duration, easing }, transformOrigin? }
// Templates use them through ctx.animate(el, id) / ctx.motion(id) (see composition/runner.js).
//
// validateMotion() is the gate every preset passes on import. parseAnimateCss() turns the @keyframes of Animate.css (read at
// import time from the package; it is not bundled in the repository) into presets.

const MOTION_PROPS = new Set(['offset', 'easing', 'opacity', 'transform', 'filter', 'clipPath', 'visibility', 'color', 'backgroundColor', 'borderRadius', 'scale', 'rotate', 'translate', 'letterSpacing', 'width', 'height', 'top', 'left', 'right', 'bottom', 'fontSize', 'boxShadow', 'textShadow', 'maxHeight']);
const SAFE_CSS_VALUE = /^[^;{}<>\\]{1,200}$/;
const UNSAFE_CSS = /url\s*\(|expression\s*\(|javascript:|@import|\/\*/i;
const safeCss = (v) => (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && SAFE_CSS_VALUE.test(v) && !UNSAFE_CSS.test(v));

/** @returns {{ preset: object } | { error: string }} */
export function validateMotion(text) {
  let j;
  try { j = JSON.parse(text); } catch { return { error: 'not valid JSON' }; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { error: 'must be a JSON object' };
  if (!Array.isArray(j.keyframes) || j.keyframes.length < 2 || j.keyframes.length > 40) return { error: 'keyframes must be a list of 2 to 40 frames' };
  let last = 0;
  const keyframes = [];
  for (const [n, f] of j.keyframes.entries()) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) return { error: `keyframe ${n} must be an object` };
    const out = {};
    for (const [k, v] of Object.entries(f)) {
      if (!MOTION_PROPS.has(k)) return { error: `keyframe ${n}: "${k}" is not an allowed animation property` };
      if (k === 'offset') { if (typeof v !== 'number' || v < last || v > 1) return { error: `keyframe ${n}: offset must rise from 0 to 1` }; last = v; }
      else if (!safeCss(v)) return { error: `keyframe ${n}: the value of "${k}" is not allowed` };
      out[k] = v;
    }
    keyframes.push(out);
  }
  const o = j.options && typeof j.options === 'object' ? j.options : {};
  const duration = o.duration === undefined ? 1000 : o.duration;
  if (typeof duration !== 'number' || !(duration >= 50 && duration <= 60000)) return { error: 'options.duration must be between 50 and 60000 ms' };
  const options = { duration };
  if (o.easing !== undefined) { if (typeof o.easing !== 'string' || !safeCss(o.easing)) return { error: 'options.easing is not allowed' }; options.easing = o.easing; }
  const preset = { schemaVersion: 1, keyframes, options };
  if (j.transformOrigin !== undefined) { if (typeof j.transformOrigin !== 'string' || !safeCss(j.transformOrigin) || j.transformOrigin.length > 60) return { error: 'transformOrigin is not allowed' }; preset.transformOrigin = j.transformOrigin; }
  return { preset };
}

// ---------------------------------------------------------------- Animate.css
const camel = (p) => p.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const SPECIALS = new Set(['jackInTheBox', 'roll', 'hinge']);
const words = (name) => name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(' ');

/** Body of every `@keyframes name { ... }` in a stylesheet, by brace matching. */
function keyframeBlocks(css) {
  const out = new Map();
  const re = /@keyframes\s+([A-Za-z0-9_-]+)\s*\{/g;
  let m;
  while ((m = re.exec(css))) {
    let depth = 1; let i = re.lastIndex;
    while (i < css.length && depth) { const c = css[i++]; if (c === '{') depth++; else if (c === '}') depth--; }
    out.set(m[1], css.slice(re.lastIndex, i - 1));
    re.lastIndex = i;
  }
  return out;
}

function parseFrames(body) {
  const byOffset = new Map();
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(body))) {
    const decls = {};
    for (const d of m[2].split(';')) {
      const k = d.indexOf(':');
      if (k < 0) continue;
      const prop = d.slice(0, k).trim();
      const value = d.slice(k + 1).replace(/!important/i, '').trim();
      if (!prop || !value || prop.startsWith('-webkit-') || prop.startsWith('-moz-')) continue;
      const key = prop === 'animation-timing-function' ? 'easing' : camel(prop);
      if (MOTION_PROPS.has(key) && key !== 'offset') decls[key] = value;
    }
    for (const sel of m[1].split(',')) {
      const s = sel.trim().toLowerCase();
      const offset = s === 'from' ? 0 : s === 'to' ? 1 : /^[\d.]+%$/.test(s) ? parseFloat(s) / 100 : NaN;
      if (Number.isFinite(offset)) byOffset.set(offset, { ...(byOffset.get(offset) || {}), ...decls });
    }
  }
  return [...byOffset.entries()].sort((a, b) => a[0] - b[0]).map(([offset, d]) => ({ offset, ...d }));
}

/** @returns {{ name, keyframes, options, transformOrigin?, label, direction, family }[]} one per `.animate__x` class that names a keyframes block */
export function parseAnimateCss(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const blocks = keyframeBlocks(clean);
  const out = [];
  const classRe = /\.animate__([A-Za-z0-9]+)\s*\{([^{}]*)\}/g;
  let m;
  while ((m = classRe.exec(clean))) {
    const body = m[2];
    const nm = /(?:^|[;\s])animation-name:\s*([A-Za-z0-9_-]+)/.exec(body);
    if (!nm || nm[1] !== m[1] || !blocks.has(nm[1]) || out.some((p) => p.name === nm[1])) continue;
    const keyframes = parseFrames(blocks.get(nm[1]));
    if (keyframes.length < 2) continue;
    const mult = /animation-duration:\s*calc\(\s*(?:1s|var\(--animate-duration\))\s*\*\s*([\d.]+)\s*\)/.exec(body);
    const easing = /(?:^|[;\s])animation-timing-function:\s*([^;]+);/.exec(body);
    const origin = /(?:^|[;\s])transform-origin:\s*([^;]+);/.exec(body);
    const parts = words(m[1]);
    const dirIdx = parts.findIndex((w) => w === 'In' || w === 'Out');
    const direction = dirIdx < 0 ? 'attention' : parts[dirIdx] === 'In' ? 'in' : 'out';
    out.push({
      name: m[1], keyframes, options: { duration: Math.round(1000 * (mult ? Number(mult[1]) : 1)), ...(easing ? { easing: easing[1].trim() } : {}) },
      ...(origin ? { transformOrigin: origin[1].trim() } : {}),
      label: parts.join(' ').toLowerCase().replace(/^./, (c) => c.toUpperCase()), direction,
      family: SPECIALS.has(m[1].replace(/(In|Out)$/, '')) || m[1] === 'hinge' ? 'special' : dirIdx < 0 ? 'attention' : parts.slice(0, dirIdx).join('').toLowerCase(),
    });
  }
  return out;
}
