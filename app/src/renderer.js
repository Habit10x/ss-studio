// Renderer: normalise the source -> spool frames -> drive the composition page frame by frame in an isolated
// Chromium context -> pipe PNG (or JPEG for preview quality) frames into FFmpeg -> verify -> atomic move.
// Never uses screen recording or arbitrary browser video seeking: every output frame is rendered explicitly.
import { chromium } from 'playwright';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { VIDEO, LIMITS, CHROMIUM_NO_SANDBOX, SINGLE_PORT } from './config.js';
import { EMBEDDED_LOCAL_HOST } from './composition-server.js';
import { RenderError, CancelledError } from './errors.js';
import { moveFileAtomic, redactUrl } from './store.js';
import { spoolFrames, extractFrame, buildAudioPlan, startEncoder, verifyOutput, frameName } from './ffmpeg.js';

// ---------------------------------------------------------------- browser lifecycle
let browserPromise = null;
export async function getBrowser() {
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
  if (!browserPromise) return;
  const p = browserPromise;
  browserPromise = null;
  try { await (await p).close(); } catch { /* already gone */ }
}

// ---------------------------------------------------------------- helpers
const firstLine = (e) => String(e?.message || e).replace(/^page\.evaluate:\s*/, '').replace(/^Error:\s*/, '').split('\n')[0];

/** Ids of the font assets a template actually uses (same rule the renderer applies), so an agent downloads only those. */
export function usedFontIds(assets, template, config) {
  const hay = `${template.css}\n${template.html}\n${template.js}`.toLowerCase();
  const wanted = new Set((config.fonts || []).map((f) => f.toLowerCase()));
  return Object.values(assets).filter((a) => a.kind === 'font' && a.family && (wanted.has(a.family.toLowerCase()) || hay.includes(a.family.toLowerCase()))).map((a) => a.id);
}

function selectFonts(assets, template, config, token) {
  const hay = `${template.css}\n${template.html}\n${template.js}`.toLowerCase();
  const wanted = new Set((config.fonts || []).map((f) => f.toLowerCase()));
  const out = [];
  for (const a of Object.values(assets)) {
    if (a.kind !== 'font' || !a.family) continue;
    if (!(wanted.has(a.family.toLowerCase()) || hay.includes(a.family.toLowerCase()))) continue;
    const ext = path.extname(a.path).toLowerCase();
    out.push({ id: a.id, family: a.family, weight: a.weight || 400, style: a.style || 'normal', url: `/s/${token}/assets/${a.id}`, format: ext === '.woff2' ? 'woff2' : ext === '.woff' ? 'woff' : ext === '.otf' ? 'opentype' : 'truetype' });
  }
  return out;
}

function buildPayload({ token, template, config, inputs, params, frameCount, source, assets, fonts }) {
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
    inputs, params, fonts,
    assets: used,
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
    events.push({ path: asset.path, assetId: e.assetId, start, offset, duration: Math.min(duration, total - start), volume, loop: e.loop === true, fadeIn, fadeOut, fileDuration: asset.meta?.duration || 0 });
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

async function capture(cdp, quality) {
  const clip = { x: 0, y: 0, width: VIDEO.width, height: VIDEO.height, scale: 1 };
  const r = quality === 'preview'
    ? await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 82, clip })
    : await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, clip });
  return Buffer.from(r.data, 'base64');
}

const noopLog = () => {};
// fs.rm retries EBUSY / EPERM / ENOTEMPTY itself, which matters on Windows while antivirus or a dying process holds a file
const RM_RETRY = { recursive: true, force: true, maxRetries: 12, retryDelay: 250 };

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
  const { template, config, inputs, params, source, assets, comp, quality = 'final', outFile, workDir, signal } = o;
  const log = o.log || noopLog;
  const onProgress = o.onProgress || (() => {});
  const t0 = performance.now();
  const token = crypto.randomUUID();
  const framesDir = path.join(workDir, 'frames');
  const tmpOut = path.join(workDir, 'output.tmp.mp4');
  const blocked = [];
  let context; let encoder;
  try {
    onProgress({ phase: 'decode', frame: 0, total: 0 });
    const estFrames = source.normFrames || Math.round(source.meta.duration * VIDEO.fps);
    await ensureDisk(workDir, estFrames, source.meta);
    log('info', `Decoding source to frames (${source.meta.width}x${source.meta.height}, ${source.meta.duration.toFixed(2)}s)`);
    const frameCount = await spoolFrames(source.path, source.meta, framesDir, { signal });
    if (source.normFrames && Math.abs(frameCount - source.normFrames) > 1) log('warn', `Frame count ${frameCount} differs from the probed ${source.normFrames}`);
    if (signal?.aborted) throw new CancelledError();

    const fonts = selectFonts(assets, template, config, token);
    const payload = buildPayload({ token, template, config, inputs, params, frameCount, source, assets, fonts });
    comp.register({ token, payload, templateJs: template.js, framesDir, sourceFile: null, assetFiles: sessionAssetFiles(assets, config, fonts) });

    onProgress({ phase: 'prepare', frame: 0, total: 0 });
    const browser = await getBrowser();
    const opened = await openPage(browser, comp, token, log, blocked);
    context = opened.context;
    const { page, info } = opened;
    for (const w of info.warnings || []) log('warn', w);

    const totalFrames = info.totalFrames;
    const total = totalFrames / VIDEO.fps;
    if (total > LIMITS.maxTotalSeconds) throw new RenderError('TOO_LONG', `The video would be ${total.toFixed(1)}s; the maximum is ${LIMITS.maxTotalSeconds}s`);
    const ev = resolveAudioEvents(info.audioEvents, { assets, total });
    ev.warnings.forEach((w) => log('warn', w));
    const origVol = typeof params.originalVolume === 'number' ? params.originalVolume : 1;
    if (!source.meta.hasAudio) log('info', 'The source has no audio: the original track is silent');
    const audio = buildAudioPlan({
      source: { path: source.path, hasAudio: !!source.meta.hasAudio, segments: info.segments, volume: origVol },
      events: ev.events, total,
    });
    log('info', `Rendering ${totalFrames} frames (${total.toFixed(2)}s), ${audio.mixed} audio track(s) mixed${quality === 'preview' ? ', preview quality' : ''}`);

    encoder = startEncoder({ outFile: tmpOut, totalFrames, total, audio, quality, frameCodec: quality === 'preview' ? 'jpeg' : 'png', signal });
    const cdp = await context.newCDPSession(page);
    const checkpointAt = new Map(info.checkpoints.map((c) => [Math.round(c.t * VIDEO.fps), c.name]));
    const layout = new Map();
    for (let i = 0; i < totalFrames; i++) {
      if (signal?.aborted) throw new CancelledError();
      await page.evaluate((n) => window.__runner.renderFrame(n), i).catch((e) => { throw new RenderError('TEMPLATE_ERROR', `renderAt failed at frame ${i}: ${firstLine(e)}`); });
      if (checkpointAt.has(i)) {
        const name = checkpointAt.get(i);
        for (const w of await page.evaluate((n) => window.__runner.checkLayout(n), name)) layout.set(w.message, w);
      }
      await encoder.write(await capture(cdp, quality));
      onProgress({ phase: 'render', frame: i + 1, total: totalFrames });
    }
    blocked.push(...(await page.evaluate(() => window.__runner.violations())));
    onProgress({ phase: 'encode', frame: totalFrames, total: totalFrames });
    encoder.end();
    const enc = await encoder.done;
    if (signal?.aborted) throw new CancelledError();
    if (enc.code !== 0) throw new RenderError('ENCODE_FAILED', `FFmpeg failed: ${enc.stderr.split('\n').pop() || 'unknown error'}`);

    onProgress({ phase: 'verify', frame: totalFrames, total: totalFrames });
    const verify = await verifyOutput(tmpOut, { totalFrames, quality });
    if (!verify.ok) throw new RenderError('VERIFY_FAILED', `The output did not pass verification: ${verify.problems.join('; ')}`);
    await moveFileAtomic(tmpOut, outFile);
    if (blocked.length) log('warn', `${blocked.length} outbound request(s) from the template were blocked: ${[...new Set(blocked)].slice(0, 5).join(', ')}`);
    const layoutWarnings = [...layout.values()];
    layoutWarnings.forEach((w) => log('warn', w.message));
    return { outFile, info: verify.info, totalFrames, duration: total, layoutWarnings, blockedRequests: blocked, warnings: [...(info.warnings || []), ...ev.warnings], ms: Math.round(performance.now() - t0), segments: info.segments };
  } catch (e) {
    // Wait for FFmpeg to really exit: on Windows a file it still holds cannot be deleted, which used to leave
    // output.tmp.mp4 behind after a cancel.
    if (encoder) { encoder.kill(); await encoder.done.catch(() => {}); }
    throw e;
  } finally {
    comp.drop(token);
    await context?.close().catch(() => {});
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
    const fonts = selectFonts(assets, template, config, token);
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
    await fs.rm(framesDir, RM_RETRY).catch(() => {});
  }
}


/** Registers an ephemeral preview session (the sandboxed iframe loads the runner in preview mode). */
export function registerPreviewSession({ template, config, inputs, params, source, assets, comp, previewFile }) {
  const token = crypto.randomUUID();
  const frameCount = Math.max(1, source.normFrames || Math.round(source.meta.duration * VIDEO.fps));
  const fonts = selectFonts(assets, template, config, token);
  const payload = buildPayload({ token, template, config, inputs, params, frameCount, source, assets, fonts });
  comp.register({ token, payload, templateJs: template.js, sourceFile: previewFile, assetFiles: sessionAssetFiles(assets, config, fonts), ephemeral: true });
  return { token, url: comp.publicRunnerUrl(token, 'preview'), frameCount };
}
