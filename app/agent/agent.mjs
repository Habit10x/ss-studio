#!/usr/bin/env node
// SpeakSharp render agent: renders the website's queued videos on THIS computer.
//
//   node agent/agent.mjs --url https://your-studio.example --token ssa_xxxxxxxx [--name "My PC"]
//   (or set STUDIO_URL and AGENT_TOKEN, then: npm run agent)
//
// It polls the Studio for a queued job, downloads the source video and assets it needs (cached by hash), renders
// the video with the same engine the server uses (this machine's Chromium + FFmpeg + CPU), and uploads the
// finished MP4, which the server verifies before accepting. Only pair it with a Studio you trust: it runs that
// Studio's template code in a locked-down local Chromium and decodes the media it sends.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawnSync } from 'node:child_process';
import { createCompositionServer } from '../src/composition-server.js';
import { renderVideo, getBrowser, closeBrowser } from '../src/renderer.js';
import { killAllChildren } from '../src/ffmpeg.js';
import { BIN } from '../src/config.js';

const VERSION = '1.0.0';
const argv = process.argv.slice(2);
const arg = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const BASE = String(arg('url') || process.env.STUDIO_URL || '').replace(/\/+$/, '');
const TOKEN = arg('token') || process.env.AGENT_TOKEN || '';
const NAME = arg('name') || process.env.AGENT_NAME || os.hostname();
const CACHE = arg('cache') || process.env.AGENT_CACHE || path.join(os.homedir(), '.speaksharp-agent', 'cache');
const POLL_MS = Number(arg('poll-ms') || process.env.AGENT_POLL_MS || 2000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toLocaleTimeString();
const say = (m) => console.log(`${stamp()}  ${m}`);

if (!/^https?:\/\//.test(BASE) || !TOKEN) {
  console.error('usage: node agent/agent.mjs --url https://your-studio --token ssa_... [--name "My PC"]\n(or set STUDIO_URL and AGENT_TOKEN). Create the token in the Studio: "Render computers" -> "Connect a computer".');
  process.exit(2);
}

// ------------------------------------------------------------------ talking to the server
async function api(method, p, { json, headers = {}, body, timeoutMs = 60_000 } = {}) {
  const init = { method, headers: { authorization: `Bearer ${TOKEN}`, ...headers }, signal: AbortSignal.timeout(timeoutMs) };
  if (json !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(json); }
  if (body) { init.body = body; init.duplex = 'half'; }
  return fetch(`${BASE}${p}`, init);
}
async function call(method, p, opts) {
  const res = await api(method, p, opts);
  const j = await res.json().catch(() => null);
  if (!res.ok || !j?.ok) throw Object.assign(new Error(j?.error?.message || `HTTP ${res.status}`), { status: res.status, code: j?.error?.code });
  return j.data;
}

// ------------------------------------------------------------------ asset cache (assets are immutable, keyed by hash)
async function ensureAsset(a) {
  const dir = path.join(CACHE, a.id, String(a.sha256).slice(0, 16));
  const file = path.join(dir, `content${a.ext}`);
  try { if (fs.statSync(file).size === a.size) return file; } catch { /* not cached */ }
  fs.mkdirSync(dir, { recursive: true });
  const res = await api('GET', `/api/agent/assets/${a.id}`, { timeoutMs: 30 * 60_000 });
  if (!res.ok) throw new Error(`could not download asset ${a.name} (HTTP ${res.status})`);
  const part = `${file}.part`;
  const hash = crypto.createHash('sha256');
  await pipeline(Readable.fromWeb(res.body), async function* (src) { for await (const c of src) { hash.update(c); yield c; } }, fs.createWriteStream(part));
  if (hash.digest('hex') !== a.sha256) { fs.rmSync(part, { force: true }); throw new Error(`asset ${a.name} did not match its checksum`); }
  fs.renameSync(part, file);
  return file;
}

// ------------------------------------------------------------------ one job
async function handle(spec, comp) {
  const id = spec.jobId;
  const tag = id.slice(0, 8);
  const ac = new AbortController();
  const logs = [];
  const state = { progress: { phase: 'decode', frame: 0, total: 0 } };
  let lost = false;
  const log = (level, msg) => { console.log(`${stamp()}  [${tag}] ${msg}`); logs.push({ level, msg: String(msg) }); if (logs.length > 300) logs.shift(); };
  const report = async () => {
    const batch = logs.splice(0, 50);
    try { await call('POST', `/api/agent/jobs/${id}/progress`, { json: { progress: state.progress, logs: batch }, timeoutMs: 15_000 }); }
    catch (e) { if (e.status === 409 || e.status === 404) { lost = true; ac.abort(); } else logs.unshift(...batch); /* network hiccup: try again next tick */ }
  };
  const timer = setInterval(report, 1500);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-agent-'));
  const t0 = Date.now();
  try {
    log('info', `Claimed ${spec.filename} (${spec.quality} quality)`);
    const assets = {};
    for (const a of Object.values(spec.assets)) assets[a.id] = { ...a, path: await ensureAsset(a) };
    log('info', 'Assets ready; rendering on this computer');
    const sourcePath = await ensureAsset(spec.source.asset);
    const out = path.join(work, 'out.mp4');
    const result = await renderVideo({
      template: spec.template, config: spec.config, inputs: spec.inputs, params: spec.params,
      source: { path: sourcePath, meta: spec.source.meta, normFrames: spec.source.normFrames }, assets, comp,
      quality: spec.quality, outFile: out, workDir: path.join(work, 'work'), signal: ac.signal, log,
      onProgress: (p) => { state.progress = p; if (p.phase === 'render' && p.frame % 60 === 0) process.stdout.write(`\r${stamp()}  [${tag}] frame ${p.frame}/${p.total}   `); },
    });
    process.stdout.write('\n');
    if (lost) throw new Error('lost the job');
    state.progress = { phase: 'upload', frame: result.totalFrames, total: result.totalFrames };
    log('info', `Rendered ${result.totalFrames} frames in ${((Date.now() - t0) / 1000).toFixed(1)}s; uploading ${(fs.statSync(out).size / 1e6).toFixed(1)} MB`);
    clearInterval(timer);
    await report();
    const meta = Buffer.from(JSON.stringify({ totalFrames: result.totalFrames, duration: result.duration, renderMs: result.ms, layoutWarnings: result.layoutWarnings.map((w) => w.message) })).toString('base64');
    let lastErr;
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        const res = await api('PUT', `/api/agent/jobs/${id}/output`, { headers: { 'content-type': 'video/mp4', 'x-studio-meta': meta }, body: Readable.toWeb(fs.createReadStream(out)), timeoutMs: 60 * 60_000 });
        const j = await res.json().catch(() => null);
        if (res.ok && j?.ok) { say(`[${tag}] done: ${j.data.filename || ''}`); return; }
        if ([409, 404, 422].includes(res.status)) throw Object.assign(new Error(j?.error?.message || `HTTP ${res.status}`), { final: true });
        lastErr = new Error(j?.error?.message || `HTTP ${res.status}`);
      } catch (e) { if (e.final) throw e; lastErr = e; }
      say(`[${tag}] upload attempt ${attempt} failed (${lastErr.message}); retrying`);
      await sleep(2000 * attempt);
    }
    throw lastErr;
  } catch (e) {
    clearInterval(timer);
    if (lost || ac.signal.aborted) { say(`[${tag}] stopped: the job was cancelled or handed back to the queue`); return; }
    say(`[${tag}] FAILED: ${e.message}`);
    try { await call('POST', `/api/agent/jobs/${id}/fail`, { json: { code: e.code || 'AGENT_RENDER_FAILED', message: e.message }, timeoutMs: 15_000 }); } catch { /* the lease will expire and the job returns to the queue */ }
  } finally {
    clearInterval(timer);
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ main
const ff = (bin) => (spawnSync(bin, ['-version'], { encoding: 'utf8' }).stdout || '').split(/\r?\n/)[0].replace(/ Copyright.*/, '').trim();
const info = () => ({ os: `${os.platform()} ${os.release()}`, cpus: os.cpus().length, memGb: Math.round(os.totalmem() / 1024 ** 3), node: process.version, ffmpeg: ff(BIN.ffmpeg), agentVersion: VERSION });

let stopping = false;
const comp = createCompositionServer({ port: 0 });
const shutdown = async () => { if (stopping) return; stopping = true; say('stopping...'); killAllChildren(); await closeBrowser().catch(() => {}); await comp.close().catch(() => {}); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

say(`SpeakSharp render agent ${VERSION} "${NAME}" -> ${BASE}`);
const i0 = info();
if (!i0.ffmpeg) { console.error('FFmpeg was not found on this computer (install it, or set FFMPEG_PATH / FFPROBE_PATH).'); process.exit(1); }
try { await (await getBrowser()).version(); } catch (e) { console.error(`Chromium is not available: ${e.message}`); process.exit(1); }
await comp.listen();
say(`ready: ${i0.cpus} CPU threads, ${i0.memGb} GB RAM, ${i0.ffmpeg}`);

let announced = false;
let lastBeat = 0;
let backoff = POLL_MS;
while (!stopping) {
  try {
    if (Date.now() - lastBeat > 10_000) { await call('POST', '/api/agent/heartbeat', { json: { info: { ...i0 } }, timeoutMs: 15_000 }); lastBeat = Date.now(); }
    const { job } = await call('POST', '/api/agent/claim', { timeoutMs: 20_000 });
    if (!announced) { say('connected to the Studio; waiting for videos to render'); announced = true; }
    backoff = POLL_MS;
    if (job) { await handle(job, comp); lastBeat = 0; continue; }
    await sleep(POLL_MS);
  } catch (e) {
    if (e.status === 401) { console.error('The Studio rejected this token (revoked or wrong). Create a new one in "Render computers".'); process.exit(1); }
    announced = false;
    say(`cannot reach the Studio (${e.message}); retrying in ${Math.round(backoff / 1000)}s`);
    await sleep(backoff);
    backoff = Math.min(30_000, backoff * 2);
  }
}
