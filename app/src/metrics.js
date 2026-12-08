// Render observability: one report per video (what ran, where, with which settings, how long each stage took, how busy the machine was),
// appended to metrics/renders.jsonl on the data volume and saved with the job. Read it back with GET /api/metrics (JSON or CSV).
import os from 'node:os';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DIRS, BIN, PERF, LIMITS } from './config.js';
import { snapshot } from '../agent/governor.mjs';
import { runProcess } from './ffmpeg.js';
import { canSee } from './people.js';

const MAX_FILE_BYTES = 5 * 1024 * 1024; // the file rotates to renders.1.jsonl past this (about 5000 reports)
const dirOf = () => path.join(DIRS.data, 'metrics');
const round = (n, d = 2) => (Number.isFinite(n) ? +n.toFixed(d) : null);
const readNum = (f) => { try { const v = Number(readFileSync(f, 'utf8').trim()); return Number.isFinite(v) ? v : null; } catch { return null; } };
const readText = (f) => { try { return readFileSync(f, 'utf8'); } catch { return null; } };

// ---------------------------------------------------------------- CPU and memory sampling
// In a container os.cpus() shows the whole host, so on Linux the container's own counters (cgroup) are used when present.
function cpuReader() {
  const v2 = readText('/sys/fs/cgroup/cpu.stat');
  if (v2 && /usage_usec/.test(v2)) return () => ({ usedUs: Number(/usage_usec (\d+)/.exec(readText('/sys/fs/cgroup/cpu.stat') || '')?.[1]) });
  const v1 = readNum('/sys/fs/cgroup/cpuacct/cpuacct.usage');
  if (v1 !== null) return () => ({ usedUs: (readNum('/sys/fs/cgroup/cpuacct/cpuacct.usage') ?? 0) / 1000 });
  return () => { let busy = 0; let total = 0; for (const c of os.cpus()) { const t = c.times; const all = t.user + t.nice + t.sys + t.idle + t.irq; total += all; busy += all - t.idle; } return { busy, total }; };
}
function memoryMb() {
  const cur = readNum('/sys/fs/cgroup/memory.current') ?? readNum('/sys/fs/cgroup/memory/memory.usage_in_bytes');
  if (cur !== null && cur < 2 ** 50) return cur / 1048576;
  return (os.totalmem() - os.freemem()) / 1048576;
}

/** Samples machine-wide CPU % (of the usable threads) and memory once a second until stop(), plus progress for a frames-over-time curve. */
export function startSampler({ progress, everyMs = 1000 } = {}) {
  const read = cpuReader();
  const threads = snapshot().threads;
  const t0 = performance.now();
  let prev = read();
  let prevT = performance.now();
  const samples = [];
  let memPeak = memoryMb();
  const tick = () => {
    const now = performance.now();
    const cur = read();
    let cpu = null;
    if (cur.usedUs !== undefined && prev.usedUs !== undefined && Number.isFinite(cur.usedUs)) cpu = ((cur.usedUs - prev.usedUs) / ((now - prevT) * 1000 * threads)) * 100;
    else if (cur.total !== undefined && cur.total > prev.total) cpu = ((cur.busy - prev.busy) / (cur.total - prev.total)) * 100;
    prev = cur; prevT = now;
    const mem = memoryMb();
    memPeak = Math.max(memPeak, mem);
    const p = progress?.();
    samples.push({ s: (now - t0) / 1000, cpu: cpu === null ? null : Math.max(0, Math.min(100, cpu)), frame: p?.frame ?? null, phase: p?.phase ?? null });
  };
  const iv = setInterval(tick, everyMs);
  iv.unref?.();
  return {
    stop() {
      clearInterval(iv);
      tick();
      const cpus = samples.map((x) => x.cpu).filter((x) => x !== null);
      const step = Math.max(1, Math.ceil(samples.length / 60)); // at most about 60 points saved
      return {
        cpuAvgPct: cpus.length ? round(cpus.reduce((a, b) => a + b, 0) / cpus.length, 1) : null,
        cpuPeakPct: cpus.length ? round(Math.max(...cpus), 1) : null,
        memPeakMb: Math.round(memPeak), samples: samples.length,
        timeline: samples.filter((_, i) => i % step === 0 || i === samples.length - 1).map((x) => ({ s: round(x.s, 1), frame: x.frame, phase: x.phase, cpu: x.cpu === null ? null : Math.round(x.cpu) })),
      };
    },
  };
}

// ---------------------------------------------------------------- the machine
let score = null; // { multi, single, at, key }
const keyOf = () => `${os.cpus()[0]?.model?.trim()}|${snapshot().threads}`;

/** Encoding speed of a fixed clip, in frames per second, with all threads and with one. A relative yardstick across machines. */
export async function measureSpeedScore() {
  const run = async (threads) => {
    const t = performance.now();
    const r = await runProcess(BIN.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-frames:v', threads === 1 ? '90' : '240', '-c:v', 'libx264', '-preset', 'veryfast', '-threads', String(threads), '-f', 'null', '-'], { signal: AbortSignal.timeout(60_000) });
    if (r.code !== 0) return null;
    return (threads === 1 ? 90 : 240) / ((performance.now() - t) / 1000);
  };
  const multi = await run(0);
  const single = await run(1);
  return { multi: round(multi, 1), single: round(single, 1), at: new Date().toISOString(), key: keyOf() };
}

/** Measures the score once per machine (kept in metrics/machine.json), waiting until nothing is rendering so it does not slow a video. */
export function scheduleSpeedScore(isBusy) {
  const file = path.join(dirOf(), 'machine.json');
  const go = async () => {
    try {
      try { const s = JSON.parse(await fs.readFile(file, 'utf8')); if (s.key === keyOf()) { score = s; return; } } catch { /* first run or a different machine */ }
      if (isBusy()) { setTimeout(go, 30_000).unref?.(); return; }
      score = await measureSpeedScore();
      await fs.mkdir(dirOf(), { recursive: true });
      await fs.writeFile(file, JSON.stringify(score));
    } catch { /* a missing score only leaves that field empty */ }
  };
  setTimeout(go, 15_000).unref?.();
}

export function machineInfo() {
  const c = os.cpus();
  const s = snapshot();
  return {
    host: os.hostname(), os: `${os.platform()} ${os.release()}`, node: process.version,
    cpuModel: c[0]?.model?.trim() || null, cpuMhz: c[0]?.speed || null,
    hostThreads: c.length, threads: s.threads, ramMb: s.totalMb, freeMbAtReport: s.freeMb,
    container: !!process.env.RAILWAY_ENVIRONMENT_ID || (readText('/sys/fs/cgroup/cpu.stat') !== null),
    speedScore: score ? { encodeFps: score.multi, encodeFpsOneThread: score.single } : null,
  };
}

// ---------------------------------------------------------------- the report
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o?.[k] ?? null]));

export function buildReport({ id, job, status, result, error, resources, queuedMs, wallMs, perf = {}, backlog = 1, runningAtStart = 0, sourceMeta, hybridReason = null, rendi = null, fellBack = [], where = 'server', machine }) {
  const t = result?.timings;
  const frames = result?.totalFrames ?? null;
  const total = wallMs / 1000;
  const hy = result?.hybrid;
  const fb = [...fellBack];
  if (hybridReason) fb.push(`fast renderer not used: ${hybridReason}`);
  if (rendi?.fellBack) fb.push('Rendi failed; encoded on this machine');
  return {
    v: 1, at: new Date().toISOString(), jobId: id, owner: job.owner || '', status,
    template: job.template?.id, templateVersion: job.template?.version, quality: job.request?.quality, where,
    machine: machine || machineInfo(),
    source: sourceMeta ? { seconds: round(sourceMeta.duration, 2), width: sourceMeta.width, height: sourceMeta.height, fps: round(sourceMeta.fps, 2), codec: sourceMeta.videoCodec, mb: round((sourceMeta.size || 0) / 1048576, 1) } : null,
    frames, outputSeconds: round(result?.duration, 2),
    settings: {
      engine: result?.engine ?? null, workers: result?.pages ?? perf.pages ?? 1, encoder: result?.encoder ?? null,
      encoderThreads: perf.encoderThreads ?? PERF.encoderThreads, x264Preset: result?.engine === 'hybrid' ? (PERF.hybridPreset ?? PERF.preset) : PERF.preset,
      videosAtOnce: LIMITS.renderConcurrency, runningAtStart, backlogAtStart: backlog, ffmpegBackend: PERF.ffmpegBackend,
      hybridCoveragePct: hy ? Math.round(hy.coverage * 100) : null, hybridVerifyWorst: hy ? round(hy.worstSimilarity, 4) : null,
    },
    seconds: {
      queued: round((queuedMs || 0) / 1000, 1), total: round(total, 1),
      decode: t?.seconds.decode ?? null, browserAndAssets: t?.seconds.browserAndAssets ?? null, draw: t?.seconds.draw ?? null, encodeFinish: t?.seconds.encodeFinish ?? null, verify: t?.seconds.verify ?? null,
      rendiRun: rendi?.runSeconds != null ? round(rendi.runSeconds, 1) : null, rendiUpload: rendi?.uploadMs != null ? round(rendi.uploadMs / 1000, 1) : null, rendiDownload: rendi?.downloadMs != null ? round(rendi.downloadMs / 1000, 1) : null,
    },
    rate: {
      framesPerSecond: frames && total > 0 ? round(frames / total, 2) : null,
      realtimeFactor: result?.duration && total > 0 ? round(result.duration / total, 2) : null,
      msPerFrame: t?.msPerFrame ?? null, screenshotKbPerFrame: t ? Math.round((t.screenshotBytesPerFrame || 0) / 1024) : null, spoolMb: t?.spoolMB ?? null,
    },
    resources: resources ? pick(resources, ['cpuAvgPct', 'cpuPeakPct', 'memPeakMb', 'samples', 'timeline']) : null,
    result: { outputMb: result?.info?.bytes ? round(result.info.bytes / 1048576, 2) : null, warnings: result?.warnings?.length ?? 0, fallbacks: fb },
    error: error ? { code: error.code || 'ERROR', message: String(error.message || error).slice(0, 300) } : null,
  };
}

/** One readable line for the job log. */
export function summaryLine(r) {
  const s = r.settings; const x = r.resources;
  return `Report: ${r.frames ?? '?'} frames in ${r.seconds.total}s = ${r.rate.framesPerSecond ?? '?'} frames/s (${r.rate.realtimeFactor ?? '?'}x real time); ${s.engine === 'hybrid' ? 'fast' : 'normal'} renderer, ${s.workers} worker page(s), ${s.encoder || '?'}; machine ${r.machine.threads} thread(s), ${Math.round(r.machine.ramMb / 1024 * 10) / 10} GB${x ? `; CPU avg ${x.cpuAvgPct ?? '?'}% (peak ${x.cpuPeakPct ?? '?'}%), machine memory peak ${Math.round((x.memPeakMb || 0) / 102.4) / 10} GB` : ''}${r.settings.backlogAtStart > 1 ? `; ${r.settings.backlogAtStart} videos in progress` : ''}`;
}

// ---------------------------------------------------------------- storage
let writing = Promise.resolve();
/** Appends one report (never throws: measuring must not break a render). */
export function recordReport(report) {
  writing = writing.then(async () => {
    try {
      await fs.mkdir(dirOf(), { recursive: true });
      const file = path.join(dirOf(), 'renders.jsonl');
      const size = await fs.stat(file).then((s) => s.size, () => 0);
      if (size > MAX_FILE_BYTES) await fs.rename(file, path.join(dirOf(), 'renders.1.jsonl')).catch(() => {});
      await fs.appendFile(file, `${JSON.stringify(report)}\n`);
    } catch { /* the report is still saved with the job */ }
  });
  return writing;
}

/** Newest first. `person` limits the list to that person's jobs (and unowned ones), like the job list. */
export async function readReports({ person, limit = 200 } = {}) {
  await writing;
  const out = [];
  for (const name of ['renders.jsonl', 'renders.1.jsonl']) {
    const text = await fs.readFile(path.join(dirOf(), name), 'utf8').catch(() => '');
    const lines = text.split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      try { const r = JSON.parse(lines[i]); if (person === undefined || canSee(r.owner, person)) out.push(r); } catch { /* a torn last line */ }
    }
    if (out.length >= limit) break;
  }
  return out;
}

const CSV_COLUMNS = [
  ['at', (r) => r.at], ['jobId', (r) => r.jobId], ['status', (r) => r.status], ['template', (r) => r.template], ['where', (r) => r.where],
  ['frames', (r) => r.frames], ['outputSeconds', (r) => r.outputSeconds], ['totalSeconds', (r) => r.seconds?.total], ['queuedSeconds', (r) => r.seconds?.queued],
  ['framesPerSecond', (r) => r.rate?.framesPerSecond], ['realtimeFactor', (r) => r.rate?.realtimeFactor],
  ['engine', (r) => r.settings?.engine], ['workers', (r) => r.settings?.workers], ['encoder', (r) => r.settings?.encoder], ['videosAtOnce', (r) => r.settings?.videosAtOnce], ['backlog', (r) => r.settings?.backlogAtStart],
  ['decodeSeconds', (r) => r.seconds?.decode], ['drawSeconds', (r) => r.seconds?.draw], ['encodeSeconds', (r) => r.seconds?.encodeFinish], ['verifySeconds', (r) => r.seconds?.verify], ['rendiRunSeconds', (r) => r.seconds?.rendiRun],
  ['screenshotMsPerFrame', (r) => r.rate?.msPerFrame?.screenshot], ['paintWaitMsPerFrame', (r) => r.rate?.msPerFrame?.waitForPaint],
  ['cpuAvgPct', (r) => r.resources?.cpuAvgPct], ['cpuPeakPct', (r) => r.resources?.cpuPeakPct], ['memPeakMb', (r) => r.resources?.memPeakMb],
  ['cpuModel', (r) => r.machine?.cpuModel], ['threads', (r) => r.machine?.threads], ['ramMb', (r) => r.machine?.ramMb], ['encodeFpsScore', (r) => r.machine?.speedScore?.encodeFps],
  ['fallbacks', (r) => (r.result?.fallbacks || []).join(' | ')], ['error', (r) => r.error?.message],
];
export function toCsv(reports) {
  const esc = (v) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [CSV_COLUMNS.map(([n]) => n).join(','), ...reports.map((r) => CSV_COLUMNS.map(([, f]) => esc(f(r))).join(','))].join('\n');
}
