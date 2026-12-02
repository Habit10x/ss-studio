// Optional shared-password login for hosted deployments. Disabled unless STUDIO_PASSWORD is set.
//
// * Sessions are stateless signed cookies: "<expiry>.<nonce>.<hmac>". The signing key is derived from a random
//   secret stored in the data folder AND a hash of the password, so changing the password signs everyone out.
// * The cookie is HttpOnly, SameSite=Strict (and Secure when served over https).
// * Failed logins are slowed down and rate limited per client address.
// * Logout clears the cookie. Because sessions are stateless, a stolen cookie stays valid until it expires
//   (default 12 hours) unless the password is changed. This is documented in docs/DEPLOY.md.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AUTH, DIRS } from './config.js';
import * as users from './users.js';

export const accountsEnabled = () => AUTH.accounts;
export const authEnabled = () => AUTH.accounts || !!AUTH.password;
/** 'users' (a username and password each), 'shared' (one Studio password) or 'none' (no login: this computer only). */
export const authMode = () => (AUTH.accounts ? 'users' : AUTH.password ? 'shared' : 'none');
const COOKIE = 'ss_session';
const sha = (s) => crypto.createHash('sha256').update(s).digest();
let key = null;

export async function initAuth() {
  if (!authEnabled()) return;
  if (!AUTH.accounts && AUTH.password.length < 8) throw new Error('STUDIO_PASSWORD must be at least 8 characters');
  const file = path.join(DIRS.data, '.session-secret');
  let secret;
  try { secret = (await fs.readFile(file, 'utf8')).trim(); } catch { /* first run */ }
  if (!secret || secret.length < 32) {
    secret = crypto.randomBytes(32).toString('hex');
    await fs.mkdir(DIRS.data, { recursive: true });
    await fs.writeFile(file, secret, { mode: 0o600 });
  }
  if (AUTH.accounts) {
    // accounts: sessions end through each user's epoch (password change, disabled), not through a shared password
    key = crypto.createHmac('sha256', secret).update('accounts').digest();
    await users.initUsers({ adminUser: AUTH.adminUser, adminPassword: AUTH.adminPassword, resetAdminPassword: AUTH.resetAdminPassword });
  } else key = crypto.createHmac('sha256', secret).update(sha(AUTH.password)).digest();
}

const sign = (payload) => crypto.createHmac('sha256', key).update(payload).digest('base64url');

function issue(user) {
  const exp = Date.now() + AUTH.sessionHours * 3600_000;
  // accounts: "v2.<base64url JSON of {u: username, e: epoch, x: expiry}>.<hmac>"; shared password: "<expiry>.<nonce>.<hmac>"
  const payload = user
    ? `v2.${Buffer.from(JSON.stringify({ u: user.username, e: user.epoch || 1, x: exp, n: crypto.randomBytes(6).toString('base64url') })).toString('base64url')}`
    : `${exp}.${crypto.randomBytes(9).toString('base64url')}`;
  return `${payload}.${sign(payload)}`;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function verifiedPayload(req) {
  const v = parseCookies(req.headers.cookie)[COOKIE];
  if (!v) return null;
  const i = v.lastIndexOf('.');
  if (i < 0) return null;
  const payload = v.slice(0, i);
  const given = Buffer.from(v.slice(i + 1));
  const want = Buffer.from(sign(payload));
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return null;
  return payload;
}

/** The signed-in employee (the stored account) behind a request, or null. Only meaningful with accounts. */
export function userOf(req) {
  if (!AUTH.accounts) return null;
  const payload = verifiedPayload(req);
  if (!payload || !payload.startsWith('v2.')) return null;
  let c;
  try { c = JSON.parse(Buffer.from(payload.slice(3).split('.')[0], 'base64url').toString('utf8')); } catch { return null; }
  if (!Number.isFinite(c.x) || c.x <= Date.now()) return null;
  const u = users.getUser(c.u);
  return u && !u.disabled && (u.epoch || 1) === c.e ? u : null;
}

export function isAuthenticated(req) {
  if (!authEnabled()) return true;
  if (AUTH.accounts) return !!userOf(req);
  const payload = verifiedPayload(req);
  if (!payload) return false;
  const exp = Number(payload.split('.')[0]);
  return Number.isFinite(exp) && exp > Date.now();
}

const cookieAttrs = () => `Path=/; HttpOnly; SameSite=Strict${AUTH.secureCookie ? '; Secure' : ''}`;
export const sessionCookie = (user) => `${COOKIE}=${issue(user)}; Max-Age=${AUTH.sessionHours * 3600}; ${cookieAttrs()}`;
export const clearCookie = () => `${COOKIE}=; Max-Age=0; ${cookieAttrs()}`;

export function passwordMatches(candidate) {
  // compare digests so the comparison time does not depend on how much of the password matched
  return crypto.timingSafeEqual(sha(String(candidate ?? '')), sha(AUTH.password));
}

// ---- brute force protection: 6 failures per 10 minutes per address, then 429
const attempts = new Map();
const WINDOW_MS = 10 * 60_000;
const MAX_FAILS = 6;
export function throttle(ip) {
  const now = Date.now();
  const rec = (attempts.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  attempts.set(ip, rec);
  if (rec.length >= MAX_FAILS) return Math.ceil((WINDOW_MS - (now - rec[0])) / 1000);
  return 0;
}
export const recordFailure = (ip) => { const r = attempts.get(ip) || []; r.push(Date.now()); attempts.set(ip, r); };
export const clearFailures = (ip) => attempts.delete(ip);
setInterval(() => { const now = Date.now(); for (const [ip, r] of attempts) if (!r.some((t) => now - t < WINDOW_MS)) attempts.delete(ip); }, 60_000).unref();

/** Paths reachable without a session: the login page and its assets, the auth endpoints, a bare health probe. */
const OPEN = new Set(['/login', '/login.html', '/login.js', '/styles.css', '/healthz', '/readyz', '/api/auth/login', '/api/auth/logout', '/api/auth/status']);
export const isOpenPath = (p) => OPEN.has(p);
