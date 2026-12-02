// Employee accounts: a username and a password each, kept in data/users.json. Only a scrypt hash of each password is stored.
//
// The username is what owns things (videos, batches, source videos, connected computers): it is lowercase, never changes,
// and is compared without regard to case like every owner name in the Studio. `epoch` goes up when a password changes or an
// account is disabled, and every session cookie carries the epoch it was made under, so those sessions stop working at once.
import crypto from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { DIRS } from './config.js';
import { ApiError } from './errors.js';
import { readJson, updateJson } from './store.js';

const scrypt = promisify(crypto.scrypt);
const file = () => path.join(DIRS.data, 'users.json');
const EMPTY = { users: [] };

export const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,29}$/;
export const PASSWORD_MIN = 8;
const ROLES = ['admin', 'employee'];

let cache = new Map(); // username -> stored user (kept in memory: sessions are checked on every request)
const reload = (d) => { cache = new Map((d.users || []).map((u) => [u.username, u])); };

const pub = (u) => ({ username: u.username, displayName: u.displayName || u.username, role: u.role, disabled: !!u.disabled, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt || null, mustChangePassword: !!u.mustChange });

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = await scrypt(pw, salt, 32);
  return `s1$${salt.toString('base64url')}$${h.toString('base64url')}`;
}
async function checkPassword(pw, stored) {
  const [v, s, h] = String(stored || '').split('$');
  if (v !== 's1' || !s || !h) return false;
  const want = Buffer.from(h, 'base64url');
  const got = await scrypt(String(pw), Buffer.from(s, 'base64url'), want.length);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
// a login for an unknown name costs the same time as a wrong password, so names cannot be discovered by timing
const DUMMY = hashPassword(crypto.randomBytes(8).toString('hex'));

export const normalizeUsername = (s) => String(s ?? '').trim().toLowerCase();
function assertPassword(pw) {
  if (typeof pw !== 'string' || pw.length < PASSWORD_MIN) throw new ApiError(400, 'WEAK_PASSWORD', `The password must be at least ${PASSWORD_MIN} characters`, { field: 'password' });
  if (pw.length > 200) throw new ApiError(400, 'WEAK_PASSWORD', 'The password is too long (200 characters at most)', { field: 'password' });
}

/** Loads the accounts and, when the environment names an administrator, makes sure that account exists. */
export async function initUsers({ adminUser, adminPassword, resetAdminPassword } = {}) {
  reload(await readJson(file(), EMPTY));
  const name = normalizeUsername(adminUser);
  if (name) {
    if (!USERNAME_RE.test(name)) throw new Error(`STUDIO_ADMIN_USER "${adminUser}" is not a valid username (lowercase letters, digits, . _ -, 2 to 30 characters)`);
    const existing = cache.get(name);
    if (!existing) {
      if (!adminPassword || adminPassword.length < PASSWORD_MIN) throw new Error(`STUDIO_ADMIN_PASSWORD must be at least ${PASSWORD_MIN} characters (it creates the first administrator)`);
      await createUser({ username: name, displayName: name, password: adminPassword, role: 'admin', mustChange: false });
    } else if (resetAdminPassword && adminPassword) {
      await setPassword(name, adminPassword);
      if (existing.disabled || existing.role !== 'admin') await updateUser(name, { disabled: false, role: 'admin' });
    }
  }
  if (![...cache.values()].some((u) => u.role === 'admin' && !u.disabled)) throw new Error('There is no administrator account. Set STUDIO_ADMIN_USER and STUDIO_ADMIN_PASSWORD to create one.');
}

export const getUser = (username) => cache.get(normalizeUsername(username)) || null;
export const listUsers = () => [...cache.values()].map(pub).sort((a, b) => a.username.localeCompare(b.username));
export const publicUser = (u) => (u ? pub(u) : null);

// a password an administrator chose is only a first password: the person must replace it at their first login (mustChange)
export async function createUser({ username, displayName, password, role = 'employee', mustChange = true }) {
  const name = normalizeUsername(username);
  if (!USERNAME_RE.test(name)) throw new ApiError(400, 'BAD_USERNAME', 'The username must be 2 to 30 characters: lowercase letters, digits, dot, dash or underscore, starting with a letter or digit', { field: 'username' });
  if (!ROLES.includes(role)) throw new ApiError(400, 'BAD_ROLE', 'The role must be admin or employee', { field: 'role' });
  assertPassword(password);
  const passHash = await hashPassword(password);
  let taken = false;
  const d = await updateJson(file(), (cur) => {
    if ((cur.users || []).some((u) => u.username === name)) { taken = true; return cur; }
    cur.users = [...(cur.users || []), { username: name, displayName: String(displayName || name).replace(/\s+/g, ' ').trim().slice(0, 60) || name, role, passHash, epoch: 1, disabled: false, mustChange: !!mustChange, createdAt: new Date().toISOString() }];
    return cur;
  }, EMPTY);
  if (taken) throw new ApiError(409, 'USERNAME_TAKEN', `The username "${name}" is already taken`, { field: 'username' });
  reload(d);
  return pub(cache.get(name));
}

async function mutate(username, fn) {
  const name = normalizeUsername(username);
  let missing = false;
  let denied = null;
  const d = await updateJson(file(), (cur) => {
    const u = (cur.users || []).find((x) => x.username === name);
    if (!u) { missing = true; return cur; }
    denied = fn(u, cur);
    return cur;
  }, EMPTY);
  if (missing) throw new ApiError(404, 'USER_NOT_FOUND', `There is no user "${name}"`);
  if (denied) throw denied;
  reload(d);
  return pub(cache.get(name));
}

export async function setPassword(username, password, { mustChange = false } = {}) {
  assertPassword(password);
  const passHash = await hashPassword(password);
  return mutate(username, (u) => { u.passHash = passHash; u.mustChange = !!mustChange; u.epoch = (u.epoch || 1) + 1; return null; });
}

/** Remembers when someone last logged in (the administrator sees who has started using the Studio). */
export const recordLogin = (username) => mutate(username, (u) => { u.lastLoginAt = new Date().toISOString(); return null; }).catch(() => null);

/**
 * Changes display name, role, disabled flag or password. Disabling, demoting or changing the password signs the person out
 * everywhere. The last active administrator can never be disabled or demoted.
 */
export async function updateUser(username, patch = {}) {
  const hashed = patch.password !== undefined ? (assertPassword(patch.password), await hashPassword(patch.password)) : null;
  if (patch.role !== undefined && !ROLES.includes(patch.role)) throw new ApiError(400, 'BAD_ROLE', 'The role must be admin or employee', { field: 'role' });
  return mutate(username, (u, cur) => {
    const admins = (cur.users || []).filter((x) => x.role === 'admin' && !x.disabled);
    const losesAdmin = u.role === 'admin' && !u.disabled && ((patch.disabled === true) || (patch.role !== undefined && patch.role !== 'admin'));
    if (losesAdmin && admins.length <= 1) return new ApiError(409, 'LAST_ADMIN', 'This is the only active administrator. Make someone else an administrator first.');
    if (patch.displayName !== undefined) u.displayName = String(patch.displayName).replace(/\s+/g, ' ').trim().slice(0, 60) || u.username;
    let signOut = false;
    if (patch.role !== undefined && patch.role !== u.role) { u.role = patch.role; signOut = true; }
    if (patch.disabled !== undefined && !!patch.disabled !== !!u.disabled) { u.disabled = !!patch.disabled; signOut = true; }
    if (hashed) { u.passHash = hashed; u.mustChange = true; signOut = true; } // an administrator's password is a first password again
    if (signOut) u.epoch = (u.epoch || 1) + 1;
    return null;
  });
}

/** Checks a username and password. Returns the stored user, or null. Takes the same time whatever is wrong. */
export async function verifyLogin(username, password) {
  const u = getUser(username);
  const ok = await checkPassword(password, u ? u.passHash : await DUMMY);
  return u && ok && !u.disabled ? u : null;
}

/** Changes the caller's own password after checking the old one. Returns the updated user (new epoch: other sessions end). */
export async function changeOwnPassword(username, current, next) {
  const u = getUser(username);
  if (!u || !(await checkPassword(current, u.passHash))) throw new ApiError(400, 'BAD_PASSWORD', 'Your current password is not correct', { field: 'current' });
  if (current === next) throw new ApiError(400, 'SAME_PASSWORD', 'Choose a password that is different from the current one', { field: 'next' });
  await setPassword(username, next, { mustChange: false });
  return getUser(username);
}
