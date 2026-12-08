// Renderer: normalise the source -> spool frames -> drive the composition page frame by frame in an isolated
// Chromium context -> pipe PNG (or JPEG for preview quality) frames into FFmpeg -> verify -> atomic move.
// Never uses screen recording or arbitrary browser video seeking: every output frame is rendered explicitly.
import { chromium } from 'playwright';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { VIDEO, LIMITS, PERF, CHROMIUM_NO_SANDBOX, SINGLE_PORT } from './config.js';
import { EMBEDDED_LOCAL_HOST } from './composition-server.js';
import { rendiEnabled } from './rendi.js';
import { RenderError, CancelledError } from './errors.js';
import { usedFontAssets } from './font-use.js';
import { moveFileAtomic, redactUrl } from './store.js';
import { spoolFrames, spoolSelected, extractFrame, buildAudioPlan, startEncoder, verifyOutput, frameName, chooseEncoder, probeMedia } from './ffmpeg.js';
import { planHybrid, pickSamples, sourceFramesNeeded, captureHybridInputs, browserJobs, captureBrowserFrames, composeHybrid, prepareVerify, verifyHybrid } from './hybrid.js';

// ---------------------------------------------------------------- browser lifecycle
let browserPromise = null;
// An idle browser keeps its memory for nothing. A while after the last render (BROWSER_IDLE_SECONDS, default 30; 0 = never) it is
// closed and the next render starts it again (about a second). The wait lets a batch reuse one browser from video to video, and the
// browser is never closed while a page is open.
const IDLE_MS = Math.max(0, Number(process.env.BROWSER_IDLE_SECONDS ?? 30)) * 1000;
let lastUse = 0;
let idleTimer = null;
function scheduleIdleClose() {
  if (!IDLE_MS) return;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(async () => {
    const p = browserPromise;
    if (!p) return;
    let b;
    try { b = await p; } catch { return; }
    if (Date.now() - lastUse < IDLE_MS || b.contexts().length) { scheduleIdleClose(); return; } // used again, or a page is open
    await closeBrowser();
  }, IDLE_MS + 300);
  idleTimer.unref?.();
}
/** Call when work with the browser has ended: starts the idle countdown. */
export function browserIdle() { lastUse = Date.now(); scheduleIdleClose(); }

export async function getBrowser() {
  lastUse = Date.now();
  scheduleIdleClose();
  if (!browserPromise) {
    browserPromise = chromium.launch({
      args: ['--force-color-profile=srgb', '--font-render-hinting=none', '--hide-scrollbars', '--disable-gpu', '--autoplay-policy=no-user-gesture-required',
        '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
        ...(CHROMIUM_NO_SANDBOX ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
        // single-port hosting: the sandbox host name used by the renderer resolves to this machine
        ...(SINGLE_PORT ? [`--host-resolver-rules=MAP ${EMBEDDED_LOCAL_HOST} 127.0.0.1`] : [])],
    }).then((b) => { b.on('disconnected', () => { browserPromise = null; }); return b; }).catch((e) => { browserPromise = null; throw new RenderError('BROWSER_FAILED', `Could not start Chromium: ${e.message}. Run "npx playwright install chromium".`); });
  }
  const b = await browserPromise;
  if (!b.isConnected()) { browserPromise = null; return getBrowser(); }
  return b;
}
export async function closeBrowser() {
  clearTimeout(idleTimer);
  if (!browserPromise) return;
  const p = browserPromise;
  browserPromise = null;
  try { await (await p).close(); } catch { /* already gone */ }
}

// ---------------------------------------------------------------- helpers
const firstLine = (e) => String(e?.message || e).replace(/^page\.evaluate:\s*/, '').replace(/^Error:\s*/, '').split('\n')[0];

/** Ids of the font assets a template actually uses (same rule the renderer applies), so an agent downloads only those. */
export function usedFontIds(assets, template, config, params) {
  return usedFontAssets(assets, template, config, params).map((a) => a.id);
}

function selectFonts(assets, template, config, token, params) {
  const out = [];
  for (const a of usedFontAssets(assets, template, config, params)) {
    const ext = path.extname(a.path).toLowerCase();
    out.push({ id: a.id, family: a.family, weight: a.weight || 400, style: a.style || 'normal', url: `/s/${token}/assets/${a.id}`, format: ext === '.woff2' ? 'woff2' : ext === '.woff' ? 'woff' : ext === '.otf' ? 'opentype' : 'truetype' });
  }
  return out;
}

/** Motion presets (small JSON library assets) a template uses, by id, so ctx.motion() / ctx.animate() can read them synchronously. */
function motionPresets(assets, config, params) {
  const ids = new Set([...(config.requiredAssets || []), ...(config.optionalAssets || []), ...Object.values(params || {}).filter((v) => typeof v === 'string')]);
  const out = {};
  for (const id of ids) {
    const a = assets[id];
    if (a?.kind !== 'motion') continue;
    try { out[id] = JSON.parse(readFileSync(a.path, 'utf8')); } catch (e) { throw new RenderError('BAD_ASSET', `The motion preset "${id}" could not be read: ${e.message}`); }
  }
  return out;
}

function buildPayload({ token, template, config, inputs, params, frameCount, source, assets, fonts, prefetch = false }) {
  const used = {};
  for (const id of [...(config.requiredAssets || []), ...(config.optionalAssets || [])]) {
    const a = assets[id];
    if (!a) {
      if ((config.requiredAssets || []).includes(id)) throw new RenderError('MISSING_ASSET', `The template needs the library asset "${id}", which is missing. Import it in the Shared Library.`);
      continue;
    }
    used[id] = { url: `/s/${token}/assets/${id}`, kind: a.kind, name: a.name };
  }
  return {
    template: { html: template.html, css: template.css },
    config: { layoutChecks: config.layoutChecks || [] },
    inputs, params, fonts, prefetch: !!prefetch,
    assets: used, motions: motionPresets(assets, config, params),
    source: { duration: frameCount / VIDEO.fps, width: source.meta.width, height: source.meta.height, hasAudio: !!source.meta.hasAudio, fps: VIDEO.fps, frameCount },
  };
}

function sessionAssetFiles(assets, config, fonts) {
  const files = new Map();
  for (const id of [...(config.requiredAssets || []), ...(config.optionalAssets || [])]) if (assets[id]) files.set(id, { path: assets[id].path, mime: assets[id].mime });
  for (const f of fonts) files.set(f.id, { path: assets[f.id].path, mime: assets[f.id].mime });
  return files;
}

/** Validates the template's audio events and resolves them to files. */
export function resolveAudioEvents(rawEvents, { assets, total }) {
  const warnings = [];
  const events = [];
  if (rawEvents.length > 64) throw new RenderError('BAD_AUDIO_EVENTS', 'getAudioEvents returned more than 64 events');
  rawEvents.forEach((e, n) => {
    const where = `audio event ${n}`;
    if (!e || typeof e !== 'object' || typeof e.assetId !== 'string') throw new RenderError('BAD_AUDIO_EVENTS', `${where}: assetId is required`);
    const num = (k, def, lo = -Infinity, hi = Infinity) => {
      const v = e[k] === undefined || e[k] === null ? def : e[k];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new RenderError('BAD_AUDIO_EVENTS', `${where}: ${k} must be a number between ${lo} and ${hi}`);
      return v;
    };
    const start = num('start', 0, 0, 3600);
    const offset = num('offset', 0, 0, 3600);
    const volume = num('volume', 1, 0, 4);
    const fadeIn = num('fadeIn', 0, 0, 60);
    const fadeOut = num('fadeOut', 0, 0, 60);
    const duration = num('duration', total - start, 0, 3600);
    const asset = assets[e.assetId];
    if (!asset) {
      if (e.required) throw new RenderError('MISSING_ASSET', `${where}: required audio asset "${e.assetId}" is missing`);
      warnings.push(`${where}: optional asset "${e.assetId}" is missing, so that sound is omitted (silence)`);
      return;
    }
    if (asset.kind !== 'music' && asset.kind !== 'sfx' && asset.kind !== 'audio') throw new RenderError('BAD_AUDIO_EVENTS', `${where}: asset "${e.assetId}" is not audio`);
    if (volume <= 0) { warnings.push(`${where}: volume is 0, so "${e.assetId}" is skipped`); return; }
    if (start >= total - 1e-6) { warnings.push(`${where}: starts after the end of the video and is skipped`); return; }
    if (duration <= 0) return;
    const gain = Number.isFinite(asset.gainDb) ? 10 ** (asset.gainDb / 20) : 1; // pack audio is levelled at import (see computeGainDb); uploads have no gainDb
    events.push({ path: asset.path, assetId: e.assetId, start, offset, duration: Math.min(duration, total - start), volume: Math.min(4, volume * gain), loop: e.loop === true, fadeIn, fadeOut, fileDuration: asset.meta?.duration || 0 });
  });
  return { events, warnings };
}

async function freeBytes(dir) {
  try { const s = await fs.statfs(dir); return Number(s.bavail) * Number(s.bsize); } catch { return Infinity; }
}

async function ensureDisk(workDir, frames, meta) {
  const px = Math.min(meta.width * meta.height, VIDEO.width * VIDEO.height);
  const need = frames * px * 1.2 + 500 * 1024 * 1024; // PNG of natural footage is roughly 1 byte per pixel
  await fs.mkdir(workDir, { recursive: true });
  const free = await freeBytes(workDir);
  if (free < need) throw new RenderError('INSUFFICIENT_DISK', `Not enough free disk space to decode this video: about ${(need / 1e9).toFixed(1)} GB needed, ${(free / 1e9).toFixed(1)} GB free`);
}

function makeContextGuard(origin, token, blocked) {
  const allowedStatic = new Set(['/runner.html', '/runner.js', '/vendor/anime.esm.min.js', '/shared/sanitize.js', '/shared/segments.js']);
  return (route) => {
    const url = route.request().url();
    let ok = false;
    try {
      const u = new URL(url);
      ok = u.origin === origin && (allowedStatic.has(u.pathname) || u.pathname.startsWith(`/s/${token}/`));
    } catch { ok = false; }
    if (ok) return route.continue();
    blocked.push(redactUrl(url));
    return route.abort('blockedbyclient');
  };
}

async function openPage(browser, comp, token, log, blocked) {
  const context = await browser.newContext({ viewport: { width: VIDEO.width, height: VIDEO.height }, deviceScaleFactor: 1, serviceWorkers: 'block', acceptDownloads: false });
  await context.route('**/*', makeContextGuard(comp.origin, token, blocked));
  const page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') log(m.type() === 'error' ? 'error' : 'warn', `template console: ${m.text().slice(0, 300)}`); });
  page.on('pageerror', (e) => log('error', `template error: ${String(e.message).slice(0, 300)}`));
  await page.goto(comp.runnerUrl(token, 'export'), { waitUntil: 'load' });
  try { await page.evaluate(() => window.__runner.ready); } catch (e) { await context.close().catch(() => {}); throw new RenderError('TEMPLATE_ERROR', firstLine(e)); }
  const info = await page.evaluate(() => window.__runner.info());
  return { context, page, info };
}

async function capture(cdp, quality, shot = { format: 'png' }) {
  const clip = { x: 0, y: 0, width: VIDEO.width, height: VIDEO.height, scale: 1 };
  const r = quality === 'preview'
    ? await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 82, clip })
    : shot.format === 'jpeg'
      ? await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: shot.jpegQuality, clip })
      : await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, clip });
  return Buffer.from(r.data, 'base64');
}

const noopLog = () => {};

/**
 * Tries the hybrid renderer (see hybrid.js). Returns { ok: true, ... } with the finished MP4 at tmpOut, or { ok: false } after
 * logging why, in which case the caller renders the normal way. A hybrid result that does not match the browser is discarded.
 */
async function attemptHybrid({ page, browser, comp, token, blocked, contexts, info, totalFrames, total, frameCount, source, audioPlan, o, framesDir, workDir, tmpOut, layout, log, signal, onProgress, encoderMode, quality }) {
  const plan = await planHybrid(page, { totalFrames, frameCount, sourceSize: source.meta });
  if (!plan.ok) { log('info', `Fast renderer not used: ${plan.reason}`); return { ok: false, probe: plan.probe }; }
  const kinds = Object.entries(plan.kinds).filter(([, n]) => n).map(([k, n]) => `${n} ${{ layer: 'layered', const: 'repeated', hidden: 'picture-only' }[k]}`).join(', ');
  log('info', `Fast renderer: ${plan.statics.length} steady stretch(es) (${kinds}) cover ${Math.round(plan.coverage * 100)}% of the frames; the other ${plan.browserFrames} frames are drawn by the browser (looked at the template in ${(plan.probeMs / 1000).toFixed(1)}s)`);
  const cdp = await contexts[0].newCDPSession(page);
  const hdir = path.join(workDir, 'hybrid');
  let prep = null;
  try {
    const samples = pickSamples(plan);
    // decoding the source for the browser's own frames and capturing the layers are independent: do them at the same time
    const tStep = [performance.now()];
    const [, files] = await Promise.all([spoolSelected(source.path, source.meta, framesDir, sourceFramesNeeded(plan, frameCount, samples), { signal }), captureHybridInputs({ page, cdp, plan, dir: hdir, signal })]);
    tStep.push(performance.now());
    onProgress({ phase: 'render', frame: 0, total: totalFrames });
    // the frames only the browser can draw (animations, and one frame of each repeated stretch): on several pages when there are many
    const jobs = browserJobs({ plan, files, dir: hdir });
    const workers = [{ page, cdp }];
    const wanted = Math.max(1, Math.min(o.pages ?? PERF.pages, Math.floor(jobs.length / 12)));
    if (wanted > 1) {
      const extra = await Promise.allSettled(Array.from({ length: wanted - 1 }, () => openPage(browser, comp, token, () => {}, blocked)));
      for (const r of extra) {
        if (r.status !== 'fulfilled') continue;
        contexts.push(r.value.context);
        if (r.value.info.totalFrames === totalFrames) workers.push({ page: r.value.page, cdp: await r.value.context.newCDPSession(r.value.page) });
      }
    }
    await captureBrowserFrames({ workers, jobs, dir: hdir, signal });
    tStep.push(performance.now());
    // the template's layout checks (text outside the picture, declared overlaps), at its own checkpoints
    for (const c of info.checkpoints) {
      await page.evaluate((k) => window.__runner.hybrid.prepare(k), Math.round(c.t * VIDEO.fps));
      for (const w of await page.evaluate((n) => window.__runner.checkLayout(n), c.name)) layout.set(w.message, w);
    }
    await page.evaluate(() => window.__runner.hybrid.show('normal'));
    const choice = await chooseEncoder(encoderMode, quality);
    if (choice.note) log('warn', choice.note);
    if (choice.encoder.gpu) log('info', `Encoding on the GPU (${choice.encoder.label})`);
    const drawnAt = performance.now();
    // the browser is idle while FFmpeg encodes: draw the check's reference frames meanwhile (they do not need the finished MP4)
    prep = prepareVerify({ page, cdp, samples, dir: path.join(hdir, 'verify'), signal });
    prep.catch(() => {});
    const compose = (remote) => composeHybrid({ plan, files, changingDir: path.join(hdir, 'full'), source, outFile: tmpOut, total, totalFrames, audioPlan, video: choice.encoder, threads: o.encoderThreads ?? PERF.encoderThreads, signal, remote, onProgress: (f) => onProgress({ phase: 'render', frame: Math.min(f, totalFrames), total: totalFrames }) });
    const useRendi = PERF.ffmpegBackend !== 'local' && rendiEnabled();
    if (PERF.ffmpegBackend === 'rendi' && !rendiEnabled()) log('warn', 'RENDER_FFMPEG=rendi but RENDI_API_KEY is not set: encoding on this computer');
    let remoteStats = null;
    if (useRendi) {
      log('info', 'Encoding on Rendi (cloud); this step shows no frame counter until it finishes');
      try {
        remoteStats = await compose(true);
        log('info', `Encoded on Rendi (cloud): FFmpeg ran ${Number(remoteStats.runSeconds).toFixed(1)} s on ${remoteStats.vcpu} vCPU; upload ${(remoteStats.uploadMs / 1000).toFixed(1)} s (${(remoteStats.uploadedBytes / 1048576).toFixed(1)} MB), download ${(remoteStats.downloadMs / 1000).toFixed(1)} s`);
      } catch (e) {
        if (e instanceof CancelledError || signal?.aborted) throw e;
        log('warn', `Rendi could not encode this video (${firstLine(e)}); encoding on this computer instead`);
        await fs.rm(tmpOut, { force: true }).catch(() => {});
      }
    }
    else if (PERF.ffmpegBackend === 'auto') log('info', 'Encoding on this server (Rendi is not set up: add RENDI_API_KEY, or it was refused a moment ago)');
    if (!remoteStats) await compose(false);
    const encodedAt = performance.now();
    onProgress({ phase: 'verify', frame: totalFrames, total: totalFrames });
    const prepared = await prep;
    const sec = (a, b) => ((b - a) / 1000).toFixed(1);
    log('info', `Fast renderer steps: source pictures + layers ${sec(tStep[0], tStep[1])}s, ${jobs.length} browser frames on ${workers.length} page(s) ${sec(tStep[1], tStep[2])}s, FFmpeg ${sec(drawnAt, encodedAt)}s`);
    const v = await verifyHybrid({ page, cdp, outFile: tmpOut, samples, dir: path.join(hdir, 'verify'), signal, prepared });
    if (!v.ok) { log('warn', `The fast render did not match the browser's own render (similarity ${v.worst.toFixed(4)} at its worst, up to ${v.worstGap.toFixed(4)} below what a normal render reaches); rendering the normal way instead`); if (process.env.RENDER_HYBRID_DEBUG !== '1') await fs.rm(tmpOut, { force: true }); return { ok: false, probe: plan.probe }; }
    log('info', `Fast render verified against the browser on ${v.results.length} frames: never more than ${Math.max(0, v.worstGap).toFixed(4)} below what a normal render reaches (lowest similarity ${v.worst.toFixed(4)})`);
    return { ok: true, choice, plan, verify: v, drawnAt, encodedAt };
  } catch (e) {
    await prep?.catch(() => {}); // the page is used again by the normal renderer: let the check's drawing finish first
    if (e instanceof CancelledError || signal?.aborted) throw e;
    log('warn', `The fast renderer could not be used (${firstLine(e)}); rendering the normal way instead`);
    await fs.rm(tmpOut, { force: true }).catch(() => {});
    return { ok: false, probe: plan.probe };
  } finally { if (process.env.RENDER_HYBRID_DEBUG === '1') { const keep = path.join(workDir, '..', 'hybrid-debug'); await fs.rm(keep, RM_RETRY_HYBRID).catch(() => {}); await fs.cp(hdir, keep, { recursive: true }).catch(() => {}); if (await fs.stat(tmpOut).then(() => true, () => false)) await fs.copyFile(tmpOut, path.join(keep, 'hybrid-output.mp4')); log('info', `Hybrid debug files kept in ${keep}`); } else await fs.rm(hdir, RM_RETRY_HYBRID).catch(() => {}); }
}
const RM_RETRY_HYBRID = { recursive: true, force: true, maxRetries: 12, retryDelay: 250 };

/** Seconds per stage (wall clock) and milliseconds per frame (summed over pages, so with several pages they add up to more than the wall time). */
function summarise(mark, prof, frames, pages) {
  const s = (a, b) => +(((mark[b] ?? mark[a]) - mark[a]) / 1000).toFixed(2);
  const perFrame = (ms) => +(ms / Math.max(1, frames)).toFixed(2);
  return {
    seconds: { decode: +((mark.decoded - mark.start) / 1000).toFixed(2), browserAndAssets: s('decoded', 'ready'), draw: s('ready', 'drawn'), encodeFinish: s('drawn', 'encoded'), verify: s('encoded', 'verified'), total: +((mark.verified - mark.start) / 1000).toFixed(2) },
    msPerFrame: { runTemplate: perFrame(prof.render), waitForPaint: perFrame(prof.settle), applySourceFrame: perFrame(prof.apply), pageCall: perFrame(prof.frame), screenshot: perFrame(prof.capture), feedEncoder: perFrame(prof.write) },
    screenshotBytesPerFrame: Math.round(prof.bytes / Math.max(1, frames)), spoolMB: Math.round(prof.spoolBytes / 1048576),
    frames, pages,
  };
}

const drawError = (e, i) => {
  const msg = firstLine(e);
  return new RenderError(/crash|closed|disconnected|Target page/i.test(msg) ? 'BROWSER_CRASHED' : 'TEMPLATE_ERROR', `renderAt failed at frame ${i}: ${msg}`);
};

/**
 * Draws all frames with several pages at once. A frame is a pure function of its number, so any page can draw any
 * frame: pages take small batches of consecutive frames from a shared counter, finished frames wait in a bounded
 * buffer, and ONE writer hands them to the encoder strictly in order. The output is the same as drawing them one by one.
 */
async function drawParallel({ workers, totalFrames, batch, quality, shot: shotOpt, signal, encoder, onProgress, checkpointAt, layout, prof, reuse }) {
  const windowFrames = workers.length * batch * 2; // frames claimed but not yet written: bounds memory
  let nextStart = 0;
  let written = 0;
  let failure = null;
  const ready = new Map();
  let gate = Promise.withResolvers();
  const changed = () => gate.promise;
  const notify = () => { const old = gate; gate = Promise.withResolvers(); old.resolve(); };
  const fail = (e) => { failure ||= e; notify(); };

  const draw = async (w) => {
    while (!failure) {
      while (!failure && nextStart < totalFrames && nextStart - written >= windowFrames) await changed();
      if (failure || nextStart >= totalFrames) return;
      const start = nextStart;
      const end = Math.min(totalFrames, start + batch);
      nextStart = end;
      for (let i = start; i < end; i++) {
        if (signal?.aborted) throw new CancelledError();
        if (failure) return;
        if (reuse?.[i]) continue; // a repeat of the frame before: the writer sends that one again
        const t1 = performance.now();
        const fr = await w.page.evaluate((n) => window.__runner.renderFrame(n), i).catch((e) => { throw drawError(e, i); });
        if (checkpointAt.has(i)) {
          const name = checkpointAt.get(i);
          for (const x of await w.page.evaluate((n) => window.__runner.checkLayout(n), name)) layout.set(x.message, x);
        }
        const t2 = performance.now();
        const shot = await capture(w.cdp, quality, shotOpt);
        prof.frame += t2 - t1; prof.capture += performance.now() - t2; prof.bytes += shot.length;
        if (fr?.ms) { prof.apply += fr.ms.apply; prof.render += fr.ms.render; prof.settle += fr.ms.settle; }
        ready.set(i, shot);
        notify();
      }
    }
  };
  const write = async () => {
    let held = null;
    for (let i = 0; i < totalFrames; i++) {
      let buf;
      if (reuse?.[i]) buf = held;
      else {
        while (!ready.has(i)) { if (failure) return; await changed(); }
        buf = ready.get(i);
        ready.delete(i);
        held = buf;
      }
      const tw = performance.now();
      await encoder.write(buf);
      prof.write += performance.now() - tw;
      written = i + 1;
      notify();
      onProgress({ phase: 'render', frame: written, total: totalFrames });
    }
  };
  await Promise.all([write(), ...workers.map(draw)].map((p) => p.catch(fail)));
  if (failure) throw failure;
}
// fs.rm retries EBUSY / EPERM / ENOTEMPTY itself, which matters on Windows while antivirus or a dying process holds a file
const RM_RETRY = { recursive: true, force: true, maxRetries: 12, retryDelay: 250 };

/**
 * Frames that do not need drawing again. The template look (its style fingerprint, which excludes the video picture) and the
 * source frame shown are the same as in the frame before, so the browser would produce the same picture. This is not taken on
 * trust: the first and the last frame of every such stretch are really drawn and must be byte-identical, otherwise that stretch
 * is drawn frame by frame as usual. A template with canvas, svg, video or iframe (whose pixels the fingerprint cannot see) is
 * never skipped, nor is a layout-check frame. Returns { reuse: Uint8Array | null, skipped }.
 */
async function planReuse({ page, cdp, probe, totalFrames, checkpointAt, quality, shot, enabled, log, signal }) {
  const none = { reuse: null, skipped: 0 };
  if (!enabled) return none;
  try {
    const p = probe || await page.evaluate((n) => window.__runner.hybrid.probe(n), totalFrames);
    if (!p || p.blind) return none;
    const { sigs, src } = p;
    const reuse = new Uint8Array(totalFrames);
    let skipped = 0;
    const draw = async (i) => { await page.evaluate((n) => window.__runner.renderFrame(n), i); return capture(cdp, quality, shot); };
    for (let a = 0; a < totalFrames;) {
      let b = a + 1;
      while (b < totalFrames && sigs[b] === sigs[a] && src[b] === src[a]) b++;
      if (b - a >= HYBRID_MIN_REPEAT) {
        if (signal?.aborted) throw new CancelledError();
        const first = await draw(a);
        const last = await draw(b - 1);
        if (first.equals(last)) {
          for (let i = a + 1; i < b; i++) if (!checkpointAt.has(i)) { reuse[i] = 1; skipped++; }
        } else log('warn', `Frames ${a}-${b - 1} looked identical but are not byte-identical; drawing them one by one`);
      }
      a = b;
    }
    return skipped ? { reuse, skipped } : none;
  } catch (e) {
    if (e instanceof CancelledError || signal?.aborted) throw e;
    log('warn', `Could not look for repeated frames (${firstLine(e)}); drawing every frame`);
    return none;
  }
}
const HYBRID_MIN_REPEAT = 6;

/**
 * Full render of one video.
 * @param o.template {html,css,js}   effective template files (job snapshot)
 * @param o.config                   normalised config (validateConfig(...).config)
 * @param o.inputs {number,hookHtml,challengeHtml}  already sanitised
 * @param o.params                   resolved params
 * @param o.source {path, meta, normFrames?}
 * @param o.assets { id: {id, kind, path, mime, name, family?, weight?, style?, meta?} }
 */
export async function renderVideo(o) {
  try { return await renderVideoOnce(o); } catch (e) {
    // A GPU encoder can fail where the test encode passed (driver, power state). Never fail the video for that: redo it on the CPU.
    const mode = o.encoder ?? PERF.encoder;
    if (e?.code === 'ENCODE_FAILED' && !o.signal?.aborted && mode !== 'cpu' && (await chooseEncoder(mode, o.quality || 'final')).encoder.gpu) {
      (o.log || noopLog)('warn', 'The GPU encoder failed; redoing this video with the CPU encoder');
      return renderVideoOnce({ ...o, encoder: 'cpu' });
    }
    throw e;
  }
}

async function renderVideoOnce(o) {
  const { template, config, inputs, params, source, assets, comp, quality = 'final', outFile, workDir, signal } = o;
  const log = o.log || noopLog;
  const onProgress = o.onProgress || (() => {});
  const t0 = performance.now();
  // where the time goes: wall-clock marks for each stage, and time summed over frames (and over pages) inside the draw stage
  const mark = { start: t0 };
  const prof = { frame: 0, apply: 0, render: 0, settle: 0, capture: 0, write: 0, bytes: 0, spoolBytes: 0 };
  const token = crypto.randomUUID();
  const framesDir = path.join(workDir, 'frames');
  const tmpOut = path.join(workDir, 'output.tmp.mp4');
  const blocked = [];
  const contexts = [];
  let encoder;
  let workers = [];
  let choice = null;
  let hybrid = null;
  const layout = new Map();
  try {
    onProgress({ phase: 'decode', frame: 0, total: 0 });
    const estFrames = source.normFrames || Math.round(source.meta.duration * VIDEO.fps);
    // the hybrid renderer needs the number of source frames up front (the probe from upload time) and only builds final-quality videos
    const wantHybrid = quality === 'final' && (o.engine ?? PERF.engine) !== 'universal' && !!source.normFrames;
    const spoolAll = async () => {
      await ensureDisk(workDir, estFrames, source.meta);
      log('info', `Decoding source to frames (${source.meta.width}x${source.meta.height}, ${source.meta.duration.toFixed(2)}s)`);
      const n = await spoolFrames(source.path, source.meta, framesDir, { signal });
      try { let bytes = 0; for (const f of await fs.readdir(framesDir)) bytes += (await fs.stat(path.join(framesDir, f))).size; prof.spoolBytes = bytes; } catch { /* only a statistic */ }
      if (source.normFrames && Math.abs(n - source.normFrames) > 1) log('warn', `Frame count ${n} differs from the probed ${source.normFrames}`);
      return n;
    };
    // uploads probed before the colour fields existed are read again (about 0.1 s) so that they can use the quick YUV path
    if (wantHybrid && source.meta.pixFmt === undefined) { try { const pm = await probeMedia(source.path, { signal }); source.meta = { ...source.meta, pixFmt: pm.pixFmt, colorSpace: pm.colorSpace, colorRange: pm.colorRange }; } catch { /* the RGB path needs no colour fields */ } }
    let frameCount;
    if (wantHybrid) { frameCount = source.normFrames; await fs.mkdir(framesDir, { recursive: true }); } else frameCount = await spoolAll();
    mark.decoded = performance.now();
    if (signal?.aborted) throw new CancelledError();

    const fonts = selectFonts(assets, template, config, token, params);
    const shotOpt = { format: o.capture ?? PERF.capture, jpegQuality: o.jpegQuality ?? PERF.jpegQuality };
    const payload = buildPayload({ token, template, config, inputs, params, frameCount, source, assets, fonts, prefetch: wantHybrid ? false : (o.prefetch ?? PERF.prefetch) });
    comp.register({ token, payload, templateJs: template.js, framesDir, sourceFile: null, assetFiles: sessionAssetFiles(assets, config, fonts) });

    onProgress({ phase: 'prepare', frame: 0, total: 0 });
    const browser = await getBrowser();
    const opened = await openPage(browser, comp, token, log, blocked);
    contexts.push(opened.context);
    const { page, info } = opened;
    mark.ready = performance.now();
    for (const w of info.warnings || []) log('warn', w);

    const totalFrames = info.totalFrames;
    const total = totalFrames / VIDEO.fps;
    if (total > LIMITS.maxTotalSeconds) throw new RenderError('TOO_LONG', `The video would be ${total.toFixed(1)}s; the maximum is ${LIMITS.maxTotalSeconds}s`);
    const ev = resolveAudioEvents(info.audioEvents, { assets, total });
    ev.warnings.forEach((w) => log('warn', w));
    const origVol = typeof params.originalVolume === 'number' ? params.originalVolume : 1;
    if (!source.meta.hasAudio) log('info', 'The source has no audio: the original track is silent');
    const audioPlan = { source: { path: source.path, hasAudio: !!source.meta.hasAudio, segments: info.segments, volume: origVol }, events: ev.events, total };
    const audio = buildAudioPlan(audioPlan);
    log('info', `Rendering ${totalFrames} frames (${total.toFixed(2)}s), ${audio.mixed} audio track(s) mixed${quality === 'preview' ? ', preview quality' : ''}`);

    let probe = null; // what the fast renderer learned about the template (reused below to skip repeated frames)
    if (wantHybrid) {
      const h = await attemptHybrid({ page, browser, comp, token, blocked, contexts, info, totalFrames, total, frameCount, source, audioPlan, o, framesDir, workDir, tmpOut, layout, log, signal, onProgress, encoderMode: o.encoder ?? PERF.encoder, quality });
      if (h.ok) { hybrid = h; choice = h.choice; mark.drawn = h.drawnAt; mark.encoded = h.encodedAt; } else { probe = h.probe || null; await spoolAll(); mark.decoded = performance.now(); mark.ready = mark.decoded; }
    }
    if (!hybrid) {
    choice = await chooseEncoder(o.encoder ?? PERF.encoder, quality);
    if (choice.note) log('warn', choice.note);
    if (choice.encoder.gpu) log('info', `Encoding on the GPU (${choice.encoder.label})`);
    encoder = startEncoder({ outFile: tmpOut, totalFrames, total, audio, quality, frameCodec: quality === 'preview' || shotOpt.format === 'jpeg' ? 'jpeg' : 'png', signal, video: choice.encoder, threads: o.encoderThreads ?? PERF.encoderThreads });
    const cdp = await contexts[0].newCDPSession(page);
    const checkpointAt = new Map(info.checkpoints.map((c) => [Math.round(c.t * VIDEO.fps), c.name]));
    const batch = o.batchFrames ?? PERF.batchFrames;
    workers = [{ page, cdp }];
    const { reuse, skipped } = await planReuse({ page, cdp, probe, totalFrames, checkpointAt, quality, shot: shotOpt, enabled: o.dedupe ?? PERF.dedupe, log, signal });
    if (skipped) log('info', `Repeated frames: ${skipped} of ${totalFrames} frames have the same look and the same source picture as the one before (checked on the first and last frame of each stretch), so they are not drawn again`);
    const wanted = Math.max(1, Math.min(o.pages ?? PERF.pages, Math.ceil((totalFrames - skipped) / batch)));
    if (wanted > 1) {
      const seen = new Set();
      const dedupe = (lvl, msg) => { if (!seen.has(msg)) { seen.add(msg); log(lvl, msg); } };
      const extra = await Promise.allSettled(Array.from({ length: wanted - 1 }, () => openPage(browser, comp, token, dedupe, blocked)));
      for (const r of extra) {
        if (r.status !== 'fulfilled') { log('warn', `Could not open another drawing page (${firstLine(r.reason)}); using fewer`); continue; }
        contexts.push(r.value.context);
        if (r.value.info.totalFrames !== totalFrames) throw new RenderError('TEMPLATE_ERROR', 'The template gave a different length on a second page; it must not depend on anything but the render settings');
        workers.push({ page: r.value.page, cdp: await r.value.context.newCDPSession(r.value.page) });
      }
    }
    if (workers.length > 1) {
      log('info', `Drawing frames on ${workers.length} pages at once (batches of ${batch})`);
      await drawParallel({ workers, totalFrames, batch, quality, shot: shotOpt, signal, encoder, onProgress, checkpointAt, layout, prof, reuse });
    } else {
      let held = null;
      for (let i = 0; i < totalFrames; i++) {
        if (signal?.aborted) throw new CancelledError();
        if (reuse?.[i]) { await encoder.write(held); onProgress({ phase: 'render', frame: i + 1, total: totalFrames }); continue; }
        const t1 = performance.now();
        const fr = await page.evaluate((n) => window.__runner.renderFrame(n), i).catch((e) => { throw drawError(e, i); });
        if (checkpointAt.has(i)) {
          const name = checkpointAt.get(i);
          for (const w of await page.evaluate((n) => window.__runner.checkLayout(n), name)) layout.set(w.message, w);
        }
        const t2 = performance.now();
        const shot = await capture(cdp, quality, shotOpt);
        const t3 = performance.now();
        held = shot;
        await encoder.write(shot);
        prof.frame += t2 - t1; prof.capture += t3 - t2; prof.write += performance.now() - t3; prof.bytes += shot.length;
        if (fr?.ms) { prof.apply += fr.ms.apply; prof.render += fr.ms.render; prof.settle += fr.ms.settle; }
        onProgress({ phase: 'render', frame: i + 1, total: totalFrames });
      }
    }
    for (const w of workers.length ? workers : [{ page }]) blocked.push(...(await w.page.evaluate(() => window.__runner.violations())));
    const blockedUnique = [...new Set(blocked)];
    blocked.length = 0;
    blocked.push(...blockedUnique);
    onProgress({ phase: 'encode', frame: totalFrames, total: totalFrames });
    mark.drawn = performance.now();
    encoder.end();
    const enc = await encoder.done;
    mark.encoded = performance.now();
    if (signal?.aborted) throw new CancelledError();
    if (enc.code !== 0) throw new RenderError('ENCODE_FAILED', `FFmpeg failed: ${enc.stderr.split('\n').pop() || 'unknown error'}`);
    }

    onProgress({ phase: 'verify', frame: totalFrames, total: totalFrames });
    const verify = await verifyOutput(tmpOut, { totalFrames, quality });
    if (!verify.ok) throw new RenderError('VERIFY_FAILED', `The output did not pass verification: ${verify.problems.join('; ')}`);
    mark.verified = performance.now();
    await moveFileAtomic(tmpOut, outFile);
    if (blocked.length) log('warn', `${blocked.length} outbound request(s) from the template were blocked: ${[...new Set(blocked)].slice(0, 5).join(', ')}`);
    const layoutWarnings = [...layout.values()];
    layoutWarnings.forEach((w) => log('warn', w.message));
    const timings = summarise(mark, prof, totalFrames, workers.length || 1);
    log('info', `Time: decode ${timings.seconds.decode}s, browser+assets ${timings.seconds.browserAndAssets}s, draw ${timings.seconds.draw}s, encode ${timings.seconds.encodeFinish}s, verify ${timings.seconds.verify}s; per frame ${timings.msPerFrame.runTemplate} ms template, ${timings.msPerFrame.waitForPaint} ms paint wait, ${timings.msPerFrame.screenshot} ms screenshot (${Math.round(timings.screenshotBytesPerFrame / 1024)} KB), ${timings.msPerFrame.feedEncoder} ms encoder feed`);
    return { outFile, info: verify.info, totalFrames, duration: total, layoutWarnings, blockedRequests: blocked, warnings: [...(info.warnings || []), ...ev.warnings], ms: Math.round(performance.now() - t0), segments: info.segments, pages: workers.length || 1, encoder: choice.encoder.label, engine: hybrid ? 'hybrid' : 'universal', hybrid: hybrid ? { coverage: hybrid.plan.coverage, steadyStretches: hybrid.plan.statics.length, kinds: hybrid.plan.kinds, browserFrames: hybrid.plan.browserFrames, worstSimilarity: hybrid.verify.worst } : null, timings };
  } catch (e) {
    // Wait for FFmpeg to really exit: on Windows a file it still holds cannot be deleted, which used to leave
    // output.tmp.mp4 behind after a cancel.
    if (encoder) { encoder.kill(); await encoder.done.catch(() => {}); }
    throw e;
  } finally {
    comp.drop(token);
    await Promise.all(contexts.map((c) => c.close().catch(() => {})));
    browserIdle(); // the render is over: the browser is closed shortly if nothing else needs it
    await fs.rm(framesDir, RM_RETRY).catch(() => {});
    await fs.rm(tmpOut, RM_RETRY).catch(() => {});
  }
}

/**
 * Renders still frames (exact export pipeline) without encoding. Source frames are extracted lazily so no
 * full decode is needed. `stills` = [{ name, t }] where t is seconds or { checkpoint: 'settled' }.
 */
export async function renderStills(o) {
  const { template, config, inputs, params, source, assets, comp, stills, workDir, signal } = o;
  const log = o.log || noopLog;
  const token = crypto.randomUUID();
  const blocked = [];
  const framesDir = path.join(workDir, 'frames');
  let context;
  try {
    await fs.mkdir(framesDir, { recursive: true });
    const frameCount = Math.max(1, source.normFrames || Math.round(source.meta.duration * VIDEO.fps));
    const provider = async (n) => {
      for (let k = n; k >= Math.max(0, n - 3); k--) {
        const f = path.join(framesDir, frameName(k));
        if (await extractFrame(source.path, source.meta, k, f, { signal })) return f;
      }
      return null;
    };
    const fonts = selectFonts(assets, template, config, token, params);
    const payload = buildPayload({ token, template, config, inputs, params, frameCount, source, assets, fonts });
    comp.register({ token, payload, templateJs: template.js, framesDir: null, frameProvider: provider, assetFiles: sessionAssetFiles(assets, config, fonts), ephemeral: true });
    const browser = await getBrowser();
    const opened = await openPage(browser, comp, token, log, blocked);
    context = opened.context;
    const { page, info } = opened;
    const cdp = await context.newCDPSession(page);
    const results = [];
    for (const s of stills) {
      let t = s.t;
      if (typeof t === 'object') {
        const c = info.checkpoints.find((x) => x.name === t.checkpoint) || info.checkpoints.find((x) => x.name === 'middle');
        t = c ? c.t : 0;
      }
      const i = Math.max(0, Math.min(info.totalFrames - 1, Math.round(t * VIDEO.fps)));
      const rendered = await page.evaluate((n) => window.__runner.renderFrame(n), i).catch((e) => { throw new RenderError('TEMPLATE_ERROR', `renderAt failed at t=${(i / VIDEO.fps).toFixed(2)}s: ${firstLine(e)}`); });
      const cp = info.checkpoints.find((c) => Math.round(c.t * VIDEO.fps) === i);
      const warnings = await page.evaluate((n) => window.__runner.checkLayout(n), cp?.name || s.name);
      results.push({ name: s.name, t: i / VIDEO.fps, frame: i, sourceFrame: rendered.idx, png: await capture(cdp, 'final'), layoutWarnings: warnings });
    }
    blocked.push(...(await page.evaluate(() => window.__runner.violations())));
    return { stills: results, info, blockedRequests: [...new Set(blocked)] };
  } finally {
    comp.drop(token);
    await context?.close().catch(() => {});
    browserIdle();
    await fs.rm(framesDir, RM_RETRY).catch(() => {});
  }
}


/**
 * Would the fast renderer build this template? Runs only its planning step (no frames, no encode): about a second for a short
 * clip. Returns { eligible, coverage, reason, kinds, browserFrames, totalFrames }. Used by the publish check and the report script.
 */
export async function analyzeFastRender(o) {
  const { template, config, inputs, params, source, assets, comp } = o;
  const token = crypto.randomUUID();
  const blocked = [];
  let context;
  try {
    const frameCount = Math.max(1, source.normFrames || Math.round(source.meta.duration * VIDEO.fps));
    const fonts = selectFonts(assets, template, config, token, params);
    const payload = buildPayload({ token, template, config, inputs, params, frameCount, source, assets, fonts });
    comp.register({ token, payload, templateJs: template.js, framesDir: null, frameProvider: async () => null, assetFiles: sessionAssetFiles(assets, config, fonts), ephemeral: true });
    const browser = await getBrowser();
    const opened = await openPage(browser, comp, token, o.log || noopLog, blocked);
    context = opened.context;
    const plan = await planHybrid(opened.page, { totalFrames: opened.info.totalFrames, frameCount, sourceSize: source.meta });
    const totalFrames = opened.info.totalFrames;
    return plan.ok
      ? { eligible: true, coverage: plan.coverage, kinds: plan.kinds, browserFrames: plan.browserFrames, totalFrames }
      : { eligible: false, coverage: plan.coverage ?? 0, reason: plan.reason, totalFrames };
  } finally {
    comp.drop(token);
    await context?.close().catch(() => {});
    browserIdle();
  }
}

/** Registers an ephemeral preview session (the sandboxed iframe loads the runner in preview mode). */
export function registerPreviewSession({ template, config, inputs, params, source, assets, comp, previewFile }) {
  const token = crypto.randomUUID();
  const frameCount = Math.max(1, source.normFrames || Math.round(source.meta.duration * VIDEO.fps));
  const fonts = selectFonts(assets, template, config, token, params);
  const payload = buildPayload({ token, template, config, inputs, params, frameCount, source, assets, fonts });
  comp.register({ token, payload, templateJs: template.js, sourceFile: previewFile, assetFiles: sessionAssetFiles(assets, config, fonts), ephemeral: true });
  return { token, url: comp.publicRunnerUrl(token, 'preview'), frameCount };
}
