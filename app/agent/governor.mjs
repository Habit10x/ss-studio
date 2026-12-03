// Resource governor: decides how much of THIS computer the render agent may use, and when it must not take more work.
// Pure functions (everything they read is passed in) so the rules can be tested without stressing the machine.
import os from 'node:os';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';

// Share of the machine each performance level may use (CPU threads and memory).
export const LEVELS = { gentle: 0.25, balanced: 0.5, fast: 0.75, maximum: 1 };
// Rough memory cost, measured with scripts/perf-bench.mjs: one video (FFmpeg, spooled frames, buffers) and each page drawing it.
export const COST = { videoMb: 350, pageMb: 500 }; // measured on a 4-thread laptop: 1 page +350..975 MB, 2 pages +790..1350 MB for the whole machine
export const MAX_PAGES = 4;
const MB = 1048576;

// In a container (Docker, Railway) os.cpus() and os.totalmem() describe the HOST, not what this container may use. Use the
// limits the container really has: the CPU count the process may run on and the memory limit of its control group.
const hostLimit = (v) => (Number.isFinite(v) && v > 0 && v < 2 ** 50 ? v : Infinity); // 0 / huge numbers mean "no limit set"
const usableThreads = () => Math.max(1, (typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length) || 1);
const usableTotalBytes = () => Math.min(os.totalmem(), hostLimit(process.constrainedMemory?.()));
/**
 * Memory the computer could give a program, from the text of macOS `vm_stat`: free + inactive + speculative + purgeable pages.
 * macOS keeps otherwise idle memory as cache (counted as "inactive"), so os.freemem() reports a healthy Mac as nearly full
 * and the helper would never take a video. Returns bytes, or null when the text is not vm_stat output.
 */
export function parseVmStat(text) {
  const t = String(text || '');
  const size = /page size of (\d+) bytes/i.exec(t)?.[1];
  if (!size) return null;
  const pages = (label) => Number(new RegExp(String.raw`^${label}:\s+(\d+)`, 'im').exec(t)?.[1] ?? 0);
  const free = pages('Pages free'); const inactive = pages('Pages inactive'); const speculative = pages('Pages speculative'); const purgeable = pages('Pages purgeable');
  if (!free && !inactive) return null;
  return (free + inactive + speculative + purgeable) * Number(size);
}
let macCache = { at: 0, bytes: null };
const macAvailableBytes = () => {
  if (process.platform !== 'darwin') return null;
  if (Date.now() - macCache.at < 1500) return macCache.bytes;
  let bytes = null;
  try { bytes = parseVmStat(execFileSync('vm_stat', [], { encoding: 'utf8', timeout: 2000 })); } catch { /* fall back to os.freemem() */ }
  macCache = { at: Date.now(), bytes };
  return bytes;
};
const freeNow = () => macAvailableBytes() ?? os.freemem();
// (on macOS process.availableMemory() has the same too-low reading as os.freemem(), so it is not consulted there)
const usableFreeBytes = () => Math.min(freeNow(), process.platform === 'darwin' ? Infinity : hostLimit(process.availableMemory?.()), usableTotalBytes());

export const snapshot = () => {
  let freeMb = Math.round(usableFreeBytes() / MB);
  // test hook: a file holding a number of MB replaces the real free memory, so tests can simulate memory pressure
  const f = process.env.AGENT_TEST_FREE_MB_FILE;
  if (f) { try { const v = Number(readFileSync(f, 'utf8')); if (Number.isFinite(v)) freeMb = v; } catch { /* keep the real value */ } }
  return { threads: usableThreads(), totalMb: Math.round(usableTotalBytes() / MB), freeMb };
};

/** Memory that must always stay free for Windows/macOS and the person using the computer. */
export const reserveMb = (snap) => Math.max(768, Math.round(snap.totalMb * 0.08));
/** Free memory the computer keeps for itself while a video starts: smaller than the sizing reserve, so a normal 8 GB laptop with a browser open can still help. The watchdog (pressure) hands a video back if memory really runs out. */
export const holdbackMb = (snap) => Math.max(512, Math.round(snap.totalMb * 0.05));

export const videoCostMb = (pages) => COST.videoMb + pages * COST.pageMb;

/** Threads a render may use on a computer that also serves a website: all but one, so the website keeps answering while a video renders (0 = no limit, for a single thread). */
export const headroomThreads = (threads) => (threads > 1 ? threads - 1 : 0);

/**
 * How many videos at once ("slots") and how many pages drawing each, for a performance level and the machine's size.
 * `settings.pages` / `settings.slots` may be numbers to override the automatic choice. Always at least 1 x 1.
 */
export function plan(settings = {}, snap = snapshot()) {
  const level = LEVELS[settings.performance] ? settings.performance : 'balanced';
  const share = LEVELS[level];
  const threadBudget = Math.max(1, Math.floor(snap.threads * share));
  const memBudget = Math.max(0, Math.floor((snap.totalMb - reserveMb(snap)) * share));
  const pagesFixed = Number.isInteger(settings.pages) && settings.pages > 0;
  let pages = pagesFixed ? Math.min(settings.pages, 8) : Math.min(MAX_PAGES, threadBudget);
  const slotsAuto = !(Number.isInteger(settings.slots) && settings.slots > 0);
  let slots;
  if (slotsAuto) {
    // Several videos at once come first (that is what a batch needs): one video per thread of the budget, as many as memory
    // allows with one page each. `pages` is only the most pages a LONE video may draw with; admit() shares the threads out
    // per video when the next one is claimed.
    slots = Math.min(8, threadBudget);
    while (slots > 1 && slots * videoCostMb(1) > memBudget) slots--;
    while (pages > 1 && videoCostMb(pages) > memBudget) pages--;
  } else {
    slots = Math.min(settings.slots, 8);
    // shrink until it fits the memory budget: fewer videos first, then fewer pages
    while ((slots > 1 || pages > 1) && slots * videoCostMb(pages) > memBudget) {
      if (slots > 1) slots--; else pages--;
    }
  }
  // x264 threads for one video when all slots are busy; admit() gives a video more while fewer are running
  const encoderThreads = Math.max(1, Math.floor(threadBudget / slots));
  return { level, threadBudget, memBudget, pages, pagesFixed, slots, encoderThreads };
}

/** Pages and x264 threads a video starting now may use: the thread budget shared between it and the videos already running. */
export const shareFor = (p, runningCount) => {
  const fair = Math.max(1, Math.floor(p.threadBudget / (runningCount + 1)));
  // a page count chosen on purpose (setting or speed test) is used as given; only the automatic maximum is shared out
  return { pages: p.pagesFixed ? p.pages : Math.max(1, Math.min(p.pages, fair)), encoderThreads: fair };
};

/**
 * May the agent take one more video right now? `running` lists the videos it is rendering ([{ pages }]).
 * Memory is judged two ways: what is actually free (can lag, because a starting video has not allocated yet) and what
 * the running videos are expected to use, and the stricter wins.
 */
export function admit({ p, running, snap = snapshot(), diskGb = Infinity, onBattery = false, settings = {} }) {
  if (running.length >= p.slots) return { ok: false, reason: 'all video slots are busy' };
  if (settings.onlyWhenPluggedIn !== false && onBattery) return { ok: false, reason: 'on battery power (the setting "only when plugged in" is on; set onlyWhenPluggedIn to false to render anyway)' };
  if (diskGb < 3) return { ok: false, reason: `only ${diskGb.toFixed(1)} GB of disk space is free` };
  const committed = running.reduce((s, r) => s + videoCostMb(r.pages), 0);
  // room = what can still be used: judged by what is free now (can lag behind a video that is starting) and by what running videos are expected to use; the stricter wins
  const room = Math.min(snap.freeMb - holdbackMb(snap), snap.totalMb - reserveMb(snap) - committed);
  // when memory is tight, draw with fewer pages rather than refuse the video
  const share = shareFor(p, running.length);
  // a computer with nothing running takes one video on ONE page with a little less room than the careful estimate asks for (that
  // estimate was measured on a quiet laptop): a busy 8 GB laptop would otherwise never start anything. The watchdog still hands a video
  // back if memory really runs out.
  const need = (pages) => (running.length === 0 && pages === 1 ? Math.round(videoCostMb(1) * 0.6) : videoCostMb(pages));
  for (let pages = share.pages; pages >= 1; pages--) if (room >= need(pages)) return { ok: true, pages, encoderThreads: share.encoderThreads };
  return { ok: false, reason: `not enough free memory: ${Math.max(0, Math.round(snap.freeMb))} MB free, about ${need(1) + holdbackMb(snap)} MB needed (close browser tabs or other programs)` };
}

/** Memory pressure while rendering: 'ok', 'low' (stop taking new videos) or 'critical' (hand a video back). */
export function pressure(snap = snapshot()) {
  const floor = Math.max(400, Math.round(reserveMb(snap) * 0.5));
  if (snap.freeMb < Math.round(floor * 0.6)) return 'critical';
  if (snap.freeMb < floor) return 'low';
  return 'ok';
}

export async function diskFreeGb(dir = os.tmpdir()) {
  try { const s = await fs.statfs(dir); return (Number(s.bavail) * Number(s.bsize)) / 1073741824; } catch { return Infinity; }
}

const run = (cmd, args, ms = 8000) => new Promise((resolve) => {
  let out = '';
  let child;
  try { child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return resolve(''); }
  const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } resolve(out); }, ms);
  child.stdout.on('data', (d) => { out += d; });
  child.on('error', () => { clearTimeout(timer); resolve(''); });
  child.on('close', () => { clearTimeout(timer); resolve(out); });
});

/** Parses what each operating system says about power; separate so it can be tested with sample text. */
export function parseOnBattery(platform, text) {
  const s = String(text || '').trim();
  if (platform === 'win32') return s === '1'; // BatteryStatus 1 = discharging; anything else (AC, charging, empty = no battery) is plugged in
  if (platform === 'darwin') return /Battery Power/i.test(s);
  return /Discharging/i.test(s);
}

let powerCache = { at: 0, value: false };
/** True when a laptop is running on its battery. No battery (desktop) or an unknown answer counts as plugged in. Cached 30 s. */
export async function onBattery() {
  if (Date.now() - powerCache.at < 30_000) return powerCache.value;
  let value = false;
  if (process.platform === 'win32') {
    // Win32_Battery.BatteryStatus: 1 = discharging (on battery); 2 = on AC; 3..9 = charging / full / low-critical-on-AC. Empty = no battery.
    value = parseOnBattery('win32', await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_Battery | Select-Object -First 1).BatteryStatus']));
  } else if (process.platform === 'darwin') {
    value = parseOnBattery('darwin', await run('pmset', ['-g', 'batt']));
  } else {
    value = parseOnBattery('linux', await run('sh', ['-c', 'cat /sys/class/power_supply/BAT*/status 2>/dev/null']));
  }
  powerCache = { at: Date.now(), value };
  return value;
}
