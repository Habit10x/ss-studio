// Hybrid fast renderer. The normal renderer takes a full-frame screenshot of the browser for EVERY frame (about 35 ms of fixed
// cost per screenshot plus the cost of drawing the video picture into the page). For the common creative, "video in a window +
// text and graphics", most frames only differ in the video picture inside a window that does not move. For those stretches:
//   * the browser captures three small pictures ONCE per stretch: what is behind the video, what is in front of it (with
//     transparency), and the exact shape of the video window (rounded corners, antialiased like the browser clips them);
//   * FFmpeg decodes the source, scales and crops it into the window, masks it and layers it between the two pictures, and
//     encodes the result in the same pass together with the audio.
// Frames where something animates (the brief transition) still go through the normal browser path, so their look is unchanged.
// A template that does not fit (filters or blends on the video, rotation, canvas, a rewinding clip ...) is not eligible; and every
// hybrid result is checked against the browser's own render of sample frames and thrown away if it differs.
import fs from 'node:fs/promises';
import path from 'node:path';
import { VIDEO, BIN, PERF } from './config.js';
import { runProcess, normalizeFilter, spoolSelected, buildAudioPlan, encodeOutputArgs, CPU_ENCODER } from './ffmpeg.js';
import { RenderError, CancelledError } from './errors.js';
import { runOnRendi } from './rendi.js';

export const HYBRID = { minRun: 10, minCoverage: 0.4, tolerance: 0.02, absoluteMin: 0.9, maxSamples: 8 };
const FPS = VIDEO.fps;
const CLIP = { x: 0, y: 0, width: VIDEO.width, height: VIDEO.height, scale: 1 };
const shot = async (cdp) => Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, clip: CLIP })).data, 'base64');
const pad6 = (n) => String(n).padStart(6, '0');

/** The part of the video window that is inside the picture (a window can be scaled past the edges). */
function visible(box) {
  const x0 = Math.max(0, box.x); const y0 = Math.max(0, box.y);
  const x1 = Math.min(VIDEO.width, box.x + box.w); const y1 = Math.min(VIDEO.height, box.y + box.h);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Decides what to build from layers. Returns { ok, reason, statics: [{a, b, box, fit}], changing: [[c, d)], coverage, probeMs }.
 * `a..b` is a stretch of frames whose look is identical except for the video picture.
 */
export async function planHybrid(page, { totalFrames }) {
  const t0 = performance.now();
  const hyb = await page.evaluate(() => !!window.__runner.hybrid);
  if (!hyb) return { ok: false, reason: 'the page does not support it' };
  const { sigs, problems } = await page.evaluate((n) => window.__runner.hybrid.probe(n), totalFrames);
  if (problems.length) return { ok: false, reason: problems[0], problems };
  const runs = [];
  let a = 0;
  for (let i = 1; i <= totalFrames; i++) if (i === totalFrames || sigs[i] !== sigs[a]) { runs.push([a, i]); a = i; }
  const statics = [];
  for (const [s, e] of runs.filter(([s, e]) => e - s >= HYBRID.minRun)) {
    const g = await page.evaluate((i) => window.__runner.hybrid.geometryAt(i), s);
    if (!g.ok) continue; // an animated or unsupported look at this stretch: the browser renders these frames
    if (g.hidden) statics.push({ a: s, b: e, box: null });
    else {
      const v = visible(g.box);
      if (v.w >= 2 && v.h >= 2) statics.push({ a: s, b: e, box: g.box, vis: v, fit: g.fit });
    }
  }
  const covered = statics.reduce((n, r) => n + (r.b - r.a), 0);
  const coverage = covered / totalFrames;
  const changing = [];
  let cursor = 0;
  for (const r of statics) { if (r.a > cursor) changing.push([cursor, r.a]); cursor = r.b; }
  if (cursor < totalFrames) changing.push([cursor, totalFrames]);
  const probeMs = Math.round(performance.now() - t0);
  if (!statics.some((r) => r.box)) return { ok: false, reason: 'no stretch with a steady video window', coverage, probeMs };
  if (coverage < HYBRID.minCoverage) return { ok: false, reason: `only ${Math.round(coverage * 100)}% of the frames are steady`, coverage, probeMs };
  return { ok: true, statics, changing, coverage, probeMs, runs: runs.length };
}

/** Frames whose source picture the browser path needs: the changing ones, plus anything the checks sample. */
export const sourceFramesNeeded = (plan, frameCount, extra = []) => {
  const out = new Set(extra.map((i) => Math.min(i, frameCount - 1)));
  for (const [c, d] of plan.changing) for (let i = c; i < d; i++) out.add(Math.min(i, frameCount - 1));
  return [...out].sort((x, y) => x - y);
};

/** Captures the layers of every steady stretch and the browser's own frames for the changing ones. Returns file paths. */
export async function captureHybridInputs({ page, cdp, plan, dir, signal, onStep }) {
  await fs.mkdir(dir, { recursive: true });
  const files = [];
  for (let k = 0; k < plan.statics.length; k++) {
    if (signal?.aborted) throw new CancelledError();
    const r = plan.statics[k];
    await page.evaluate((i) => window.__runner.hybrid.prepare(i), r.a);
    const f = {};
    if (r.box) {
      for (const kind of ['below', 'above', 'mask']) {
        await page.evaluate((kd) => window.__runner.hybrid.show(kd), kind);
        if (kind === 'above') await cdp.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
        const png = await shot(cdp);
        if (kind === 'above') await cdp.send('Emulation.setDefaultBackgroundColorOverride', {});
        f[kind] = path.join(dir, `run${k}-${kind}.png`);
        await fs.writeFile(f[kind], png);
      }
    } else {
      await page.evaluate(() => window.__runner.hybrid.show('hiddenVideo'));
      f.full = path.join(dir, `run${k}-full.png`);
      await fs.writeFile(f.full, await shot(cdp));
    }
    await page.evaluate(() => window.__runner.hybrid.show('normal'));
    files.push(f);
    onStep?.();
  }
  return files;
}

/** The browser path for the frames that animate: their full frames, named by frame number. */
export async function captureChangingFrames({ page, cdp, plan, dir, frameCount, signal, onFrame }) {
  await fs.mkdir(dir, { recursive: true });
  await page.evaluate(() => window.__runner.hybrid.show('normal'));
  let n = 0;
  for (const [c, d] of plan.changing) {
    for (let i = c; i < d; i++) {
      if (signal?.aborted) throw new CancelledError();
      await page.evaluate((k) => window.__runner.renderFrame(k), i).catch((e) => { throw new RenderError('TEMPLATE_ERROR', `renderAt failed at frame ${i}: ${String(e.message).split('\n')[0]}`); });
      await fs.writeFile(path.join(dir, `${pad6(i)}.png`), await shot(cdp));
      onFrame?.(++n);
    }
  }
}

/** One FFmpeg run: decode + normalise the source, build each steady stretch from its layers, join with the browser frames, encode with the audio. */
export async function composeHybrid({ plan, files, changingDir, source, outFile, total, totalFrames, audioPlan, video = CPU_ENCODER, threads = 0, signal, onProgress, remote = false }) {
  const inputs = [];
  // for a remote run the browser's frames of each animated stretch go up as ONE lossless file instead of a numbered picture sequence
  const packed = new Map();
  if (remote) {
    video = CPU_ENCODER; threads = 0;
    for (const [c, d] of plan.changing) {
      const mkv = path.join(path.dirname(changingDir), `changing-${c}.mkv`);
      const r = await runProcess(BIN.ffmpeg, ['-v', 'error', '-nostdin', '-y', '-framerate', String(FPS), '-start_number', String(c), '-i', path.join(changingDir, '%06d.png'), '-frames:v', String(d - c), '-c:v', 'png', mkv], { signal });
      if (r.code !== 0) throw new RenderError('ENCODE_FAILED', `Could not pack the browser frames for the cloud run: ${r.stderr.split('\n').filter(Boolean).pop() || 'unknown error'}`);
      packed.set(c, mkv);
    }
  }
  let count = 0;
  const addInput = (args) => { inputs.push(...args); return count++; };
  const srcIdx = addInput(['-i', source.path]);
  const chains = [];
  const vidRuns = plan.statics.filter((r) => r.box);
  // stay in the source's own YUV format until the window is scaled and cropped: scaling packed RGB is about 5x slower
  const norm = `[${srcIdx}:v]${normalizeFilter(source.meta)},tpad=stop=-1:stop_mode=clone`;
  chains.push(vidRuns.length === 1 ? `${norm}[sv0]` : `${norm},split=${vidRuns.length}${vidRuns.map((_, i) => `[sv${i}]`).join('')}`);
  const segs = [...plan.statics.map((r, k) => ({ type: 'static', r, k, a: r.a })), ...plan.changing.map(([c, d]) => ({ type: 'seq', a: c, b: d }))].sort((x, y) => x.a - y.a);
  const labels = [];
  let v = 0;
  // RGB pictures (the browser's captures) become limited-range BT.709 YUV exactly the way a normal render converts them
  const CONV = 'scale=flags=accurate_rnd+full_chroma_int:out_color_matrix=bt709:out_range=tv';
  // composing in the source's own YUV keeps its colours untouched and is several times cheaper, but it only equals the normal
  // path (YUV -> RGB -> browser -> YUV) when the source is 4:2:0, tagged BT.709 and limited range, and the window sits on even pixels
  const m = source.meta;
  const sourceYuvOk = m.pixFmt === 'yuv420p' && m.colorSpace === 'bt709' && m.colorRange !== 'pc';
  const even = (...n) => n.every((x) => x % 2 === 0);
  // a picture held for n frames: converted ONCE, then repeated
  const still = (file, n, fmt, crop) => {
    const i = addInput(['-framerate', String(FPS), '-i', file]);
    const conv = fmt.startsWith('yuv') ? `${CONV},format=${fmt}` : `format=${fmt}`;
    return `[${i}:v]${crop ? `${crop},` : ''}${conv},loop=loop=${n - 1}:size=1,setpts=N/${FPS}/TB`;
  };
  segs.forEach((s, si) => {
    const out = `g${si}`;
    labels.push(`[${out}]`);
    if (s.type === 'seq') {
      const n = s.b - s.a;
      const i = remote
        ? addInput(['-itsoffset', String(s.a / FPS), '-i', packed.get(s.a)])
        : addInput(['-itsoffset', String(s.a / FPS), '-framerate', String(FPS), '-start_number', String(s.a), '-i', path.join(changingDir, '%06d.png')]);
      chains.push(`[${i}:v]trim=end_frame=${n},setpts=PTS-STARTPTS,${CONV},format=yuv420p,setsar=1[${out}]`);
      return;
    }
    const r = s.r; const f = files[s.k]; const n = r.b - r.a;
    if (!r.box) { chains.push(`${still(f.full, n, 'yuv420p')},setsar=1[${out}]`); return; }
    const sv = `sv${v++}`;
    const { box, vis } = r;
    const scale = r.fit === 'cover' ? `scale=${box.w}:${box.h}:force_original_aspect_ratio=increase:flags=bicubic,crop=${box.w}:${box.h}` : `scale=${box.w}:${box.h}:flags=bicubic`;
    const yuv = sourceYuvOk && even(box.x, box.y, box.w, box.h, vis.x, vis.y, vis.w, vis.h);
    // STUDIO_TEST_BREAK_HYBRID is a test hook: it flips the video upside down so the check against the browser must catch it
    const cropTo = `crop=${vis.w}:${vis.h}:${vis.x - box.x}:${vis.y - box.y}:exact=1${process.env.STUDIO_TEST_BREAK_HYBRID === '1' ? ',vflip' : ''}`;
    chains.push(`[${sv}]trim=start_frame=${r.a}:end_frame=${r.b},setpts=PTS-STARTPTS,${scale},${cropTo},format=${yuv ? 'yuv420p' : 'rgb24'}[v${si}]`);
    chains.push(`${still(f.mask, n, 'gray', `crop=${vis.w}:${vis.h}:${vis.x}:${vis.y}`)}[m${si}]`);
    chains.push(`[v${si}][m${si}]alphamerge[va${si}]`);
    chains.push(`${still(f.below, n, yuv ? 'yuv420p' : 'rgb24')}[b${si}]`);
    chains.push(`[b${si}][va${si}]overlay=${vis.x}:${vis.y}:format=${yuv ? 'yuv420' : 'auto'}[c${si}]`);
    chains.push(`${still(f.above, n, yuv ? 'yuva420p' : 'rgba')}[a${si}]`);
    chains.push(yuv ? `[c${si}][a${si}]overlay=0:0:format=yuv420,setsar=1[${out}]` : `[c${si}][a${si}]overlay=0:0:format=auto,${CONV},format=yuv420p,setsar=1[${out}]`);
  });
  chains.push(`${labels.join('')}concat=n=${labels.length}:v=1:a=0${video.gpu ? `,format=${video.pixFmt}` : ''}[vout]`);
  const audio = buildAudioPlan({ ...audioPlan, firstInput: count });
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-nostdin', '-progress', 'pipe:1', '-nostats', ...inputs, ...audio.inputArgs, '-filter_complex', `${chains.join(';')};${audio.filter}`,
    '-map', '[vout]', '-map', '[aout]', ...encodeOutputArgs({ outFile, totalFrames, total, video, threads, preset: PERF.hybridPreset ?? PERF.preset })];
  if (process.env.RENDER_HYBRID_DEBUG === '1') await fs.writeFile(path.join(path.dirname(changingDir), 'compose-args.json'), JSON.stringify(args));
  if (remote) return composeOnRendi({ args, outFile, totalFrames, signal, onProgress });
  const r = await runProcess(BIN.ffmpeg, args, { signal, onStdout: (d) => { for (const m of d.toString().matchAll(/^frame=(\d+)/gm)) onProgress?.(Number(m[1])); } });
  if (r.code !== 0) throw new RenderError('ENCODE_FAILED', `FFmpeg failed in the fast renderer: ${r.stderr.split('\n').filter(Boolean).pop() || 'unknown error'}`);
}

/** Frames whose look is checked against the browser: the middle of each long steady stretch (and 5 frames into the very long ones). */
export function pickSamples(plan) {
  const sample = [];
  const runs = plan.statics.filter((r) => r.box).sort((x, y) => (y.b - y.a) - (x.b - x.a)).slice(0, HYBRID.maxSamples);
  for (const r of runs) { sample.push(Math.floor((r.a + r.b) / 2)); if (r.b - r.a > 60 && sample.length < HYBRID.maxSamples) sample.push(r.a + 5); }
  return [...new Set(sample)].sort((x, y) => x - y);
}

/**
 * Compares sample frames of the finished MP4 with the browser's own render of the same frames. A lossy H.264 frame can never
 * equal a lossless browser frame, so the yardstick is "how far is the browser frame from itself after the same encode"
 * (what the normal renderer inevitably loses): the hybrid frame must not be worse than that by more than HYBRID.tolerance.
 */
export async function verifyHybrid({ page, cdp, outFile, samples, dir, signal }) {
  const idx = samples;
  await fs.mkdir(dir, { recursive: true });
  const numbered = (k) => String(k + 1).padStart(3, '0');
  const expr = idx.map((i) => `eq(n\\,${i})`).join('+');
  const lastLine = (s) => String(s || '').trim().split('\n').filter(Boolean).pop() || '';
  const ex = await runProcess(BIN.ffmpeg, ['-v', 'error', '-nostdin', '-i', outFile, '-vf', `select='${expr}'`, '-fps_mode', 'passthrough', 'out_%03d.png'], { signal, cwd: dir });
  if (ex.code !== 0) throw new RenderError('VERIFY_FAILED', `Could not read back the fast render: ${lastLine(ex.stderr)}`);
  for (let k = 0; k < idx.length; k++) {
    await page.evaluate((i) => window.__runner.renderFrame(i), idx[k]);
    await fs.writeFile(path.join(dir, `ref_${numbered(k)}.png`), await shot(cdp));
  }
  // the browser frames after the same colour conversion and H.264 settings as a real render: the best a normal render can reach
  const enc = await runProcess(BIN.ffmpeg, ['-v', 'error', '-nostdin', '-y', '-framerate', String(FPS), '-i', 'ref_%03d.png', '-vf', 'scale=flags=accurate_rnd+full_chroma_int:out_color_matrix=bt709:out_range=tv,format=yuv420p',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', String(VIDEO.crf), '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', 'floor.mp4'], { signal, cwd: dir });
  if (enc.code !== 0) throw new RenderError('VERIFY_FAILED', `Could not build the quality yardstick: ${lastLine(enc.stderr)}`);
  const dec = await runProcess(BIN.ffmpeg, ['-v', 'error', '-nostdin', '-y', '-i', 'floor.mp4', '-fps_mode', 'passthrough', 'floor_%03d.png'], { signal, cwd: dir });
  if (dec.code !== 0) throw new RenderError('VERIFY_FAILED', `Could not read the quality yardstick: ${lastLine(dec.stderr)}`);
  const scores = async (a, stats) => {
    const s = await runProcess(BIN.ffmpeg, ['-hide_banner', '-nostdin', '-i', a, '-i', 'ref_%03d.png', '-lavfi', `ssim=stats_file=${stats}`, '-f', 'null', '-'], { signal, cwd: dir });
    if (s.code !== 0) throw new RenderError('VERIFY_FAILED', `Could not compare frames: ${lastLine(s.stderr)}`);
    return (await fs.readFile(path.join(dir, stats), 'utf8')).split('\n').map((l) => /All:([0-9.]+)/.exec(l)?.[1]).filter(Boolean).map(Number);
  };
  const hybrid = await scores('out_%03d.png', 'ssim_hybrid.txt');
  const floor = await scores('floor_%03d.png', 'ssim_floor.txt');
  const results = idx.map((frame, k) => ({ frame, ssim: hybrid[k] ?? 0, floor: floor[k] ?? 1 }));
  const worstGap = results.reduce((m, r) => Math.max(m, r.floor - r.ssim), -1);
  const worst = results.reduce((m, r) => Math.min(m, r.ssim), 1);
  return { ok: results.length > 0 && results.length === hybrid.length && worstGap <= HYBRID.tolerance && worst >= HYBRID.absoluteMin, worst, worstGap, results };
}

const LOCAL_ONLY_FLAGS = new Set(['-hide_banner', '-y', '-nostdin', '-nostats']);
const shellQuote = (a) => (/^[A-Za-z0-9_@%+=:,./{}-]+$/.test(a) ? a : `"${a.replace(/(["\\$`])/g, '\\$1')}"`);

/** Turns the local FFmpeg arguments into a Rendi command ({{in_N}} for each input file, {{out_1}} for the result). */
export function toRendiCommand(args, outFile) {
  const inputs = {};
  const byPath = new Map();
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (LOCAL_ONLY_FLAGS.has(a)) continue;
    if (a === '-loglevel' || a === '-progress') { i++; continue; }
    if (a === '-i') {
      const file = args[++i];
      if (!byPath.has(file)) { const name = `in_${byPath.size + 1}`; byPath.set(file, name); inputs[name] = file; }
      out.push('-i', `{{${byPath.get(file)}}}`);
      continue;
    }
    out.push(a);
  }
  if (out.at(-1) !== outFile) throw new RenderError('ENCODE_FAILED', 'Internal error: the output file is not the last FFmpeg argument');
  out[out.length - 1] = '{{out_1}}';
  return { args: out, inputs, command: out.map(shellQuote).join(' ') };
}

async function composeOnRendi({ args, outFile, totalFrames, signal, onProgress }) {
  const { args: remoteArgs, inputs, command } = toRendiCommand(args, outFile);
  if (process.env.RENDI_DRY_RUN === '1') { // test hook: run the converted command here, to prove it makes the same video as the direct one
    const back = remoteArgs.map((a) => a.replace(/\{\{(in_\d+|out_1)\}\}/g, (_, k) => (k === 'out_1' ? outFile : inputs[k])));
    const r = await runProcess(BIN.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-nostdin', ...back], { signal });
    if (r.code !== 0) throw new RenderError('ENCODE_FAILED', `Converted command failed: ${r.stderr.split('\n').filter(Boolean).pop()}`);
    onProgress?.(totalFrames);
    return { runSeconds: 0, vcpu: 0, uploadMs: 0, downloadMs: 0, uploadedBytes: 0, dryRun: true };
  }
  const r = await runOnRendi({ command, inputs, outFile, signal, onStatus: (st) => onProgress?.(st === 'processing' ? Math.floor(totalFrames / 2) : 0) });
  onProgress?.(totalFrames);
  return r;
}
