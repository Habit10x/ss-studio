// Template linting / compile checks and the shared "prepare a render" step (config + inputs + params).
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { validateConfig, validateInputs, resolveParams, applySourcePolicy } from '../shared/params.js';
import { cropInfo } from './ffmpeg.js';

const REQUIRED_EXPORTS = ['setup', 'renderAt', 'getDuration', 'getAudioEvents'];
const OPTIONAL_EXPORTS = ['getSourceSegments', 'getCheckpoints'];

const BANNED_JS = [
  [/\bDate\s*\.\s*now\b|\bnew\s+Date\b|\bperformance\s*\.\s*now\b/, 'wall-clock time (Date, performance.now) is not allowed; use the t argument'],
  [/\bMath\s*\.\s*random\b|\bcrypto\s*\.\s*getRandomValues\b/, 'random values are not allowed; renders must be deterministic'],
  [/\b(?:setTimeout|setInterval|setImmediate)\b/, 'timers are not allowed in a template'],
  [/\b(?:requestAnimationFrame|cancelAnimationFrame|requestIdleCallback)\b/, 'requestAnimationFrame is not allowed; the engine owns frame timing'],
  [/\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|\bsendBeacon\b|\bimportScripts\b|\bserviceWorker\b/, 'network access is not allowed'],
  [/\bimport\s*\(/, 'dynamic import() is not allowed'],
  [/\brequire\s*\(|\bprocess\s*\.\s*(?:env|exit|cwd|binding)|\bchild_process\b|\bglobalThis\s*\.\s*process\b/, 'Node APIs are not available'],
  [/\beval\s*\(|\bnew\s+Function\b|(?<![\w.])Function\s*\(/, 'eval / the Function constructor are not allowed'],
  [/\bdocument\s*\.\s*cookie\b|\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b/, 'cookies and browser storage are not allowed'],
  [/\bwindow\s*\.\s*(?:parent|top|opener)\b|\bparent\s*\.\s*postMessage\b|(?<![\w.])top\s*\.\s*(?:location|document)/, 'reaching the host page is not allowed'],
  [/\.\s*play\s*\(\s*\)|\bautoplay\s*:\s*true\b/, 'uncontrolled autoplay is not allowed: pause animations and seek them explicitly'],
];

/** Removes // and block comments, leaving strings intact, so banned words in comments do not trigger. */
export function stripComments(src) {
  let out = '';
  for (let i = 0; i < src.length;) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === '/' && n === '*') {
      const e = src.indexOf('*/', i + 2);
      const chunk = src.slice(i, e < 0 ? src.length : e + 2);
      out += chunk.replace(/[^\n]/g, ' ');
      i = e < 0 ? src.length : e + 2;
    } else { out += c; i++; }
  }
  return out;
}

const lineOf = (src, index) => src.slice(0, index).split('\n').length;

async function syntaxCheck(js) {
  const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'ss-lint-')), 'template.mjs');
  await fs.writeFile(file, js);
  try {
    return await new Promise((resolve) => {
      const p = spawn(process.execPath, ['--check', file], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
      let err = '';
      p.stderr.on('data', (d) => { err += d; });
      p.on('close', (code) => {
        if (code === 0) return resolve(null);
        const lines = err.split('\n').map((l) => l.trim()).filter(Boolean);
        const loc = /template\.mjs:(\d+)/.exec(err);
        const msg = lines.find((l) => /Error:/.test(l)) || lines[lines.length - 1] || 'syntax error';
        resolve({ line: loc ? Number(loc[1]) : undefined, message: msg });
      });
      p.on('error', () => resolve(null));
    });
  } finally { await fs.rm(path.dirname(file), { recursive: true, force: true }); }
}

const GENERIC_FONTS = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-sans-serif', 'ui-serif', 'ui-monospace', 'inherit', 'initial', 'unset']);
const SYSTEM_FONTS = new Set(['arial', 'helvetica', 'times new roman', 'courier new', 'georgia', 'verdana', 'tahoma', 'trebuchet ms', 'segoe ui', 'impact']);

/**
 * Lints a template { html, css, js, config }. `knownFonts` = font families present in the library registry.
 * Errors block publish and render; warnings are shown but do not.
 */
export async function lintTemplate(t, { knownFonts = [] } = {}) {
  const errors = [];
  const warnings = [];
  const err = (field, message, line) => errors.push({ code: 'LINT', field, message, line });
  const warn = (field, message, line) => warnings.push({ code: 'LINT_WARNING', field, message, line });
  const files = { html: t.html, css: t.css, js: t.js };
  for (const [k, v] of Object.entries(files)) {
    if (typeof v !== 'string') err(k, `${k} must be a string`);
    else if (v.length > 400_000) err(k, `${k} is too large`);
  }
  const cfgRes = validateConfig(t.config);
  for (const e of cfgRes.errors) errors.push({ ...e, field: 'config' });
  for (const w of cfgRes.warnings) warnings.push({ ...w, field: 'config' });
  if (errors.some((e) => ['html', 'css', 'js'].includes(e.field))) return { ok: false, errors, warnings, config: cfgRes.config };

  // ---- JS
  if (!t.js.trim()) err('js', 'template.js is empty');
  else {
    const syn = await syntaxCheck(t.js);
    if (syn) err('js', `Syntax error: ${syn.message}`, syn.line);
    const code = stripComments(t.js);
    for (const [re, msg] of BANNED_JS) {
      const m = re.exec(code);
      if (m) err('js', msg, lineOf(code, m.index));
    }
    for (const m of code.matchAll(/^\s*import\s+(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/gm)) {
      if (m[1] !== 'animejs') err('js', `Only "animejs" may be imported (found "${m[1]}")`, lineOf(code, m.index));
    }
    for (const name of REQUIRED_EXPORTS) {
      const re = new RegExp(`export\\s+(?:async\\s+)?function\\s*\\*?\\s*${name}\\b|export\\s+(?:const|let|var)\\s+${name}\\b|export\\s*\\{[^}]*\\b${name}\\b[^}]*\\}`);
      if (!re.test(code)) err('js', `template.js must export ${name}(...)`);
    }
    for (const name of OPTIONAL_EXPORTS) {
      void name;
    }
  }

  // ---- HTML
  const html = t.html;
  let m;
  if ((m = /<\s*script\b/i.exec(html))) err('html', '<script> is not allowed in template.html', lineOf(html, m.index));
  if ((m = /\son[a-z]+\s*=/i.exec(html))) err('html', 'inline event handlers (onclick=...) are not allowed', lineOf(html, m.index));
  if ((m = /javascript\s*:/i.exec(html))) err('html', 'javascript: URLs are not allowed', lineOf(html, m.index));
  if ((m = /<\s*(?:iframe|object|embed|link|meta|base|form|frame)\b/i.exec(html))) err('html', `<${/[a-z]+/i.exec(m[0].slice(1))[0]}> is not allowed in template.html`, lineOf(html, m.index));
  if ((m = /\b(?:src|href|action|poster|srcset|xlink:href)\s*=\s*["']?\s*(?:https?:)?\/\//i.exec(html))) err('html', 'external URLs are not allowed; use ctx.assetUrl(id) with a library asset', lineOf(html, m.index));
  if ((m = /url\(\s*["']?\s*(?:https?:)?\/\//i.exec(html))) err('html', 'external URLs are not allowed in inline styles', lineOf(html, m.index));

  // ---- CSS
  const css = t.css;
  if ((m = /@import\b/i.exec(css))) err('css', '@import is not allowed; register fonts in the library instead', lineOf(css, m.index));
  if ((m = /url\(\s*["']?\s*(?:https?:)?\/\//i.exec(css))) err('css', 'external URLs are not allowed in CSS', lineOf(css, m.index));
  if ((m = /expression\s*\(|-moz-binding|behavior\s*:/i.exec(css))) err('css', 'unsafe CSS construct', lineOf(css, m.index));
  for (const um of css.matchAll(/url\(\s*["']?(?!data:)([^)"']+)/gi)) warn('css', `url(${um[1]}) will not resolve: use a registered font or ctx.assetUrl(id) in JS`, lineOf(css, um.index));
  if ((m = /object-fit\s*:\s*fill/i.exec(css))) warn('css', 'object-fit: fill stretches the video; use cover or contain', lineOf(css, m.index));
  const known = new Set(knownFonts.map((f) => f.toLowerCase()));
  const seen = new Set();
  for (const fm of css.matchAll(/font-family\s*:\s*([^;}{]+)/gi)) {
    const families = fm[1].split(',').map((f) => f.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    const first = families[0];
    if (!first || seen.has(first.toLowerCase())) continue;
    seen.add(first.toLowerCase());
    const lower = first.toLowerCase();
    if (GENERIC_FONTS.has(lower) || known.has(lower)) continue;
    const fallback = families.find((f) => known.has(f.toLowerCase()) || GENERIC_FONTS.has(f.toLowerCase()) || SYSTEM_FONTS.has(f.toLowerCase()));
    warn('css', SYSTEM_FONTS.has(lower)
      ? `"${first}" is a system font; it may look different on another machine. Import a font into the library for repeatable renders`
      : `Font "${first}" is not in the font registry, so the render falls back to ${fallback ? `"${fallback}"` : 'the browser default'}. Import it from the Fonts tab`, lineOf(css, fm.index));
  }
  return { ok: errors.length === 0, errors, warnings, config: cfgRes.config };
}

/**
 * Validates everything needed to render and resolves the parameters.
 * @param layers [{name, values}] lowest precedence first
 */
export async function prepareRender({ template, inputs, layers = [], sourceMeta, knownFonts = [] }) {
  const errors = [];
  const warnings = [];
  const lint = await lintTemplate(template, { knownFonts });
  errors.push(...lint.errors);
  warnings.push(...lint.warnings);
  const ins = validateInputs(inputs);
  errors.push(...ins.errors);
  warnings.push(...ins.warnings);
  if (!lint.config) return { ok: false, errors, warnings, config: null };
  const rp = resolveParams(lint.config, layers);
  errors.push(...rp.errors);
  const pol = applySourcePolicy(rp.params, sourceMeta);
  for (const a of pol.adjustments) warnings.push({ code: 'PARAM_ADJUSTED', field: `params.${a.key}`, message: `${a.key} changed from ${a.from} to ${a.to}: ${a.reason}` });
  if (sourceMeta?.width) {
    const c = cropInfo(sourceMeta);
    if (c.visibleFraction < 0.8) warnings.push({ code: 'CROP', field: 'source', message: `This ${sourceMeta.width}x${sourceMeta.height} source is covered into 9:16, so about ${Math.round((1 - c.visibleFraction) * 100)}% of the picture is cropped. Check the framing before publishing.` });
  }
  return { ok: errors.length === 0, errors, warnings, config: lint.config, params: pol.params, sources: rp.sources, adjustments: pol.adjustments, inputs: ins.inputs };
}
