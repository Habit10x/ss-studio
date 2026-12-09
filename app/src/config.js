// Central configuration: paths, ports, limits. Everything can be overridden by env vars.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEVELS, plan as planMachine, snapshot as machineSnapshot, headroomThreads } from '../agent/governor.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = (...p) => path.join(ROOT, ...p);

export const DIRS = {
  root: ROOT,
  data: process.env.STUDIO_DATA_DIR || dir('data'),
  outputs: process.env.STUDIO_OUTPUT_DIR || dir('outputs'),
  inputs: dir('inputs'),
  seed: dir('seed'),
  samples: dir('samples'),
  public: dir('public'),
  composition: dir('composition'),
  shared: dir('shared'),
};
DIRS.templates = path.join(DIRS.data, 'templates');
DIRS.assets = path.join(DIRS.data, 'assets');
DIRS.jobs = path.join(DIRS.data, 'jobs');
DIRS.batches = path.join(DIRS.data, 'batches');
DIRS.library = path.join(DIRS.data, 'library'); // catalogue caches and import reports of the shared library
DIRS.library = path.join(DIRS.data, 'library'); // catalogue caches and import reports of the shared library

export const BIN = {
  ffmpeg: process.env.FFMPEG_PATH || 'ffmpeg',
  ffprobe: process.env.FFPROBE_PATH || 'ffprobe',
};

export const VIDEO = { width: 1080, height: 1920, fps: 30, crf: 20, previewWidth: 360, previewHeight: 640 };

// Where the servers listen. Default is this machine only. A non-loopback BIND_HOST (for example 0.0.0.0 inside
// Docker) is refused at startup unless STUDIO_PASSWORD is set (see server.js).
export const HOST = process.env.BIND_HOST || '127.0.0.1';
export const IS_LOOPBACK_BIND = ['127.0.0.1', 'localhost', '::1'].includes(HOST);
export const PORTS = {
  admin: Number(process.env.PORT || 3000),
  composition: Number(process.env.COMPOSITION_PORT || 3001),
};

// Optional hosted deployment. PUBLIC_URL is the https address of the Studio UI, COMPOSITION_PUBLIC_URL the
// separate address (different origin) that runs template code. Both must be set together behind a reverse proxy.
const urlOrNull = (v) => { try { return v ? new URL(v) : null; } catch { throw new Error(`Invalid URL in environment: ${v}`); } };
// SINGLE_ORIGIN (no domain of your own): on Railway or Render the generated address is picked up automatically
export const SINGLE_ORIGIN = process.env.SINGLE_ORIGIN === '1';
const railwayAddress = SINGLE_ORIGIN && process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '';
const renderAddress = SINGLE_ORIGIN && process.env.RENDER_EXTERNAL_URL ? process.env.RENDER_EXTERNAL_URL : '';
export const PUBLIC = {
  admin: urlOrNull(process.env.PUBLIC_URL || railwayAddress || renderAddress),
  composition: urlOrNull(process.env.COMPOSITION_PUBLIC_URL),
  trustProxy: process.env.TRUST_PROXY === '1',
};

// Employee accounts (a username and password each): on when an administrator is named (STUDIO_ADMIN_USER) or STUDIO_AUTH=users.
// Then every video belongs to its employee's username, and by default it renders ONLY on that employee's own computer.
export const ACCOUNTS = !!process.env.STUDIO_ADMIN_USER || process.env.STUDIO_AUTH === 'users';
export const AUTH = {
  accounts: ACCOUNTS,
  adminUser: process.env.STUDIO_ADMIN_USER || '',
  adminPassword: process.env.STUDIO_ADMIN_PASSWORD || '',
  resetAdminPassword: process.env.STUDIO_ADMIN_RESET === '1', // sets the administrator's password again at start-up (to get back in)
  password: process.env.STUDIO_PASSWORD || '',
  sessionHours: Math.max(1, Number(process.env.STUDIO_SESSION_HOURS || 12)),
  secureCookie: process.env.COOKIE_SECURE === '1' || PUBLIC.admin?.protocol === 'https:',
};

// One public port for both the app and the template sandbox (Railway and similar hosts): the composition origin is
// served by the same process and told apart by its hostname. Requires PUBLIC_URL and COMPOSITION_PUBLIC_URL.
export const SINGLE_PORT = process.env.SINGLE_PORT === '1';

// Chromium inside Docker usually cannot create its own sandbox as a non-root user. Template code is trusted
// operator code either way (see README), so this is an accepted trade-off that must be switched on explicitly.
export const CHROMIUM_NO_SANDBOX = process.env.CHROMIUM_NO_SANDBOX === '1';

// How many videos this server renders at once. RENDER_CONCURRENCY=auto (the default) sizes it to the machine: the share of CPU
// threads and memory given by RENDER_PERFORMANCE (gentle 25%, balanced 50%, fast 75%, maximum 100%; default fast), one drawing
// page per video, never more than 8. A number fixes it exactly. In auto mode a new video also waits while memory is tight.
const concurrencyEnv = String(process.env.RENDER_CONCURRENCY ?? 'auto').trim().toLowerCase();
export const RENDER_AUTO = concurrencyEnv === 'auto' || concurrencyEnv === '';
const perfLevel = LEVELS[String(process.env.RENDER_PERFORMANCE || '').toLowerCase()] ? String(process.env.RENDER_PERFORMANCE).toLowerCase() : 'fast';
export const RENDER_PLAN = planMachine({ performance: perfLevel, pages: 1 });
const renderConcurrency = RENDER_AUTO ? RENDER_PLAN.slots : Math.max(1, Math.floor(Number(concurrencyEnv)) || 1);

export const LIMITS = {
  maxVideoBytes: Number(process.env.MAX_VIDEO_BYTES || 2 * 1024 ** 3),
  maxAudioBytes: 200 * 1024 ** 2,
  maxImageBytes: 25 * 1024 ** 2,
  maxFontBytes: 10 * 1024 ** 2,
  maxMotionBytes: 128 * 1024,
  maxMotionBytes: 128 * 1024,
  maxCsvBytes: 10 * 1024 ** 2,
  maxSourceSeconds: Number(process.env.MAX_SOURCE_SECONDS || 180),
  maxTotalSeconds: Number(process.env.MAX_TOTAL_SECONDS || 240),
  maxDimension: 8192,
  maxBatchRows: 500,
  renderConcurrency,
  remoteImport: (process.env.REMOTE_IMPORT || 'on') !== 'off',
  remoteImportTimeoutMs: 20000,
  remoteImportMaxRedirects: 5,
};

// Who renders: 'server' (this process, the default), 'agent' (only render agents on other computers, the server never
// renders), or 'auto' (an agent when one is online, otherwise this server). See docs/AGENT.md.
const mode = String(process.env.RENDER_MODE || 'server').toLowerCase(); // the server renders (with the FFmpeg step on Rendi when RENDI_API_KEY is set); RENDER_MODE=auto or agent lets each person's own computer render instead
if (!['server', 'agent', 'auto'].includes(mode)) throw new Error(`RENDER_MODE must be server, agent or auto (got "${mode}")`);
export const RENDER = {
  mode,
  leaseSeconds: Math.max(5, Number(process.env.AGENT_LEASE_SECONDS || 90)), // a claimed job returns to the queue if its agent goes silent this long
  onlineSeconds: Math.max(5, Number(process.env.AGENT_ONLINE_SECONDS || 30)),
  maxOutputBytes: Number(process.env.MAX_OUTPUT_BYTES || 4 * 1024 ** 3),
  pairDays: Math.min(30, Math.max(1, Number(process.env.PAIR_CODE_DAYS || 7))), // how long an unused connection code works (it works once)
  minAgentVersion: process.env.AGENT_MIN_VERSION || '1.1.0',                                                       // older installed helpers are told to reinstall
  // where the website's "Download" button points for Windows; set INSTALLER_URL to host the installer elsewhere
  installerUrl: /^https?:\/\//.test(process.env.INSTALLER_URL || '') ? process.env.INSTALLER_URL : 'https://github.com/Habit10x/ss-studio/releases/latest/download/SpeakSharp-Render-Setup.exe',
};

// How one video is drawn and encoded on THIS machine. The defaults keep today's behaviour (one page, CPU encoder);
// the render agent raises them to fit the computer it runs on (agent/governor.mjs).
const clampInt = (v, def, lo, hi) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def; };
const encoderMode = String(process.env.RENDER_ENCODER || 'cpu').toLowerCase();
if (!['cpu', 'auto', 'gpu'].includes(encoderMode)) throw new Error(`RENDER_ENCODER must be cpu, auto or gpu (got "${encoderMode}")`);
export const PERF = {
  pages: clampInt(process.env.RENDER_PAGES, 1, 1, 8),            // browser pages drawing frames of ONE video at the same time
  batchFrames: clampInt(process.env.RENDER_BATCH_FRAMES, 8, 1, 64), // consecutive frames a page takes at a time
  encoder: encoderMode,                                           // cpu = x264, auto = GPU when a test encode works, gpu = same but warns when none
  // threads x264 (and the fast renderer's FFmpeg filters) may use. 0 = let FFmpeg decide. A server on a public address (Railway) also serves the website,
  // and a render that takes every CPU makes the site time out and restart, so it leaves one thread free; on your own computer (loopback) nothing changes.
  encoderThreads: clampInt(process.env.RENDER_ENCODER_THREADS, IS_LOOPBACK_BIND ? 0 : headroomThreads(machineSnapshot().threads), 0, 64),
  // universal = the browser draws and captures every frame; auto = also try the hybrid renderer (FFmpeg builds the steady
  // stretches from a few captured layers) for templates it can reproduce, verified against the browser's render
  engine: ['universal', 'auto', 'hybrid'].includes(String(process.env.RENDER_ENGINE || '').toLowerCase()) ? String(process.env.RENDER_ENGINE).toLowerCase() : 'auto',
  // where the hybrid renderer's FFmpeg step runs: auto = on Rendi (cloud) when RENDI_API_KEY is set, otherwise here; rendi = same but warns
  // when there is no key; local = always here. If Rendi fails for any reason the step runs here instead.
  ffmpegBackend: ['auto', 'rendi', 'local'].includes(String(process.env.RENDER_FFMPEG || '').toLowerCase()) ? String(process.env.RENDER_FFMPEG).toLowerCase() : 'auto',
  // x264 speed/size trade-off for final videos: slower presets make smaller files at the same picture quality (CRF)
  preset: ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow'].includes(String(process.env.RENDER_X264_PRESET || '').toLowerCase()) ? String(process.env.RENDER_X264_PRESET).toLowerCase() : 'medium',
  // the hybrid renderer's encode is its bottleneck. Measured on a 20 s T01 (2-core laptop): the FFmpeg step takes 14.2 s on 'fast' and 8.6 s on
  // 'veryfast' (-39%); against the normal render the whole-video SSIM is 0.99752 (medium), 0.99748 (fast), 0.99700 (veryfast), and the file is 10% smaller
  // than 'fast'. ('superfast' is no quicker to a useful degree and its file is 60% bigger.) RENDER_X264_PRESET overrides both renderers.
  hybridPreset: process.env.RENDER_X264_PRESET ? undefined : 'veryfast',
  // the normal renderer does not draw a frame again when its look and source picture equal the frame before (checked on the ends of each stretch)
  dedupe: process.env.RENDER_DEDUPE !== '0',
  prefetch: process.env.RENDER_PREFETCH !== '0',                          // the page loads the next source frames while it captures the current one (same pixels, less waiting)
  capture: process.env.RENDER_CAPTURE === 'jpeg' ? 'jpeg' : 'png',          // how each drawn frame leaves the browser: lossless PNG, or JPEG (cheaper to produce)
  jpegQuality: clampInt(process.env.RENDER_JPEG_QUALITY, 95, 50, 100),
};

export const ENGINE_VERSION = '1.0.0';
