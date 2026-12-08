// Template config validation and parameter resolution. Isomorphic: the server enforces it, the browser
// uses the same code to generate controls and show effective settings.
//
// Resolution order (last edit wins, visibly):
//   template defaults  <  standard param columns / UI controls  <  overrides_json / advanced JSON edits
//
// Only keys declared in editableParameters (plus the reserved engine params below) may be overridden.
// Keys that exist only in `defaults` are template-internal.
import { sanitizeRichText, isBlankRichText } from './sanitize.js';

export const PARAM_TYPES = ['number', 'range', 'select', 'checkbox', 'text', 'color', 'asset', 'font'];
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,40}$/;
const HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const ASSET_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
const ASSET_KINDS = ['music', 'sfx', 'image', 'font', 'motion'];
// a font family from the shared library (it ends up inside a CSS font-family, so nothing but letters, digits, spaces and a few marks)
const FONT_FAMILY_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._+-]{0,79}$/u;

/** Engine params every template honours. The job form sets them through dedicated fields. */
export const RESERVED = {
  musicId: { key: 'musicId', label: 'Background music', type: 'asset', assetKind: 'music', default: null },
  sfxId: { key: 'sfxId', label: 'Sound effect', type: 'asset', assetKind: 'sfx', default: null },
  originalVolume: { key: 'originalVolume', label: 'Original volume', type: 'number', min: 0, max: 1, step: 0.05, default: 1 },
  musicVolume: { key: 'musicVolume', label: 'Music volume', type: 'number', min: 0, max: 1, step: 0.05, default: 0.15 },
};

const COMMON_RANGES = {
  revealTime: [0, 600], transitionDuration: [0, 10], shrinkPercent: [0, 90], videoY: [-1920, 1920],
  challengeTop: [-500, 1920], cornerRadius: [0, 500], ctaDuration: [0, 30], originalVolume: [0, 1], musicVolume: [0, 1],
};

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isPrimitive = (v) => v === null || ['number', 'string', 'boolean'].includes(typeof v);
const round3 = (n) => Math.round(n * 1000) / 1000;

const ok = (value) => ({ ok: true, value });
const bad = (error) => ({ ok: false, error });

/** Coerces and validates one raw value (string from CSV/UI or JSON value) against a param spec. */
export function coerceValue(spec, raw) {
  switch (spec.type) {
    case 'number':
    case 'range': {
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw.trim()) : NaN;
      if (!Number.isFinite(n)) return bad('must be a finite number');
      if (spec.min != null && n < spec.min) return bad(`must be >= ${spec.min}`);
      if (spec.max != null && n > spec.max) return bad(`must be <= ${spec.max}`);
      return ok(n);
    }
    case 'select': {
      const v = typeof raw === 'number' ? String(raw) : raw;
      return typeof v === 'string' && spec.options?.includes(v) ? ok(v) : bad(`must be one of: ${(spec.options || []).join(', ')}`);
    }
    case 'checkbox': {
      if (typeof raw === 'boolean') return ok(raw);
      const s = String(raw).trim().toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(s)) return ok(true);
      if (['false', '0', 'no', 'off'].includes(s)) return ok(false);
      return bad('must be true or false');
    }
    case 'text': {
      const v = typeof raw === 'number' ? String(raw) : raw;
      if (typeof v !== 'string') return bad('must be text');
      if (v.length > (spec.maxLength ?? 200)) return bad(`must be at most ${spec.maxLength ?? 200} characters`);
      return ok(v);
    }
    case 'color':
      return typeof raw === 'string' && HEX_RE.test(raw.trim()) ? ok(raw.trim().toLowerCase()) : bad('must be a hex colour like #ffda45');
    case 'asset': {
      if (raw === null || (typeof raw === 'string' && raw.trim().toUpperCase() === 'NONE')) return ok(null);
      return typeof raw === 'string' && ASSET_ID_RE.test(raw.trim()) ? ok(raw.trim()) : bad('must be an asset id or NONE');
    }
    case 'font': {
      const v = typeof raw === 'string' ? raw.trim() : '';
      return FONT_FAMILY_RE.test(v) ? ok(v) : bad('must be a font family name from the shared library');
    }
    default:
      return bad(`unsupported parameter type "${spec.type}"`);
  }
}

/** Validates (and normalises) a template config.json. Never throws. */
export function validateConfig(input) {
  const errors = [];
  const warnings = [];
  const err = (field, message) => errors.push({ code: 'INVALID_CONFIG', field, message });
  const warn = (field, message) => warnings.push({ code: 'CONFIG_WARNING', field, message });

  let cfg = input;
  if (typeof input === 'string') {
    try { cfg = JSON.parse(input); } catch (e) { return { ok: false, errors: [{ code: 'INVALID_JSON', field: 'config', message: `config.json is not valid JSON: ${e.message}` }], warnings, config: null }; }
  }
  if (!isPlainObject(cfg)) return { ok: false, errors: [{ code: 'INVALID_CONFIG', field: 'config', message: 'config.json must be a JSON object' }], warnings, config: null };

  if (cfg.schemaVersion !== 1) err('schemaVersion', 'schemaVersion must be 1');
  if (typeof cfg.name !== 'string' || !cfg.name.trim()) err('name', 'name is required');
  else if (cfg.name.length > 80) err('name', 'name must be at most 80 characters');
  if (!isPlainObject(cfg.defaults)) err('defaults', 'defaults must be an object');
  if (!Array.isArray(cfg.editableParameters)) err('editableParameters', 'editableParameters must be an array');
  for (const k of ['requiredAssets', 'optionalAssets', 'fonts']) {
    if (cfg[k] != null && (!Array.isArray(cfg[k]) || cfg[k].some((x) => typeof x !== 'string'))) err(k, `${k} must be an array of strings`);
  }
  if (cfg.layoutChecks != null && (!Array.isArray(cfg.layoutChecks) || cfg.layoutChecks.some((c) => !isPlainObject(c) || typeof c.a !== 'string' || typeof c.b !== 'string'))) {
    err('layoutChecks', 'layoutChecks must be an array of { a, b, label?, at? } with CSS selectors');
  }
  if (errors.length) return { ok: false, errors, warnings, config: null };

  const defaults = {};
  for (const [k, v] of Object.entries(cfg.defaults)) {
    if (!KEY_RE.test(k)) err(`defaults.${k}`, `"${k}" is not a valid parameter key`);
    else if (!isPrimitive(v)) err(`defaults.${k}`, 'defaults may only contain numbers, strings, booleans or null (no code, objects or arrays)');
    else if (typeof v === 'number' && !Number.isFinite(v)) err(`defaults.${k}`, 'must be finite');
    else defaults[k] = v;
  }
  for (const [k, [lo, hi]] of Object.entries(COMMON_RANGES)) {
    if (k in defaults && (typeof defaults[k] !== 'number' || defaults[k] < lo || defaults[k] > hi)) err(`defaults.${k}`, `must be a number between ${lo} and ${hi}`);
  }

  const seen = new Set();
  const editable = [];
  cfg.editableParameters.forEach((p, n) => {
    const f = (s) => `editableParameters[${n}]${s ? '.' + s : ''}`;
    if (!isPlainObject(p)) return err(f(), 'must be an object');
    if (typeof p.key !== 'string' || !KEY_RE.test(p.key)) return err(f('key'), 'key must be a valid identifier');
    if (seen.has(p.key)) return err(f('key'), `duplicate key "${p.key}"`);
    seen.add(p.key);
    if (typeof p.label !== 'string' || !p.label.trim()) err(f('label'), 'label is required');
    if (!PARAM_TYPES.includes(p.type)) return err(f('type'), `type must be one of ${PARAM_TYPES.join(', ')}`);
    const spec = { key: p.key, label: p.label, type: p.type };
    if (p.unit != null) { if (typeof p.unit === 'string' && p.unit.length <= 8) spec.unit = p.unit; else err(f('unit'), 'unit must be a short string'); }
    if (p.type === 'number' || p.type === 'range') {
      for (const k of ['min', 'max', 'step']) {
        if (p[k] != null) { if (Number.isFinite(p[k])) spec[k] = p[k]; else err(f(k), `${k} must be a finite number`); }
      }
      if (p.type === 'range' && (spec.min == null || spec.max == null)) err(f(), 'range parameters need min and max');
      if (spec.min != null && spec.max != null && spec.min > spec.max) err(f(), 'min must be <= max');
      if (spec.step != null && spec.step <= 0) err(f('step'), 'step must be > 0');
    }
    if (p.type === 'select') {
      if (!Array.isArray(p.options) || !p.options.length || p.options.some((o) => typeof o !== 'string') || new Set(p.options).size !== p.options.length) err(f('options'), 'options must be a non-empty array of unique strings');
      else spec.options = p.options;
    }
    if (p.type === 'text' && p.maxLength != null) { if (Number.isInteger(p.maxLength) && p.maxLength > 0 && p.maxLength <= 2000) spec.maxLength = p.maxLength; else err(f('maxLength'), 'maxLength must be an integer 1..2000'); }
    if (p.type === 'asset') {
      if (p.assetKind != null && !ASSET_KINDS.includes(p.assetKind)) err(f('assetKind'), `assetKind must be one of ${ASSET_KINDS.join(', ')}`);
      else spec.assetKind = p.assetKind || 'music';
    }
    // default: param.default and defaults[key] must agree when both exist
    const hasDef = Object.hasOwn(defaults, p.key);
    const hasParamDef = p.default !== undefined;
    if (hasDef && hasParamDef && defaults[p.key] !== p.default) err(f('default'), `default (${JSON.stringify(p.default)}) disagrees with defaults.${p.key} (${JSON.stringify(defaults[p.key])})`);
    const def = hasDef ? defaults[p.key] : hasParamDef ? p.default : undefined;
    if (def === undefined) return err(f('default'), 'a default value is required (in defaults or as default)');
    const chk = coerceValue(spec, def);
    if (!chk.ok) err(f('default'), `invalid default: ${chk.error}`);
    else {
      spec.default = chk.value;
      defaults[p.key] = chk.value;
    }
    editable.push(spec);
  });

  if (errors.length) return { ok: false, errors, warnings, config: null };

  for (const k of Object.keys(RESERVED)) {
    if (Object.hasOwn(defaults, k)) {
      const r = coerceValue(RESERVED[k], defaults[k]);
      if (!r.ok) err(`defaults.${k}`, r.error);
    }
  }
  if (errors.length) return { ok: false, errors, warnings, config: null };

  const config = {
    id: typeof cfg.id === 'string' ? cfg.id : undefined,
    name: cfg.name.trim(),
    schemaVersion: 1,
    defaults,
    editableParameters: editable,
    requiredAssets: cfg.requiredAssets || [],
    optionalAssets: cfg.optionalAssets || [],
    fonts: cfg.fonts || [],
    layoutChecks: cfg.layoutChecks || [],
  };
  const known = new Set([...Object.keys(defaults)]);
  for (const k of Object.keys(cfg)) {
    if (!['id', 'name', 'schemaVersion', 'defaults', 'editableParameters', 'requiredAssets', 'optionalAssets', 'fonts', 'layoutChecks'].includes(k)) warn(k, `unknown config field "${k}" is ignored`);
  }
  void known;
  return { ok: true, errors, warnings, config };
}

/** Map key -> spec for everything a job may override. Declared editable params win over reserved ones. */
export function overridableSpecs(config) {
  const specs = Object.create(null);
  for (const [k, v] of Object.entries(RESERVED)) specs[k] = v;
  for (const p of config.editableParameters) specs[p.key] = p;
  return specs;
}

/**
 * @param config normalised config (validateConfig(...).config)
 * @param layers  [{ name: 'column'|'override'|'ui', values: {key: raw} }] lowest precedence first
 * @returns {{params, sources, errors, warnings}} `sources[key]` is the layer name that set it
 */
export function resolveParams(config, layers) {
  const specs = overridableSpecs(config);
  const params = { ...config.defaults };
  const sources = Object.fromEntries(Object.keys(params).map((k) => [k, 'default']));
  const errors = [];
  const warnings = [];
  for (const layer of layers) {
    const values = layer?.values;
    if (!isPlainObject(values)) continue;
    for (const [key, raw] of Object.entries(values)) {
      if (raw === undefined || (typeof raw === 'string' && raw.trim() === '')) continue; // blank inherits
      if (!Object.hasOwn(specs, key)) {
        errors.push({ code: 'UNKNOWN_PARAM', field: `params.${key}`, message: `Unknown parameter "${key}": it is not declared as editable by this template` });
        continue;
      }
      const spec = specs[key];
      if (raw === null && spec.type !== 'asset') {
        errors.push({ code: 'INVALID_VALUE', field: `params.${key}`, message: `${spec.label || key}: null is not allowed (leave blank to inherit the default)` });
        continue;
      }
      const r = coerceValue(spec, raw);
      if (!r.ok) {
        errors.push({ code: 'INVALID_VALUE', field: `params.${key}`, message: `${spec.label || key}: ${r.error}` });
        continue;
      }
      params[key] = r.value;
      sources[key] = layer.name;
    }
  }
  return { params, sources, errors, warnings };
}

/** Short-video policy: revealTime is clamped to max(0, duration - transitionDuration) and reported. */
export function applySourcePolicy(params, source) {
  const out = { ...params };
  const adjustments = [];
  if (Number.isFinite(out.revealTime) && Number.isFinite(source?.duration)) {
    const td = Number.isFinite(out.transitionDuration) ? out.transitionDuration : 0;
    const max = round3(Math.max(0, source.duration - td));
    if (out.revealTime > max + 1e-9) {
      adjustments.push({ key: 'revealTime', from: out.revealTime, to: max, reason: `the source is only ${round3(source.duration)}s long, so the reveal must leave room for the ${td}s transition` });
      out.revealTime = max;
    }
  }
  return { params: out, adjustments };
}

/**
 * After a config change keep every compatible value, reset invalid ones to the new default and report
 * fields that no longer exist.
 */
export function reconcileParams(oldParams, newConfig) {
  const specs = overridableSpecs(newConfig);
  const params = { ...newConfig.defaults };
  const dropped = [];
  const reset = [];
  for (const [k, v] of Object.entries(oldParams || {})) {
    if (!Object.hasOwn(specs, k)) { if (!(k in newConfig.defaults)) dropped.push(k); continue; }
    const r = coerceValue(specs[k], v);
    if (r.ok) params[k] = r.value; else reset.push(k);
  }
  return { params, dropped, reset };
}

/** Validates and sanitises the text inputs of a job. */
export function validateInputs(raw) {
  const errors = [];
  const warnings = [];
  const number = String(raw?.number ?? '').trim();
  if (number.length > 16) errors.push({ code: 'INVALID_VALUE', field: 'number', message: 'Challenge number must be at most 16 characters' });
  if (!number) warnings.push({ code: 'NUMBER_BLANK', field: 'number', message: 'Challenge number is blank; the template will print an empty number' });
  const hookIn = String(raw?.hookHtml ?? '');
  const challengeIn = String(raw?.challengeHtml ?? '');
  if (hookIn.length > 600) errors.push({ code: 'INVALID_VALUE', field: 'hookHtml', message: 'Hook is too long (max 600 characters)' });
  if (challengeIn.length > 1000) errors.push({ code: 'INVALID_VALUE', field: 'challengeHtml', message: 'Challenge text is too long (max 1000 characters)' });
  if (isBlankRichText(challengeIn)) errors.push({ code: 'CHALLENGE_REQUIRED', field: 'challengeHtml', message: 'Challenge text is required' });
  const hookHtml = isBlankRichText(hookIn) ? '' : sanitizeRichText(hookIn);
  const challengeHtml = sanitizeRichText(challengeIn);
  if (hookIn.trim() && hookHtml !== hookIn.trim()) warnings.push({ code: 'HTML_SANITIZED', field: 'hookHtml', message: 'Hook markup was cleaned (only span, b, strong, em, br and safe colour/font styles are allowed)' });
  if (challengeIn.trim() && challengeHtml !== challengeIn.trim()) warnings.push({ code: 'HTML_SANITIZED', field: 'challengeHtml', message: 'Challenge markup was cleaned (only span, b, strong, em, br and safe colour/font styles are allowed)' });
  return { inputs: { number, hookHtml, challengeHtml }, errors, warnings };
}
