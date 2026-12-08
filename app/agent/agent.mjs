#!/usr/bin/env node
// SpeakSharp render agent: renders the website's queued videos on THIS computer.
//
//   node agent/agent.mjs --url https://your-studio.example --token ssa_xxxxxxxx [--name "My PC"]
//   (or set STUDIO_URL and AGENT_TOKEN, then: npm run agent;  or --config <file> holding the same settings)
//
// It polls the Studio for queued videos, downloads the source video and assets each needs (cached by hash), renders
// them with the same engine the server uses (this machine's Chromium + FFmpeg + CPU, GPU encoder when it helps) and
// uploads each finished MP4, which the server verifies before accepting. How much of the computer it uses is decided by
// agent/governor.mjs (performance level, free memory and disk, battery). Only pair it with a Studio you trust: it runs
// that Studio's template code in a locked-down local Chromium and decodes the media it sends.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawn, spawnSync } from 'node:child_process';
import { createCompositionServer } from '../src/composition-server.js';
import { renderVideo, getBrowser, closeBrowser } from '../src/renderer.js';
import { killAllChildren, detectGpuEncoder } from '../src/ffmpeg.js';
import { BIN } from '../src/config.js';
import { RESTART_FOR_UPDATE, planUpdate, stageUpdate } from './updater.mjs';
import { LEVELS, plan, admit, pressure, snapshot, diskFreeGb, onBattery } from './governor.mjs';

const VERSION = '1.6.0';
const argv = process.argv.slice(2);
const arg = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const flag = (n) => argv.includes(`--${n}`);

// ------------------------------------------------------------------ settings (flags > environment > config file)
const CONFIG_FILE = arg('config') || process.env.AGENT_CONFIG || '';
let cfg = {};
if (CONFIG_FILE) { try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { cfg = {}; } }
const saveConfig = (patch) => {
  if (!CONFIG_FILE) return;
  cfg = { ...cfg, ...patch };
  const tmp = `${CONFIG_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
  fs.renameSync(tmp, CONFIG_FILE);
};
const num = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : undefined; };
const BASE = String(arg('url') || process.env.STUDIO_URL || cfg.url || '').replace(/\/+$/, '');
const TOKEN = arg('token') || process.env.AGENT_TOKEN || cfg.token || '';
const NAME = arg('name') || process.env.AGENT_NAME || cfg.name || os.hostname();
const CACHE = arg('cache') || process.env.AGENT_CACHE || cfg.cache || path.join(os.homedir(), '.speaksharp-agent', 'cache');
const POLL_MS = Number(arg('poll-ms') || process.env.AGENT_POLL_MS || 2000);
const settings = {
  performance: String(arg('performance') || process.env.AGENT_PERFORMANCE || cfg.performance || 'balanced').toLowerCase(),
  pages: num(arg('pages') || process.env.AGENT_PAGES || cfg.pages),
  slots: num(arg('slots') || process.env.AGENT_SLOTS || cfg.slots),
  encoder: String(arg('encoder') || process.env.AGENT_ENCODER || cfg.encoder || 'auto').toLowerCase(), // auto = whatever the speed test found fastest
  onlyWhenPluggedIn: (process.env.AGENT_ONLY_PLUGGED_IN ?? String(cfg.onlyWhenPluggedIn ?? 'false')) !== '0' && (process.env.AGENT_ONLY_PLUGGED_IN ?? String(cfg.onlyWhenPluggedIn ?? 'false')) !== 'false',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toLocaleTimeString();
const say = (m) => console.log(`${stamp()}  ${m}`);

// the installed helper has no window: everything it says also goes to a log file (rotated at 2 MB)
const LOG_FILE = process.env.AGENT_LOG || '';
if (LOG_FILE) {
  fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
  const toFile = (a) => { try { if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 2 * 1024 * 1024) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`); fs.appendFileSync(LOG_FILE, `${a.map(String).join(' ')}
`); } catch { /* the log is a convenience */ } };
  for (const m of ['log', 'error']) { const orig = console[m].bind(console); console[m] = (...a) => { try { orig(...a); } catch { /* no console attached */ } toFile(a); }; }
}

if (!LEVELS[settings.performance]) { console.error(`performance must be one of ${Object.keys(LEVELS).join(', ')}`); process.exit(2); }
// "Can this computer render?": needs no connection (the Mac installer runs it before connecting)
if (flag('selftest')) {
  const { selftest } = await import('./selftest.mjs');
  console.log(`SpeakSharp render helper ${VERSION}: checking that this computer can render`);
  const r = await selftest({ log: (m) => console.log(m) });
  console.log(r.ok ? 'This computer can render.' : 'This computer cannot render yet: fix the FAIL lines above.');
  process.exit(r.ok ? 0 : 1);
}
if (!/^https?:\/\//.test(BASE) || !TOKEN) {
  console.error('usage: node agent/agent.mjs --url https://your-studio --token ssa_... [--name "My PC"]\n(or set STUDIO_URL and AGENT_TOKEN). Create the token in the Studio: "Render computers" -> "Connect a computer".');
  process.exit(2);
}
// only one copy of the installed helper may run (a named pipe / socket is the lock; the system frees it if we crash)
if (process.env.AGENT_SINGLE === '1') {
  const lockId = path.basename(process.execPath).replace(/\.exe$/i, '').replace(/^(?!speaksharp-render).*/i, 'speaksharp-render'); // 'speaksharp-render' or 'speaksharp-render-test'
  const sock = process.platform === 'win32' ? String.raw`\\.\pipe\${lockId}-${process.env.USERNAME || 'user'}` : path.join(os.tmpdir(), `speaksharp-render-${process.getuid?.() ?? 'u'}.sock`);
  const tryListen = () => new Promise((resolve) => { const s = net.createServer(); s.once('error', (e) => resolve(e.code)); s.listen(sock, () => resolve(s)); });
  let lock = await tryListen();
  if (typeof lock === 'string' && process.platform !== 'win32') { // a socket file left by a crash: remove it if nobody answers
    const alive = await new Promise((r) => { const c = net.connect(sock); c.once('connect', () => { c.destroy(); r(true); }); c.once('error', () => r(false)); });
    if (!alive) { fs.rmSync(sock, { force: true }); lock = await tryListen(); }
  }
  if (typeof lock === 'string') { say('SpeakSharp Render is already running on this computer.'); process.exit(0); }
  globalThis.__agentLock = lock; // keep it referenced for the life of the process
}
// the computer stays usable while it renders
if (process.env.AGENT_LOW_PRIORITY !== '0') { try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed here: carry on */ } }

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

// removing this computer from the Studio (the uninstaller runs this; if it is offline, use Revoke on the website)
if (flag('disconnect')) {
  try { await call('POST', '/api/agent/disconnect', { json: {}, timeoutMs: 15_000 }); console.log('This computer was removed from the Studio.'); } catch (e) { console.log(`Could not tell the Studio (${e.message}); use Revoke on the website.`); }
  process.exit(0);
}

// a helper that is too old for the Studio stops instead of misbehaving
const older = (a, b) => { const x = a.split('.').map(Number); const y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0); return false; };
const checkVersion = (d) => { maybeUpdate(d?.bundle); if (d?.minAgentVersion && older(VERSION, d.minAgentVersion)) { console.error(`This helper (${VERSION}) is too old for this Studio (it needs ${d.minAgentVersion}). Install the newest SpeakSharp Render from the website.`); process.exit(3); } };

// ------------------------------------------------------------------ asset cache (assets are immutable, keyed by hash)
const inflight = new Map(); // two videos needing the same asset share one download
async function ensureAsset(a) {
  const dir = path.join(CACHE, a.id, String(a.sha256).slice(0, 16));
  const file = path.join(dir, `content${a.ext}`);
  try { if (fs.statSync(file).size === a.size) return file; } catch { /* not cached */ }
  if (inflight.has(file)) return inflight.get(file);
  const job = (async () => {
    fs.mkdirSync(dir, { recursive: true });
    const res = await api('GET', `/api/agent/assets/${a.id}`, { timeoutMs: 30 * 60_000 });
    if (!res.ok) throw new Error(`could not download asset ${a.name} (HTTP ${res.status})`);
    const part = `${file}.${process.pid}.part`;
    const hash = crypto.createHash('sha256');
    await pipeline(Readable.fromWeb(res.body), async function* (src) { for await (const c of src) { hash.update(c); yield c; } }, fs.createWriteStream(part));
    if (hash.digest('hex') !== a.sha256) { fs.rmSync(part, { force: true }); throw new Error(`asset ${a.name} did not match its checksum`); }
    fs.renameSync(part, file);
    return file;
  })().finally(() => inflight.delete(file));
  inflight.set(file, job);
  return job;
}

// ------------------------------------------------------------------ what this computer will do
const running = new Map(); // jobId -> { pages, abort(reason) }
let current = plan(settings, snapshot());
let tuned = cfg.tuned || null;
const encoderMode = () => (settings.encoder === 'auto' ? (tuned?.encoder === 'gpu' ? 'gpu' : 'cpu') : settings.encoder);
const effectivePlan = () => {
  const p = plan(settings, snapshot());
  // the speed test's best page count is the most a lone video draws with; it is not fixed, so a busy machine still shares the threads
  if (settings.pages === undefined && tuned?.pages) p.pages = Math.max(1, Math.min(tuned.pages, p.pages));
  return p;
};

// ------------------------------------------------------------------ one job
async function handle(spec, comp, entry) {
  const id = spec.jobId;
  const tag = id.slice(0, 8);
  const ac = new AbortController();
  entry.abort = (why) => { entry.reason = why; ac.abort(); };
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
    log('info', `Assets ready; rendering on this computer (${entry.pages} page${entry.pages > 1 ? 's' : ''}, ${encoderMode() === 'cpu' ? 'CPU' : 'GPU if available'} encoder)`);
    const sourcePath = await ensureAsset(spec.source.asset);
    const out = path.join(work, 'out.mp4');
    let pages = entry.pages;
    let result;
    for (;;) {
      try {
        result = await renderVideo({
          template: spec.template, config: spec.config, inputs: spec.inputs, params: spec.params,
          source: { path: sourcePath, meta: spec.source.meta, normFrames: spec.source.normFrames }, assets, comp,
          quality: spec.quality, outFile: out, workDir: path.join(work, 'work'), signal: ac.signal, log,
          pages, encoder: encoderMode(), encoderThreads: entry.encoderThreads ?? current.encoderThreads,
          onProgress: (p) => { state.progress = p; if (running.size === 1 && p.phase === 'render' && p.frame % 60 === 0) process.stdout.write(`\r${stamp()}  [${tag}] frame ${p.frame}/${p.total}   `); },
        });
        break;
      } catch (e) {
        // a drawing page crashed (often memory): try once more with a single page before giving up
        if (e.code === 'BROWSER_CRASHED' && pages > 1 && !ac.signal.aborted) { log('warn', 'A drawing page crashed; trying again with one page'); pages = 1; continue; }
        throw e;
      }
    }
    process.stdout.write('\n');
    if (lost) throw new Error('lost the job');
    state.progress = { phase: 'upload', frame: result.totalFrames, total: result.totalFrames };
    log('info', `Rendered ${result.totalFrames} frames in ${((Date.now() - t0) / 1000).toFixed(1)}s (${result.pages} page${result.pages > 1 ? 's' : ''}, ${result.encoder}); uploading ${(fs.statSync(out).size / 1e6).toFixed(1)} MB`);
    clearInterval(timer);
    await report();
    const meta = Buffer.from(JSON.stringify({ totalFrames: result.totalFrames, duration: result.duration, renderMs: result.ms, layoutWarnings: result.layoutWarnings.map((w) => w.message), engine: result.engine, pages: result.pages, encoder: result.encoder, hybrid: result.hybrid, timings: result.timings })).toString('base64');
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
    if (entry.reason === 'memory' && !lost) {
      say(`[${tag}] this computer is running low on memory: handing the video back to the queue`);
      try { await call('POST', `/api/agent/jobs/${id}/release`, { json: { reason: 'the computer was running low on memory' }, timeoutMs: 15_000 }); } catch { /* the lease will expire and the job returns to the queue */ }
      return;
    }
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
const ffText = ff(BIN.ffmpeg); // looked up once, not on every heartbeat
let gpuLabel = '';
let note = ''; // shown on the website instead of the normal status while something special runs (the first speed test)
// ---- keeping this helper current (see updater.mjs). Only when launched by the supervisor (launch.mjs), which swaps the new copy in.
const SUPERVISED = process.env.AGENT_SUPERVISED === '1' && !!process.env.AGENT_ROOT;
const AUTO_UPDATE = SUPERVISED && process.env.AGENT_AUTOUPDATE !== '0' && cfg.autoUpdate !== false;
let updateState = SUPERVISED ? 'current' : 'manual'; // current | downloading | ready | blocked: ... | failed: ... | manual (not supervised)
let updatePending = false;
let updateTo = '';
let updating = false;
let updateRetryAt = 0;
let selfTest = 'checking';
let holdReason = ''; // why this computer is not taking videos right now (shown on the website next to the waiting video)
const maybeUpdate = (bundle) => {
  if (!AUTO_UPDATE || updating || updatePending || Date.now() < updateRetryAt) return;
  const root = process.env.AGENT_ROOT;
  const verdict = planUpdate({ root, bundle });
  if (verdict.action === 'none') { updateState = 'current'; return; }
  if (verdict.action !== 'update') { if (updateState !== `blocked: ${verdict.reason}`) { updateState = `blocked: ${verdict.reason}`; say(verdict.reason); } return; }
  updating = true;
  updateState = 'downloading';
  stageUpdate({ root, base: BASE, bundle, log: say })
    .then((m) => { updatePending = true; updateTo = m.version; updateState = 'ready'; say(`helper ${m.version} is ready; it will be installed when no video is rendering`); })
    .catch((e) => { updateState = `failed: ${e.message}`.slice(0, 120); updateRetryAt = Date.now() + 30 * 60_000; say(`could not download the helper update (${e.message}); trying again in 30 minutes`); })
    .finally(() => { updating = false; });
};

const info = () => ({
  os: `${os.platform()} ${os.release()}`, cpus: os.cpus().length, memGb: Math.round(os.totalmem() / 1024 ** 3), node: process.version, ffmpeg: ffText, agentVersion: VERSION,
  gpu: gpuLabel, update: updateState, selfTest, perf: note || (holdReason && !running.size ? `paused: ${holdReason}`.slice(0, 98) : `${settings.performance}: ${current.slots} video${current.slots > 1 ? 's' : ''} x ${current.pages} page${current.pages > 1 ? 's' : ''}`), busy: running.size,
});

let stopping = false;
const comp = createCompositionServer({ port: 0 });
const shutdown = async () => { if (stopping) return; stopping = true; say('stopping...'); killAllChildren(); await closeBrowser().catch(() => {}); await comp.close().catch(() => {}); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (e) => say(`unexpected error: ${e?.message || e}`));

say(`SpeakSharp render agent ${VERSION} "${NAME}" -> ${BASE}`);
const i0 = info();
if (!i0.ffmpeg) { console.error('FFmpeg was not found on this computer (install it, or set FFMPEG_PATH / FFPROBE_PATH).'); process.exit(1); }
try { await (await getBrowser()).version(); } catch (e) { console.error(`Chromium is not available: ${e.message}`); process.exit(1); }
await comp.listen();
// can this computer really render? (reported to the website so an administrator sees a broken Mac without touching it)
import('./selftest.mjs').then(({ selftest }) => selftest({ log: () => {}, keepBrowser: true })).then((r) => { selfTest = r.ok ? 'ok' : `failed: ${r.checks.filter((c) => !c.ok).map((c) => c.name).join(', ')}`.slice(0, 120); if (!r.ok) say(`self-test: ${selfTest}`); }).catch((e) => { selfTest = `failed: ${e.message}`.slice(0, 120); });
const gpu = await detectGpuEncoder().catch(() => null);
gpuLabel = gpu ? gpu.label : '';

// leftovers from a crash or a kill: only folders old enough that no live agent can still own them
for (const d of fs.readdirSync(os.tmpdir())) {
  if (!d.startsWith('ss-agent-')) continue;
  const p = path.join(os.tmpdir(), d);
  try { if (Date.now() - fs.statSync(p).mtimeMs > 2 * 3600_000) fs.rmSync(p, { recursive: true, force: true }); } catch { /* in use or gone */ }
}

let announced = false;
let lastBeat = 0;
let backoff = POLL_MS;
let waitingFor = '';
let mem = 'ok';
const rejected = () => { console.error('The Studio rejected this token (revoked or wrong). Create a new one in "Render computers".'); process.exit(1); };
const beat = async () => {
  try { checkVersion(await call('POST', '/api/agent/heartbeat', { json: { info: info() }, timeoutMs: 15_000 })); lastBeat = Date.now(); } catch (e) { if (e.status === 401) rejected(); }
};
setInterval(() => { if (!stopping && Date.now() - lastBeat > 10_000) beat(); }, 3000).unref();

if (flag('tune') || (process.env.AGENT_AUTOTUNE === '1' && CONFIG_FILE && !tuned)) {
  const { tune } = await import('./tune.mjs');
  say('running the speed test on this computer (under a minute)...');
  note = 'running its first speed test';
  await beat();
  tuned = await tune({ settings, log: say });
  note = '';
  saveConfig({ tuned });
  say(`speed test result: ${tuned.pages} page(s), ${tuned.encoder === 'gpu' ? 'GPU' : 'CPU'} encoder, about ${tuned.fps} frames per second`);
  if (flag('tune')) { await closeBrowser().catch(() => {}); await comp.close().catch(() => {}); process.exit(0); }
}
current = effectivePlan();
say(`ready: ${i0.cpus} CPU threads, ${i0.memGb} GB RAM, ${i0.ffmpeg}${gpuLabel ? `, GPU encoder: ${gpuLabel}` : ''}`);
say(`using up to ${settings.performance} share of the computer: ${current.slots} video(s) at a time, ${current.pages} drawing page(s) each, ${encoderMode() === 'cpu' ? 'CPU' : 'GPU'} encoder${settings.onlyWhenPluggedIn ? ', only when plugged in' : ''}`);


// A Mac that falls asleep in the middle of a video drops the job. While a video is rendering, hold "no idle sleep" with the system's
// own caffeinate tool (it also ends by itself if this helper dies); release it when the helper is idle so the Mac can sleep normally.
let awake = null;
setInterval(() => {
  if (process.platform !== 'darwin') return;
  if (running.size && !awake) {
    try {
      awake = spawn('caffeinate', ['-i', '-m', '-w', String(process.pid)], { stdio: 'ignore' });
      awake.on('exit', () => { awake = null; });
      awake.on('error', () => { awake = null; });
    } catch { awake = null; }
  } else if (!running.size && awake) { awake.kill(); awake = null; }
}, 4000).unref();

// memory watchdog: stop taking videos when memory is low; when it is critical, hand the newest video back
setInterval(() => {
  const p = pressure(snapshot());
  if (p !== 'ok' && !running.size) holdReason = 'memory is low on this computer'; else if (p === 'ok' && holdReason === 'memory is low on this computer') holdReason = '';
  if (p !== mem) { mem = p; if (p !== 'ok') say(`memory is ${p === 'critical' ? 'critically ' : ''}low on this computer`); else say('memory is back to normal'); }
  if (p === 'critical' && running.size) { const [, newest] = [...running].at(-1); newest.abort?.('memory'); }
}, 2000).unref();

while (!stopping) {
  try {
    if (Date.now() - lastBeat > 10_000) await call('POST', '/api/agent/heartbeat', { json: { info: info() }, timeoutMs: 15_000 }).then((d) => { checkVersion(d); lastBeat = Date.now(); });
    if (!announced) { say('connected to the Studio; waiting for videos to render'); announced = true; }
    backoff = POLL_MS;
    current = effectivePlan();
    while (!stopping && mem === 'ok' && !updatePending) {
      const verdict = admit({ p: current, running: [...running.values()], snap: snapshot(), diskGb: await diskFreeGb(), onBattery: settings.onlyWhenPluggedIn ? await onBattery() : false, settings });
      if (!verdict.ok) { if (running.size < current.slots) holdReason = verdict.reason; if (verdict.reason !== waitingFor && running.size < current.slots) { waitingFor = verdict.reason; say(`not taking a new video: ${verdict.reason}`); } break; }
      waitingFor = ''; holdReason = '';
      const { job } = await call('POST', '/api/agent/claim', { timeoutMs: 20_000 });
      if (!job) break;
      const entry = { pages: verdict.pages, encoderThreads: verdict.encoderThreads, reason: null, abort: null };
      running.set(job.jobId, entry);
      lastBeat = 0;
      handle(job, comp, entry).catch((e) => say(`unexpected error: ${e.message}`)).finally(() => { running.delete(job.jobId); lastBeat = 0; });
    }
    if (updatePending && !running.size) {
      say(`installing helper ${updateTo}: restarting`);
      stopping = true; killAllChildren(); await closeBrowser().catch(() => {}); await comp.close().catch(() => {});
      process.exit(RESTART_FOR_UPDATE);
    }
    await sleep(POLL_MS);
  } catch (e) {
    if (e.status === 401) rejected();
    announced = false;
    say(`cannot reach the Studio (${e.message}); retrying in ${Math.round(backoff / 1000)}s`);
    await sleep(backoff);
    backoff = Math.min(30_000, backoff * 2);
  }
}
