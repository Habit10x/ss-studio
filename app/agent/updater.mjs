// Keeps an installed helper current without anyone reinstalling it.
//
// The website advertises its helper bundle in every heartbeat ({ version, hash, playwright, tarSha256, size }). A helper whose own
// .bundle.json has another hash downloads /install/agent.tgz into <root>/update, checks it (size, SHA-256, files present), unpacks it
// next to the installed copy and tells the supervisor (launch.mjs) it is ready. When the helper is idle it exits with code 75; the
// supervisor swaps <root>/app for the new copy and starts it. If the new copy dies within a minute the supervisor puts the old one back
// and remembers that hash as bad, so a broken release cannot take a computer offline for good.
//
// Only the helper's own code is replaced. Node, FFmpeg and the browser stay as installed: when a release needs another browser
// version the helper says so (shown to the administrator) and waits for a reinstall instead of breaking.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const RESTART_FOR_UPDATE = 75; // exit code: "I have an update ready, swap it in and start me again"
export const SETTLE_MS = 90_000;      // a new copy that stays up this long is kept

const dirs = (root) => ({ app: path.join(root, 'app'), upd: path.join(root, 'update'), next: path.join(root, 'update', 'next'), old: path.join(root, 'app.old') });
const readJson = (f, fallback = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
const writeJson = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 2)); };
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const rmrf = (p) => fs.rmSync(p, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });

/** What is installed: the .bundle.json inside <root>/app, or null for a copy that predates it. */
export const installedBundle = (root) => readJson(path.join(dirs(root).app, '.bundle.json'));
export const installedPlaywright = (root) => readJson(path.join(dirs(root).app, 'node_modules', 'playwright', 'package.json'))?.version || '';
const badList = (root) => readJson(path.join(dirs(root).upd, 'bad.json'), []);

/** Does this advertised bundle call for an update? -> { action: 'none' | 'update' | 'blocked' | 'bad', reason? } */
export function planUpdate({ root, bundle }) {
  if (!bundle || !bundle.hash || !bundle.tarSha256) return { action: 'none' };
  const mine = installedBundle(root);
  if (mine && mine.hash === bundle.hash) return { action: 'none' };
  if (badList(root).includes(bundle.hash)) return { action: 'bad', reason: `version ${bundle.version} failed to start on this computer and was rolled back` };
  const pw = installedPlaywright(root);
  if (bundle.playwright && pw && bundle.playwright !== pw) return { action: 'blocked', reason: `version ${bundle.version} needs a newer browser component (${bundle.playwright}, this computer has ${pw}): reinstall the helper once` };
  return { action: 'update' };
}

/** Downloads, verifies and unpacks the advertised bundle into <root>/update/next. Throws on any problem; the installed copy is untouched. */
export async function stageUpdate({ root, base, bundle, log = () => {}, fetchImpl = fetch }) {
  const d = dirs(root);
  fs.mkdirSync(d.upd, { recursive: true });
  for (const f of ['bundle.tgz', 'ready.json']) fs.rmSync(path.join(d.upd, f), { force: true }); // bad.json and pending.json stay
  rmrf(d.next);
  const tgz = path.join(d.upd, 'bundle.tgz');
  log(`downloading helper ${bundle.version} (${(bundle.size / 1048576).toFixed(1)} MB)`);
  const res = await fetchImpl(`${base}/install/agent.tgz`, { signal: AbortSignal.timeout(10 * 60_000) });
  if (!res.ok) throw new Error(`the website answered ${res.status} for the helper download`);
  const hash = crypto.createHash('sha256');
  let size = 0;
  const out = fs.createWriteStream(tgz);
  await new Promise((resolve, reject) => {
    out.on('error', reject);
    out.on('finish', resolve);
    (async () => { for await (const chunk of res.body) { hash.update(chunk); size += chunk.length; if (!out.write(chunk)) await new Promise((r) => out.once('drain', r)); } out.end(); })().catch(reject);
  });
  if (size !== bundle.size) throw new Error(`the download is ${size} bytes, expected ${bundle.size}`);
  if (hash.digest('hex') !== bundle.tarSha256) throw new Error('the download does not match its checksum');
  fs.mkdirSync(d.next, { recursive: true });
  // a relative archive name and cwd: GNU tar (Git for Windows) reads "C:\..." as a remote host
  const r = spawnSync('tar', ['-xzf', 'bundle.tgz', '-C', 'next'], { cwd: d.upd, stdio: 'ignore', windowsHide: true });
  if (r.status !== 0) throw new Error('the download could not be unpacked');
  const m = readJson(path.join(d.next, '.bundle.json'));
  if (!m || m.hash !== bundle.hash) throw new Error('the unpacked helper is not the one that was announced');
  for (const f of ['agent/agent.mjs', 'agent/launch.mjs', 'agent/updater.mjs', 'src/renderer.js', 'package.json']) if (!fs.existsSync(path.join(d.next, f))) throw new Error(`the unpacked helper is missing ${f}`);
  fs.rmSync(tgz, { force: true });
  writeJson(path.join(d.upd, 'ready.json'), { hash: m.hash, version: m.version, at: new Date().toISOString() });
  return m;
}

export const updateReady = (root) => fs.existsSync(path.join(dirs(root).upd, 'ready.json')) && fs.existsSync(path.join(dirs(root).next, '.bundle.json'));

/**
 * (the supervisor) Replaces <root>/app by the staged copy. The old copy is kept as <root>/app.old until the new one has proved itself.
 * Returns { ok, version?, error? }. On any failure the old copy is back in place.
 */
export function swapIn(root, log = () => {}) {
  const d = dirs(root);
  const ready = readJson(path.join(d.upd, 'ready.json'));
  if (!ready || !fs.existsSync(path.join(d.next, '.bundle.json'))) return { ok: false, error: 'nothing staged' };
  rmrf(d.old);
  let moved = false;
  try {
    for (let i = 0; ; i++) { try { fs.renameSync(d.app, d.old); moved = true; break; } catch (e) { if (i >= 20) throw e; sleepSync(250); } } // Windows: a scanner may hold a file for a moment
    fs.renameSync(d.next, d.app);
  } catch (e) {
    if (moved && !fs.existsSync(d.app)) { try { fs.renameSync(d.old, d.app); } catch { /* nothing more can be done */ } }
    fs.rmSync(path.join(d.upd, 'ready.json'), { force: true });
    rmrf(d.next);
    log(`update not installed: ${e.message}`);
    return { ok: false, error: e.message };
  }
  writeJson(path.join(d.upd, 'pending.json'), { hash: ready.hash, version: ready.version, startedAt: Date.now() });
  fs.rmSync(path.join(d.upd, 'ready.json'), { force: true });
  log(`helper updated to ${ready.version}`);
  return { ok: true, version: ready.version };
}

export const pendingUpdate = (root) => readJson(path.join(dirs(root).upd, 'pending.json'));
/** (the supervisor) The new copy stayed up: keep it and delete the old one. */
export function settle(root) { const d = dirs(root); rmrf(d.old); fs.rmSync(path.join(d.upd, 'pending.json'), { force: true }); rmrf(d.next); }
/** (the supervisor) The new copy failed to start: put the old one back and never try that release again. */
export function rollback(root, log = () => {}) {
  const d = dirs(root);
  const p = pendingUpdate(root);
  if (!p || !fs.existsSync(d.old)) return false;
  rmrf(path.join(root, 'app.bad'));
  fs.renameSync(d.app, path.join(root, 'app.bad'));
  fs.renameSync(d.old, d.app);
  rmrf(path.join(root, 'app.bad'));
  writeJson(path.join(d.upd, 'bad.json'), [...new Set([...badList(root), p.hash])]);
  fs.rmSync(path.join(d.upd, 'pending.json'), { force: true });
  log(`helper ${p.version} did not start; the previous version is back`);
  return true;
}
