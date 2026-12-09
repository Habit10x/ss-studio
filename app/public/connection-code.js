// A connection code is what the website gives you to connect a computer: "ssc1." + base64url(JSON) holding the
// Studio's address, a one-time pairing secret, the computer's name and an id. It is NOT the permanent token: setup
// exchanges it once for that token. Shared by the website (encode) and the helper (decode); no DOM, no Node-only APIs.
export const CODE_PREFIX = 'ssc1.';

const toB64Url = (bytes) => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, ''); };
const fromB64Url = (t) => { const p = t.replaceAll('-', '+').replaceAll('_', '/'); return Uint8Array.from(atob(p + '='.repeat((4 - (p.length % 4)) % 4)), (c) => c.charCodeAt(0)); };

export function encodeCode({ url, secret, name, id }) {
  return CODE_PREFIX + toB64Url(new TextEncoder().encode(JSON.stringify({ u: url, s: secret, n: name, i: id })));
}

/** Returns { url, secret, name, id } or throws an Error with a message fit to show a person. */
export function decodeCode(code) {
  const bad = () => new Error('That is not a valid connection code. Copy it again from the Studio website (Render locally > Connect this computer).');
  const text = String(code || '').trim();
  if (!text.startsWith(CODE_PREFIX) || text.length > 2000) throw bad();
  let j;
  try { j = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fromB64Url(text.slice(CODE_PREFIX.length)))); } catch { throw bad(); }
  let url;
  try { url = new URL(String(j.u)); } catch { throw bad(); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw bad();
  if (typeof j.s !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(j.s)) throw bad();
  return { url: url.origin, secret: j.s, name: typeof j.n === 'string' ? j.n.slice(0, 60) : '', id: typeof j.i === 'string' ? j.i.slice(0, 64) : '' };
}
