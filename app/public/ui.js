// Tiny DOM helpers. Everything user supplied goes in through textContent / DOM nodes, never innerHTML.
export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value') el.value = v;
    else if (['checked', 'disabled', 'readOnly', 'selected', 'multiple'].includes(k)) el[k] = !!v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
export const $ = (sel, root = document) => root.querySelector(sel);
export const clear = (el) => { el.replaceChildren(); return el; };

export function toast(msg, kind = 'info', ms = 4500) {
  const t = h('div', { class: `toast ${kind === 'error' ? 'bad' : kind === 'success' ? 'ok' : ''}`, text: msg });
  document.getElementById('toasts').append(t);
  setTimeout(() => t.remove(), kind === 'error' ? ms * 2 : ms);
}
export const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
export const fmtTime = (s) => `${(Number(s) || 0).toFixed(1)}s`;
export function fmtBytes(n) {
  if (!Number.isFinite(n)) return '?';
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}
export async function copyText(text, what = 'Copied') {
  try { await navigator.clipboard.writeText(text); toast(`${what} to clipboard`, 'success', 2000); } catch { toast('Could not copy: select the text and press Ctrl+C', 'error'); }
}
export const pill = (text, cls = '') => h('span', { class: `pill ${cls}`, text });
export const stateClass = (s) => ({ completed: '', failed: 'bad', cancelled: 'gray', rendering: 'info', queued: 'info', draft: 'draft', ready: 'draft', invalid: 'bad' }[s] ?? 'gray');

/** Renders problems [{message, field?, line?}] as a list inside a note. */
export function problemList(items, kind = 'bad', title) {
  if (!items?.length) return null;
  return h('div', { class: `note ${kind}` }, title ? h('b', { text: title }) : null,
    h('ul', {}, items.map((e) => h('li', { text: `${e.field && !/^(html|css|js|config)$/.test(e.field) ? `${e.field}: ` : ''}${e.field && /^(html|css|js|config)$/.test(e.field) ? `[${e.field}${e.line ? ` line ${e.line}` : ''}] ` : ''}${e.message}` }))));
}

export function download(name, text, type = 'text/plain') {
  const a = h('a', { href: URL.createObjectURL(new Blob([text], { type })), download: name });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
