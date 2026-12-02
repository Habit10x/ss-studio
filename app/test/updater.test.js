// The helper's self-update: what it decides, how it verifies a download, how the supervisor swaps and rolls back.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { planUpdate, stageUpdate, updateReady, swapIn, rollback, settle, pendingUpdate, installedBundle } from '../agent/updater.mjs';

const AGENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ss-upd-'));
const write = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };

/** An installed helper: <root>/app with a manifest, a marker file and a playwright version. */
function install(root, { hash = 'old-hash', marker = 'OLD', playwright = '1.65.1' } = {}) {
  write(path.join(root, 'app', '.bundle.json'), JSON.stringify({ version: '1.0.0', hash, playwright }));
  write(path.join(root, 'app', 'MARKER'), marker);
  write(path.join(root, 'app', 'node_modules', 'playwright', 'package.json'), JSON.stringify({ version: playwright }));
}
/** A release as the website would serve it: a .tgz of a tree with the files the helper checks for. Returns { bundle, buffer }. */
function release({ hash = 'new-hash', version = '2.0.0', marker = 'NEW', playwright = '1.65.1' } = {}) {
  const dir = tmp();
  const tree = path.join(dir, 'tree');
  for (const f of ['agent/agent.mjs', 'agent/launch.mjs', 'agent/updater.mjs', 'src/renderer.js', 'package.json']) write(path.join(tree, f), '// stub');
  write(path.join(tree, '.bundle.json'), JSON.stringify({ version, hash, playwright }));
  write(path.join(tree, 'MARKER'), marker);
  const r = spawnSync('tar', ['-czf', 'bundle.tgz', '-C', 'tree', '.'], { cwd: dir });
  assert.equal(r.status, 0, 'tar');
  const buffer = fs.readFileSync(path.join(dir, 'bundle.tgz'));
  fs.rmSync(dir, { recursive: true, force: true });
  return { bundle: { version, hash, playwright, tarSha256: crypto.createHash('sha256').update(buffer).digest('hex'), size: buffer.length }, buffer };
}
const serve = (buffer, status = 200) => async () => new Response(buffer, { status });

test('updater: the plan is "none" when the helper is current, "update" when it differs or predates the manifest, "blocked" when the browser component changed', () => {
  const root = tmp();
  install(root);
  const b = { version: '2.0.0', hash: 'new-hash', tarSha256: 'x', size: 1, playwright: '1.65.1' };
  assert.equal(planUpdate({ root, bundle: null }).action, 'none');
  assert.equal(planUpdate({ root, bundle: { ...b, hash: 'old-hash' } }).action, 'none');
  assert.equal(planUpdate({ root, bundle: b }).action, 'update');
  const blocked = planUpdate({ root, bundle: { ...b, playwright: '1.99.0' } });
  assert.equal(blocked.action, 'blocked');
  assert.match(blocked.reason, /reinstall/);
  fs.rmSync(path.join(root, 'app', '.bundle.json'));
  assert.equal(planUpdate({ root, bundle: b }).action, 'update', 'a copy from before manifests updates once');
  fs.rmSync(root, { recursive: true, force: true });
});

test('updater: a download is checked (status, size, checksum, contents) and a bad one leaves the installed copy untouched', async () => {
  const root = tmp();
  install(root);
  const { bundle, buffer } = release();
  await assert.rejects(stageUpdate({ root, base: 'http://x', bundle, fetchImpl: serve(buffer, 500) }), /500/);
  await assert.rejects(stageUpdate({ root, base: 'http://x', bundle: { ...bundle, size: bundle.size + 1 }, fetchImpl: serve(buffer) }), /bytes/);
  await assert.rejects(stageUpdate({ root, base: 'http://x', bundle: { ...bundle, tarSha256: 'f'.repeat(64) }, fetchImpl: serve(buffer) }), /checksum/);
  const tampered = Buffer.from(buffer); tampered[tampered.length - 20] ^= 0xff;
  await assert.rejects(stageUpdate({ root, base: 'http://x', bundle, fetchImpl: serve(tampered) }));
  await assert.rejects(stageUpdate({ root, base: 'http://x', bundle: { ...bundle, hash: 'someone-else' }, fetchImpl: serve(buffer) }), /announced|checksum|unpacked/);
  assert.equal(fs.readFileSync(path.join(root, 'app', 'MARKER'), 'utf8'), 'OLD', 'the installed copy was never touched');
  assert.equal(updateReady(root), false);
  const m = await stageUpdate({ root, base: 'http://x', bundle, fetchImpl: serve(buffer) });
  assert.equal(m.hash, 'new-hash');
  assert.equal(updateReady(root), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('updater: swap installs the staged copy and keeps the old one until it proves itself; rollback restores it and never retries that release', async () => {
  const root = tmp();
  install(root);
  const { bundle, buffer } = release();
  await stageUpdate({ root, base: 'http://x', bundle, fetchImpl: serve(buffer) });
  const r = swapIn(root);
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(path.join(root, 'app', 'MARKER'), 'utf8'), 'NEW');
  assert.equal(fs.readFileSync(path.join(root, 'app.old', 'MARKER'), 'utf8'), 'OLD', 'the old copy is kept');
  assert.equal(installedBundle(root).hash, 'new-hash');
  assert.equal(pendingUpdate(root).hash, 'new-hash');
  assert.equal(updateReady(root), false);
  assert.equal(rollback(root), true);
  assert.equal(fs.readFileSync(path.join(root, 'app', 'MARKER'), 'utf8'), 'OLD', 'back to the previous version');
  assert.equal(planUpdate({ root, bundle }).action, 'bad', 'that release is not tried again');
  assert.equal(planUpdate({ root, bundle: { ...bundle, hash: 'newer-hash' } }).action, 'update', 'a newer release is');
  assert.equal(swapIn(root).ok, false, 'nothing staged any more');
  fs.rmSync(root, { recursive: true, force: true });
});

test('updater: settle removes the old copy once the new one has stayed up', async () => {
  const root = tmp();
  install(root);
  const { bundle, buffer } = release();
  await stageUpdate({ root, base: 'http://x', bundle, fetchImpl: serve(buffer) });
  swapIn(root);
  settle(root);
  assert.equal(fs.existsSync(path.join(root, 'app.old')), false);
  assert.equal(pendingUpdate(root), null);
  assert.equal(fs.readFileSync(path.join(root, 'app', 'MARKER'), 'utf8'), 'NEW');
  fs.rmSync(root, { recursive: true, force: true });
});

/** Runs the supervisor (launch.mjs) from a throwaway install, with a stand-in for the agent. Returns { code, log }. */
function supervise(root, stubSource, { timeoutMs = 30000 } = {}) {
  write(path.join(root, 'config.json'), '{}');
  for (const f of ['launch.mjs', 'updater.mjs']) write(path.join(root, 'app', 'agent', f), fs.readFileSync(path.join(AGENT_DIR, f), 'utf8'));
  const stub = path.join(root, 'stub.mjs');
  write(stub, stubSource);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, 'app', 'agent', 'launch.mjs')], { env: { ...process.env, AGENT_ENTRY: stub, AGENT_ROOT: '' }, stdio: 'ignore', windowsHide: true });
    const t = setTimeout(() => { child.kill(); reject(new Error('supervisor did not finish')); }, timeoutMs);
    child.on('exit', (code) => { clearTimeout(t); resolve({ code, log: fs.existsSync(path.join(root, 'ran.log')) ? fs.readFileSync(path.join(root, 'ran.log'), 'utf8').trim().split('\n') : [] }); });
  });
}
const STUB_RESTART_ONCE = `
import fs from 'node:fs'; import path from 'node:path';
const root = process.env.AGENT_ROOT;
const log = path.join(root, 'ran.log');
const n = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\\n').length : 0;
fs.appendFileSync(log, 'run ' + n + ' supervised=' + process.env.AGENT_SUPERVISED + '\\n');
process.exit(n === 0 ? 75 : 0);
`;

test('supervisor: exit code 75 means "restart me"; any other code ends the supervisor with that code', async () => {
  const root = tmp();
  install(root);
  const r = await supervise(root, STUB_RESTART_ONCE);
  assert.equal(r.code, 0);
  assert.deepEqual(r.log, ['run 0 supervised=1', 'run 1 supervised=1'], 'started twice, once after the 75');
  fs.rmSync(root, { recursive: true, force: true });
});

test('supervisor: a staged update is swapped in before the helper starts, and a new copy that fails at once is rolled back', async () => {
  const root = tmp();
  install(root);
  const { bundle, buffer } = release();
  await stageUpdate({ root, base: 'http://x', bundle, fetchImpl: serve(buffer) });
  // the stand-in "new version" (marker NEW) fails at once; the "old version" (marker OLD) is fine
  const stub = `
import fs from 'node:fs'; import path from 'node:path';
const root = process.env.AGENT_ROOT;
const marker = fs.readFileSync(path.join(root, 'app', 'MARKER'), 'utf8');
fs.appendFileSync(path.join(root, 'ran.log'), marker + '\\n');
process.exit(marker === 'NEW' ? 3 : 0);
`;
  const r = await supervise(root, stub);
  assert.equal(r.code, 0, 'ends well on the old version');
  assert.deepEqual(r.log, ['NEW', 'OLD'], 'ran the new copy first, then the old one after the rollback');
  assert.equal(fs.readFileSync(path.join(root, 'app', 'MARKER'), 'utf8'), 'OLD');
  assert.equal(planUpdate({ root, bundle }).action, 'bad');
  fs.rmSync(root, { recursive: true, force: true });
});
