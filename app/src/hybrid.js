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

// minRun: shortest stretch worth building from layers; minConst: shortest stretch worth drawing once and repeating
export const HYBRID = { minRun: 10, minConst: 6, minCoverage: 0.4, tolerance: 0.02, absoluteMin: 0.9, maxSamples: 10 };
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
 * The bounding box (even numbers, 2 px margin) of the non-transparent pixels of a layer picture, or null when it is unknown or
 * covers most of the picture. Compositing only that rectangle costs far less than blending a full 1080x1920 layer on every frame.
 */
async function alphaBox(file, signal) {
  if (process.env.RENDER_HYBRID_CROP === '0') return null;
  try {
    const r = await runProcess(BIN.ffmpeg, ['-hide_banner', '-nostdin', '-v', 'info', '-loop', '1', '-framerate', '5', '-t', '1', '-i', file, '-vf', 'format=rgba,alphaextract,cropdetect=limit=0:round=2:skip=0:reset=0', '-f', 'null', '-'], { signal });
    const m = [...String(r.stderr || '').matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)].pop();
    if (!m) return null;
    const [w, h, x, y] = m.slice(1).map(Number);
    if (w < 2 || h < 2) return null;
    const x0 = Math.max(0, x - 2) & ~1; const y0 = Math.max(0, y - 2) & ~1;
    const x1 = Math.min(VIDEO.width, (x + w + 2 + 1) & ~1); const y1 = Math.min(VIDEO.height, (y + h + 2 + 1) & ~1);
    const box = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    return box.w * box.h > VIDEO.width * VIDEO.height * 0.85 ? null : box;
  } catch { return null; }
}

/**
 * Decides which frames FFmpeg builds and which the browser draws. Every frame is classified on its own (the probe sees the
 * look, the source frame shown and whether the video's treatment is something FFmpeg can reproduce), so a filter, a freeze or
 * a rewind only affects its own frames, not the whole template. A stretch of frames with the same look is one of:
 *   layer   the source plays forward at normal speed in a plain window: FFmpeg decodes, scales and masks it between two layers
 *   const   the same source frame and the same look: the browser draws ONE frame, FFmpeg repeats it
 *   hidden  the video is not shown: one picture, repeated
 * Everything else is drawn by the browser frame by frame, exactly as before.
 * Returns { ok, reason, statics: [{a, b, kind, box, vis, fit, src0}], changing: [[c, d)], coverage, probeMs, src, probe }.
 */
export async function planHybrid(page, { totalFrames, frameCount, sourceSize }) {
  const t0 = performance.now();
  const hyb = await page.evaluate(() => !!window.__runner.hybrid);
  if (!hyb) return { ok: false, reason: 'the page does not support it' };
  const probe = await page.evaluate((n) => window.__runner.hybrid.probe(n), totalFrames);
  const { sigs, src, lay, problems } = probe;
  const reasons = [...probe.reasons];
  // Enlarging a source (a 360x640 clip shown at 1080x1920) is not reproduced closely enough: Chromium and FFmpeg resample differently
  // (measured: 0.968 similarity at best on a 3x enlargement, whatever the FFmpeg filter), so the quality check rejects the result
  // AFTER the whole attempt. Do not start it: the browser draws those frames.
  const enlarges = (box) => !!sourceSize && Math.max(box.w / sourceSize.width, box.h / sourceSize.height) > 1.02;
  let enlargedSource = false;
  const keep = { sigs, src, blind: probe.blind }; // the normal renderer reuses this to skip repeated frames
  if (problems.length) return { ok: false, reason: problems[0], problems, probe: keep };
  const runs = [];
  let a = 0;
  for (let i = 1; i <= totalFrames; i++) if (i === totalFrames || sigs[i] !== sigs[a]) { runs.push([a, i]); a = i; }
  const statics = [];
  for (const [s, e] of runs) {
    if (e - s < HYBRID.minConst) continue;
    const g = await page.evaluate((i) => window.__runner.hybrid.geometryAt(i), s);
    if (g.ok && g.hidden) { statics.push({ a: s, b: e, kind: 'hidden', box: null }); continue; }
    // stretches that keep the same source frame
    const consts = [];
    for (let j = s; j < e;) { let k = j + 1; while (k < e && src[k] === src[j]) k++; if (k - j >= HYBRID.minConst) consts.push([j, k]); j = k; }
    for (const [ca, cb] of consts) statics.push({ a: ca, b: cb, kind: 'const', box: null });
    if (!g.ok) continue; // an unsupported window here: the browser draws what is not constant
    const v = visible(g.box);
    if (v.w < 2 || v.h < 2) continue;
    if (enlarges(g.box)) { enlargedSource = true; continue; }
    // in the gaps between them, stretches where the source plays forward one frame per frame (from any start; the end is held)
    const gaps = [];
    let cursor = s;
    for (const [ca, cb] of consts) { if (ca > cursor) gaps.push([cursor, ca]); cursor = cb; }
    if (cursor < e) gaps.push([cursor, e]);
    for (const [ga, gb] of gaps) {
      for (let j = ga; j < gb;) {
        if (!lay[j]) { j++; continue; }
        let k = j + 1;
        while (k < gb && lay[k] && src[k] === Math.min(src[j] + (k - j), frameCount - 1)) k++;
        if (k - j >= HYBRID.minRun) statics.push({ a: j, b: k, kind: 'layer', box: g.box, vis: v, fit: g.fit, src0: src[j] });
        j = k;
      }
    }
  }
  statics.sort((x, y) => x.a - y.a);
  const covered = statics.reduce((n, r) => n + (r.b - r.a), 0);
  const coverage = covered / totalFrames;
  const changing = [];
  let cursor = 0;
  for (const r of statics) { if (r.a > cursor) changing.push([cursor, r.a]); cursor = r.b; }
  if (cursor < totalFrames) changing.push([cursor, totalFrames]);
  const probeMs = Math.round(performance.now() - t0);
  const kinds = { layer: 0, const: 0, hidden: 0 };
  for (const r of statics) kinds[r.kind]++;
  if (enlargedSource) reasons.unshift(`the source video is smaller than the window it is shown in (${sourceSize.width}x${sourceSize.height}), so it is enlarged and only the browser reproduces that exactly; a larger source video renders faster`);
  const why = reasons.length ? ` (${reasons.slice(0, 2).join(', ')})` : '';
  if (!statics.length) return { ok: false, reason: `no steady stretch${why}`, coverage, probeMs, probe: keep };
  if (coverage < HYBRID.minCoverage) return { ok: false, reason: `only ${Math.round(coverage * 100)}% of the frames are steady${why}`, coverage, probeMs, probe: keep };
  return { ok: true, statics, changing, coverage, probeMs, runs: runs.length, src, kinds, browserFrames: totalFrames - covered, probe: keep };
}

/** Source frames the browser path needs: the animated frames, one frame of each constant stretch, and anything the checks sample. */
export const sourceFramesNeeded = (plan, frameCount, extra = []) => {
  const at = (i) => Math.min(plan.src[i], frameCount - 1);
  const out = new Set(extra.map(at));
  for (const [c, d] of plan.changing) for (let i = c; i < d; i++) out.add(at(i));
  for (const r of plan.statics) if (r.kind === 'const') out.add(at(r.a));
  return [...out].sort((x, y) => x - y);
};

/** Captures the layers of every layered stretch (and the picture of every hidden one). Returns one entry per stretch; constant ones are filled by browserJobs. */
export async function captureHybridInputs({ page, cdp, plan, dir, signal, onStep }) {
  await fs.mkdir(dir, { recursive: true });
  const files = [];
  for (let k = 0; k < plan.statics.length; k++) {
    if (signal?.aborted) throw new CancelledError();
    const r = plan.statics[k];
    const f = {};
    if (r.kind === 'const') { files.push(f); continue; }
    await page.evaluate((i) => window.__runner.hybrid.prepare(i), r.a);
    if (r.kind === 'layer') {
      for (const kind of ['below', 'above', 'mask']) {
        await page.evaluate((kd) => window.__runner.hybrid.show(kd), kind);
        if (kind === 'above') await cdp.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
        const png = await shot(cdp);
        if (kind === 'above') await cdp.send('Emulation.setDefaultBackgroundColorOverride', {});
        f[kind] = path.join(dir, `run${k}-${kind}.png`);
        await fs.writeFile(f[kind], png);
      }
      f.aboveBox = await alphaBox(f.above, signal);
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

/**
 * The frames the browser must draw completely (its own render, video included): every animated frame, named by frame number in
 * `<dir>/full`, and the first frame of each constant stretch (`files[k].full`). Returns [{ i, file }].
 */
export function browserJobs({ plan, files, dir }) {
  const jobs = [];
  for (const [c, d] of plan.changing) for (let i = c; i < d; i++) jobs.push({ i, file: path.join(dir, 'full', `${pad6(i)}.png`) });
  plan.statics.forEach((r, k) => { if (r.kind === 'const') { files[k].full = path.join(dir, `run${k}-full.png`); jobs.push({ i: r.a, file: files[k].full }); } });
  return jobs;
}

/** Draws the jobs on one or several pages (a frame is a pure function of its number, so any page can draw any frame). */
export async function captureBrowserFrames({ workers, jobs, dir, signal, onFrame }) {
  await fs.mkdir(path.join(dir, 'full'), { recursive: true });
  await Promise.all(workers.map((w) => w.page.evaluate(() => window.__runner.hybrid?.show('normal'))));
  let next = 0; let done = 0; let failure = null;
  await Promise.all(workers.map(async (w) => {
    while (!failure && next < jobs.length) {
      if (signal?.aborted) { failure ||= new CancelledError(); return; }
      const j = jobs[next++];
      try {
        await w.page.evaluate((k) => window.__runner.renderFrame(k), j.i).catch((e) => { throw new RenderError(/crash|closed|disconnected|Target page/i.test(String(e.message)) ? 'BROWSER_CRASHED' : 'TEMPLATE_ERROR', `renderAt failed at frame ${j.i}: ${String(e.message).split('\n')[0]}`); });
        await fs.writeFile(j.file, await shot(w.cdp));
      } catch (e) { failure ||= e; return; }
      onFrame?.(++done);
    }
  }));
  if (failure) throw failure;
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
  const chains = [];
  const vidRuns = plan.statics.filter((r) => r.kind === 'layer');
  // the source only goes into the graph when some stretch is built from it (a template that only freezes needs none)
  if (vidRuns.length) {
    const srcIdx = addInput(['-i', source.path]);
    // stay in the source's own YUV format until the window is scaled and cropped: scaling packed RGB is about 5x slower
    const norm = `[${srcIdx}:v]${normalizeFilter(source.meta)},tpad=stop=-1:stop_mode=clone`;
    chains.push(vidRuns.length === 1 ? `${norm}[sv0]` : `${norm},split=${vidRuns.length}${vidRuns.map((_, i) => `[sv${i}]`).join('')}`);
  }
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
    if (r.kind !== 'layer') { chains.push(`${still(f.full, n, 'yuv420p')},setsar=1[${out}]`); return; } // one picture, held for n frames
    const sv = `sv${v++}`;
    const { box, vis } = r;
    const scale = r.fit === 'cover' ? `scale=${box.w}:${box.h}:force_original_aspect_ratio=increase:flags=bicubic,crop=${box.w}:${box.h}` : `scale=${box.w}:${box.h}:flags=bicubic`;
    const yuv = sourceYuvOk && even(box.x, box.y, box.w, box.h, vis.x, vis.y, vis.w, vis.h);
    // STUDIO_TEST_BREAK_HYBRID is a test hook: it flips the video upside down so the check against the browser must catch it
    const cropTo = `crop=${vis.w}:${vis.h}:${vis.x - box.x}:${vis.y - box.y}:exact=1${process.env.STUDIO_TEST_BREAK_HYBRID === '1' ? ',vflip' : ''}`;
    // the source frame shown at the stretch's first output frame (the source may start anywhere: a replay after a rewind)
    chains.push(`[${sv}]trim=start_frame=${r.src0}:end_frame=${r.src0 + n},setpts=PTS-STARTPTS,${scale},${cropTo},format=${yuv ? 'yuv420p' : 'rgb24'}[v${si}]`);
    chains.push(`${still(f.mask, n, 'gray', `crop=${vis.w}:${vis.h}:${vis.x}:${vis.y}`)}[m${si}]`);
    chains.push(`[v${si}][m${si}]alphamerge[va${si}]`);
    chains.push(`${still(f.below, n, yuv ? 'yuv420p' : 'rgb24')}[b${si}]`);
    chains.push(`[b${si}][va${si}]overlay=${vis.x}:${vis.y}:format=${yuv ? 'yuv420' : 'auto'}[c${si}]`);
    // the layer in front only needs blending where it has pixels
    const ab = f.aboveBox;
    chains.push(`${still(f.above, n, yuv ? 'yuva420p' : 'rgba', ab ? `crop=${ab.w}:${ab.h}:${ab.x}:${ab.y}` : null)}[a${si}]`);
    const at = ab ? `${ab.x}:${ab.y}` : '0:0';
    chains.push(yuv ? `[c${si}][a${si}]overlay=${at}:format=yuv420,setsar=1[${out}]` : `[c${si}][a${si}]overlay=${at}:format=auto,${CONV},format=yuv420p,setsar=1[${out}]`);
  });
  chains.push(`${labels.join('')}concat=n=${labels.length}:v=1:a=0${video.gpu ? `,format=${video.pixFmt}` : ''}[vout]`);
  const audio = buildAudioPlan({ ...audioPlan, firstInput: count });
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-nostdin', '-progress', 'pipe:1', '-nostats', ...(!remote && PERF.encoderThreads > 0 ? ['-filter_complex_threads', String(PERF.encoderThreads)] : []), ...inputs, ...audio.inputArgs, '-filter_complex', `${chains.join(';')};${audio.filter}`,
    '-map', '[vout]', '-map', '[aout]', ...encodeOutputArgs({ outFile, totalFrames, total, video, threads, preset: PERF.hybridPreset ?? PERF.preset })];
  if (process.env.RENDER_HYBRID_DEBUG === '1') await fs.writeFile(path.join(path.dirname(changingDir), 'compose-args.json'), JSON.stringify(args));
  if (remote) return composeOnRendi({ args, outFile, totalFrames, signal, onProgress });
  const r = await runProcess(BIN.ffmpeg, args, { signal, onStdout: (d) => { for (const m of d.toString().matchAll(/^frame=(\d+)/gm)) onProgress?.(Number(m[1])); } });
  if (r.code !== 0) throw new RenderError('ENCODE_FAILED', `FFmpeg failed in the fast renderer: ${r.stderr.split('\n').filter(Boolean).pop() || 'unknown error'}`);
}

/** Frames whose look is checked against the browser: the middle of each long steady stretch (and 5 frames into the very long ones). */
export function pickSamples(plan) {
  const byLength = (kind) => plan.statics.filter((r) => r.kind === kind).sort((x, y) => (y.b - y.a) - (x.b - x.a));
  const sample = [];
  // the stretches built from layers (middle, and 5 frames in for the very long ones), then the repeated ones (first frame after
  // the browser's own, and the middle: they prove the repeat starts and lasts as planned), then the browser-drawn joins
  for (const r of byLength('layer').slice(0, 6)) { sample.push(Math.floor((r.a + r.b) / 2)); if (r.b - r.a > 60) sample.push(r.a + 5); }
  for (const r of [...byLength('const'), ...byLength('hidden')].slice(0, 3)) { sample.push(Math.floor((r.a + r.b) / 2)); sample.push(r.b - 1); }
  return [...new Set(sample)].sort((x, y) => x - y).slice(0, HYBRID.maxSamples);
}

const lastLine = (s) => String(s || '').trim().split('\n').filter(Boolean).pop() || '';
const numbered = (k) => String(k + 1).padStart(3, '0');

/**
 * The half of the check that does not need the finished MP4: the browser's own render of the sample frames, and the same frames
 * after the colour conversion and H.264 settings of a real render (the best a normal render can reach). It can run while FFmpeg
 * is still encoding, so the check adds almost nothing to the wall time.
 */
export async function prepareVerify({ page, cdp, samples, dir, signal }) {
  await fs.mkdir(dir, { recursive: true });
  for (let k = 0; k < samples.length; k++) {
    if (signal?.aborted) throw new CancelledError();
    await page.evaluate((i) => window.__runner.renderFrame(i), samples[k]);
    await fs.writeFile(path.join(dir, `ref_${numbered(k)}.png`), await shot(cdp));
  }
  const enc = await runProcess(BIN.ffmpeg, ['-v', 'error', '-nostdin', '-y', '-framerate', String(FPS), '-i', 'ref_%03d.png', '-vf', 'scale=flags=accurate_rnd+full_chroma_int:out_color_matrix=bt709:out_range=tv,format=yuv420p',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', String(VIDEO.crf), '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', 'floor.mp4'], { signal, cwd: dir });
  if (enc.code !== 0) throw new RenderError('VERIFY_FAILED', `Could not build the quality yardstick: ${lastLine(enc.stderr)}`);
  const dec = await runProcess(BIN.ffmpeg, ['-v', 'error', '-nostdin', '-y', '-i', 'floor.mp4', '-fps_mode', 'passthrough', 'floor_%03d.png'], { signal, cwd: dir });
  if (dec.code !== 0) throw new RenderError('VERIFY_FAILED', `Could not read the quality yardstick: ${lastLine(dec.stderr)}`);
  return true;
}

/**
 * Compares sample frames of the finished MP4 with the browser's own render of the same frames. A lossy H.264 frame can never
 * equal a lossless browser frame, so the yardstick is "how far is the browser frame from itself after the same encode"
 * (what the normal renderer inevitably loses): the hybrid frame must not be worse than that by more than HYBRID.tolerance.
 * `prepared` is the result of prepareVerify (started earlier); without it the preparation happens here.
 */
export async function verifyHybrid({ page, cdp, outFile, samples, dir, signal, prepared }) {
  const idx = samples;
  await fs.mkdir(dir, { recursive: true });
  if (!prepared) await prepareVerify({ page, cdp, samples, dir, signal });
  const expr = idx.map((i) => `eq(n\\,${i})`).join('+');
  const ex = await runProcess(BIN.ffmpeg, ['-v', 'error', '-nostdin', '-i', outFile, '-vf', `select='${expr}'`, '-fps_mode', 'passthrough', 'out_%03d.png'], { signal, cwd: dir });
  if (ex.code !== 0) throw new RenderError('VERIFY_FAILED', `Could not read back the fast render: ${lastLine(ex.stderr)}`);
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
