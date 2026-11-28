// Tiny JSON-on-disk store. Writes are atomic (temp file, then rename) and serialised per file.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { ApiError } from './errors.js';

export const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const uuid = () => crypto.randomUUID();
export const shortId = () => crypto.randomBytes(4).toString('hex');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function assertId(id, what = 'id') {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new ApiError(400, 'INVALID_ID', `Invalid ${what}`, { field: what });
  return id;
}

/** Joins path parts under base and refuses anything that escapes it. */
export function safeJoin(base, ...parts) {
  const root = path.resolve(base);
  const target = path.resolve(root, ...parts);
  if (target !== root && !target.startsWith(root + path.sep)) throw new ApiError(400, 'PATH_TRAVERSAL', 'Path escapes its base directory');
  return target;
}

export async function exists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

/** rename() can fail on Windows (EPERM/EBUSY) while antivirus or a reader holds the file: retry briefly. */
export async function renameRetry(from, to, tries = 10) {
  for (let i = 0; ; i++) {
    try { return await fs.rename(from, to); } catch (e) {
      if (i >= tries - 1 || !['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(e.code)) throw e;
      await sleep(20 * 2 ** Math.min(i, 5));
    }
  }
}

/**
 * Moves a finished file into place atomically. Same volume: rename. Different volume (EXDEV): copy to a
 * temporary name inside the destination directory, then rename that, so readers never see a partial file.
 */
export async function moveFileAtomic(from, to) {
  await fs.mkdir(path.dirname(to), { recursive: true });
  try {
    return await renameRetry(from, to);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
  }
  const partial = `${to}.${process.pid}.partial`;
  try {
    await fs.copyFile(from, partial);
    await renameRetry(partial, to);
  } catch (e) {
    await fs.rm(partial, { force: true });
    throw e;
  }
  await fs.rm(from, { force: true });
}

const locks = new Map();
/** Serialises async work per key so read-modify-write cycles on one file cannot interleave. */
export function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  locks.set(key, run);
  run.finally(() => { if (locks.get(key) === run) locks.delete(key); }).catch(() => {});
  return run;
}

export async function writeJsonAtomic(file, obj) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(obj, null, 2));
  try { await renameRetry(tmp, file); } catch (e) { await fs.rm(tmp, { force: true }); throw e; }
}

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw e;
  }
}

/** Atomic read-modify-write. `mutate` receives the current object and returns the new one (or mutates it). */
export function updateJson(file, mutate, fallback) {
  return withLock(file, async () => {
    const cur = await readJson(file, fallback);
    const next = (await mutate(cur)) ?? cur;
    await writeJsonAtomic(file, next);
    return next;
  });
}

export async function listDirs(dir) {
  try {
    return (await fs.readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

export async function sha256File(file) {
  const h = crypto.createHash('sha256');
  const fh = await fs.open(file, 'r');
  try {
    for await (const chunk of fh.createReadStream()) h.update(chunk);
  } finally { await fh.close(); }
  return h.digest('hex');
}

export async function dirSize(dir) {
  let total = 0;
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += await dirSize(p);
    else { try { total += (await fs.stat(p)).size; } catch { /* vanished */ } }
  }
  return total;
}

/** Log-safe URL: no query string, credentials or fragment. */
export function redactUrl(u) {
  try {
    const x = new URL(u);
    return `${x.protocol}//${x.host}${x.pathname.length > 40 ? x.pathname.slice(0, 37) + '...' : x.pathname}`;
  } catch { return '[invalid url]'; }
}
