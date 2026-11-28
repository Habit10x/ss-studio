// Rich-text allowlist sanitizer for hook / challenge HTML.
// Isomorphic (Node + browser runner), tokenizer based, no DOM, so the same rules apply on the server
// and inside the composition page (defence in depth).
//
// Allowed: <span> <b> <strong> <em> <br>, and on non-br tags only a style attribute restricted to
// safe colour / font properties. Everything else is removed. <script>, <style>, <iframe> etc. are
// dropped together with their contents (never shown as text). Unknown tags are unwrapped.

const MAX_LEN = 4000;
const ALLOWED_TAGS = new Set(['span', 'b', 'strong', 'em', 'br']);
const DROP_WITH_CONTENT = new Set(['script', 'style', 'iframe', 'object', 'embed', 'template', 'noscript', 'textarea', 'title', 'svg', 'math', 'link', 'meta', 'head', 'frame', 'frameset', 'audio', 'video', 'canvas']);

const SAFE_ENTITY = /^&(?:amp|lt|gt|quot|apos|nbsp|#\d{1,6}|#x[0-9a-fA-F]{1,6});/;

function escapeText(s) {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '&') out += SAFE_ENTITY.test(s.slice(i, i + 12)) ? '&' : '&amp;';
    else if (c === '<') out += '&lt;';
    else if (c === '>') out += '&gt;';
    else out += c;
  }
  return out;
}

const COLOR_HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const NUM = '\\d{1,3}(?:\\.\\d+)?%?';
const COLOR_FN = new RegExp(`^(?:rgb|rgba|hsl|hsla)\\(\\s*${NUM}\\s*(?:,\\s*|\\s+)${NUM}\\s*(?:,\\s*|\\s+)${NUM}\\s*(?:(?:,|/)\\s*(?:0|1|0?\\.\\d+|\\d{1,3}%))?\\s*\\)$`, 'i');
const COLOR_NAME = /^[a-z]{3,24}$/i;
export function isSafeColor(v) {
  return COLOR_HEX.test(v) || COLOR_FN.test(v) || (COLOR_NAME.test(v) && !/^(?:inherit|initial|unset|revert|expression|url)$/i.test(v));
}

function boundedLength(v, units, lo, hi) {
  const m = /^(\d{1,3}(?:\.\d+)?)([a-z%]+)$/i.exec(v);
  if (!m) return false;
  const unit = m[2].toLowerCase();
  const n = Number(m[1]);
  return units[unit] && n >= units[unit][0] && n <= units[unit][1];
}

const STYLE_RULES = {
  'color': (v) => isSafeColor(v),
  'background-color': (v) => isSafeColor(v),
  'font-weight': (v) => /^(?:normal|bold|bolder|lighter|[1-9]00)$/i.test(v),
  'font-style': (v) => /^(?:normal|italic|oblique)$/i.test(v),
  'font-size': (v) => boundedLength(v, { px: [8, 240], em: [0.5, 4], rem: [0.5, 4], '%': [50, 400] }),
  'letter-spacing': (v) => /^-?\d{1,2}(?:\.\d+)?(?:px|em)$/i.test(v) && Math.abs(parseFloat(v)) <= 20,
  'text-decoration': (v) => /^(?:none|underline|line-through|overline)(?: (?:none|underline|line-through|overline))*$/i.test(v),
  'text-transform': (v) => /^(?:none|uppercase|lowercase|capitalize)$/i.test(v),
  'font-family': (v) => /^[A-Za-z0-9 ,'"-]{1,80}$/.test(v),
};

export function sanitizeStyle(value) {
  const kept = [];
  for (const decl of String(value || '').split(';')) {
    const idx = decl.indexOf(':');
    if (idx < 0) continue;
    const prop = decl.slice(0, idx).trim().toLowerCase();
    let val = decl.slice(idx + 1).trim();
    if (/[\\<>@{}]|\/\*|url\s*\(|expression|javascript|!important/i.test(val)) continue;
    const rule = STYLE_RULES[prop];
    if (!rule || !rule(val)) continue;
    kept.push(`${prop}:${val.replace(/"/g, "'")}`);
  }
  return kept.join(';');
}

// Parses one tag starting at src[i] === '<'. Returns null when it is not a well formed tag.
function parseTag(src, i) {
  let j = i + 1;
  let closing = false;
  if (src[j] === '/') { closing = true; j++; }
  const m = /^[a-zA-Z][a-zA-Z0-9:-]*/.exec(src.slice(j, j + 40));
  if (!m) return null;
  const name = m[0].toLowerCase();
  j += m[0].length;
  const attrs = [];
  while (j < src.length) {
    while (j < src.length && /\s/.test(src[j])) j++;
    if (src[j] === '>') return { end: j + 1, closing, name, attrs, selfClosing: false };
    if (src[j] === '/' && src[j + 1] === '>') return { end: j + 2, closing, name, attrs, selfClosing: true };
    if (src[j] === '/') { j++; continue; }
    const am = /^[^\s"'<>/=]+/.exec(src.slice(j, j + 200));
    if (!am) { j++; continue; }
    const attrName = am[0].toLowerCase();
    j += am[0].length;
    while (j < src.length && /\s/.test(src[j])) j++;
    let val = '';
    if (src[j] === '=') {
      j++;
      while (j < src.length && /\s/.test(src[j])) j++;
      if (src[j] === '"' || src[j] === "'") {
        const e = src.indexOf(src[j], j + 1);
        if (e < 0) return null;
        val = src.slice(j + 1, e);
        j = e + 1;
      } else {
        const vm = /^[^\s>]+/.exec(src.slice(j, j + 400));
        val = vm ? vm[0] : '';
        j += val.length;
      }
    }
    attrs.push([attrName, val]);
  }
  return null;
}

/**
 * @param {string} input untrusted hook/challenge html
 * @returns {string} safe html using only the allowlist
 */
export function sanitizeRichText(input) {
  const src = String(input ?? '').slice(0, MAX_LEN);
  let out = '';
  const stack = [];
  let skipUntil = null;
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    const textEnd = lt < 0 ? src.length : lt;
    if (textEnd > i && !skipUntil) out += escapeText(src.slice(i, textEnd));
    if (lt < 0) break;
    if (src.startsWith('<!--', lt)) {
      const e = src.indexOf('-->', lt + 4);
      i = e < 0 ? src.length : e + 3;
      continue;
    }
    const tag = parseTag(src, lt);
    if (!tag) {
      if (!skipUntil) out += '&lt;';
      i = lt + 1;
      continue;
    }
    i = tag.end;
    if (skipUntil) {
      if (tag.closing && tag.name === skipUntil) skipUntil = null;
      continue;
    }
    if (DROP_WITH_CONTENT.has(tag.name)) {
      if (!tag.closing && !tag.selfClosing) skipUntil = tag.name;
      continue;
    }
    if (!ALLOWED_TAGS.has(tag.name)) continue; // unwrap: keep inner text
    if (tag.name === 'br') {
      if (!tag.closing) out += '<br>';
      continue;
    }
    if (tag.closing) {
      const idx = stack.lastIndexOf(tag.name);
      if (idx < 0) continue;
      while (stack.length > idx + 1) out += `</${stack.pop()}>`;
      out += `</${stack.pop()}>`;
      continue;
    }
    const styleAttr = tag.attrs.find(([n]) => n === 'style');
    const style = styleAttr ? sanitizeStyle(styleAttr[1]) : '';
    out += `<${tag.name}${style ? ` style="${style}"` : ''}>`;
    stack.push(tag.name);
  }
  while (stack.length) out += `</${stack.pop()}>`;
  return out;
}

/** Plain text of sanitized rich text, used for blank checks. */
export function richTextToPlain(input) {
  return sanitizeRichText(input)
    .replace(/<br>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

export function isBlankRichText(input) {
  return richTextToPlain(input).trim() === '';
}
