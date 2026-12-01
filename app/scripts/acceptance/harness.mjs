// Acceptance harness: starts an isolated Studio server (own data/output dirs, own ports) and gives the
// suites an HTTP helper + a tiny test registry. Results feed TEST_REPORT.md.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SAMPLES = path.join(APP, 'samples');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function startServer({ port = 3100, compPort = 3101, dir, env = {} } = {}) {
  const root = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'ss-accept-'));
  fs.mkdirSync(root, { recursive: true });
  const dataDir = path.join(root, 'data');
  const outDir = path.join(root, 'out');
  const log = path.join(root, 'server.log');
  const out = fs.openSync(log, 'a');
  const child = spawn(process.execPath, [path.join(APP, 'src', 'server.js')], {
    cwd: APP, stdio: ['ignore', out, out], windowsHide: true,
    env: { ...process.env, PORT: String(port), COMPOSITION_PORT: String(compPort), STUDIO_DATA_DIR: dataDir, STUDIO_OUTPUT_DIR: outDir, RENDER_CONCURRENCY: '1', ...env },
  });
  const base = `http://127.0.0.1:${port}`;
  const started = Date.now();
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited early:\n${fs.readFileSync(log, 'utf8')}`);
    try { const r = await fetch(`${base}/readyz`); if (r.ok) break; } catch { /* not up yet */ }
    if (Date.now() - started > 120000) { child.kill(); throw new Error(`server did not start:\n${fs.readFileSync(log, 'utf8')}`); }
    await sleep(300);
  }
  const stop = async ({ hard = false } = {}) => {
    if (child.exitCode !== null) return;
    if (process.platform === 'win32') { try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* ignore */ } }
    else child.kill(hard ? 'SIGKILL' : 'SIGTERM');
    for (let i = 0; i < 50 && child.exitCode === null; i++) await sleep(100);
  };
  return { base, root, dataDir, outDir, log, child, stop, compBase: `http://127.0.0.1:${compPort}` };
}

export class Api {
  constructor(base, defaultHeaders = {}) { this.base = base; this.defaultHeaders = defaultHeaders; }
  async call(method, p, body, { headers = {}, raw = false, form } = {}) {
    const init = { method, headers: { ...this.defaultHeaders, ...headers } };
    if (form) init.body = form;
    else if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
    // A pooled keep-alive connection can be closed by the server while this process is busy (a synchronous installer
    // run, a long encode): the next request then fails with "fetch failed" before the server saw it. Try once more.
    let res;
    try { res = await fetch(`${this.base}${p}`, init); } catch (e) {
      if (!['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE'].includes(e.cause?.code)) throw e;
      res = await fetch(`${this.base}${p}`, init);
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    let json = null;
    if (!raw && /json/.test(res.headers.get('content-type') || '')) { try { json = JSON.parse(buffer.toString('utf8')); } catch { /* not json */ } }
    return { status: res.status, ok: res.ok, json, data: json?.data, error: json?.error, headers: res.headers, buffer };
  }
  get(p, o) { return this.call('GET', p, undefined, o); }
  post(p, b, o) { return this.call('POST', p, b ?? {}, o); }
  put(p, b, o) { return this.call('PUT', p, b, o); }
  del(p, o) { return this.call('DELETE', p, undefined, o); }
  /** Multipart upload of one file plus text fields. */
  async upload(p, filePath, fields = {}, { name = path.basename(filePath), fieldName = 'file' } = {}) {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
    form.append(fieldName, new Blob([fs.readFileSync(filePath)]), name);
    return this.call('POST', p, undefined, { form });
  }
  async uploadBuffer(p, buffer, name, fields = {}) {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
    form.append('file', new Blob([buffer]), name);
    return this.call('POST', p, undefined, { form });
  }
}

/** Polls a job until it reaches a terminal state. */
export async function waitJob(api, id, { timeoutMs = 15 * 60 * 1000 } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const j = (await api.get(`/api/jobs/${id}`)).data;
    if (['completed', 'failed', 'cancelled'].includes(j.state)) return j;
    if (Date.now() > end) throw new Error(`job ${id} did not finish (state ${j.state})`);
    await sleep(500);
  }
}

export function makeRunner() {
  const results = [];
  const only = process.argv.find((a) => a.startsWith('--only='))?.slice(7).split(',').filter(Boolean);
  async function test(id, name, fn, { manual = false } = {}) {
    if (only && !only.some((o) => id === o || id.startsWith(o))) return;
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ id, name, status: 'pass', detail: detail || '', ms: Date.now() - t0 });
      console.log(`PASS  ${id}  ${name}${detail ? `  (${detail})` : ''}`);
    } catch (e) {
      results.push({ id, name, status: 'fail', detail: e.message, ms: Date.now() - t0 });
      console.log(`FAIL  ${id}  ${name}\n        ${String(e.message).split('\n').join('\n        ')}`);
    }
  }
  const notDone = (id, name, why) => { results.push({ id, name, status: 'manual', detail: why }); console.log(`SKIP  ${id}  ${name}  (${why})`); };
  return { test, results, notDone };
}

export function assert(cond, msg) { if (!cond) throw new Error(msg); }
export function eq(a, b, msg) { if (a !== b) throw new Error(`${msg || 'values differ'}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }
