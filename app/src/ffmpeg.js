// FFmpeg / ffprobe wrappers. Everything uses argument arrays (never a shell string).
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BIN, VIDEO, LIMITS, PERF } from './config.js';
import { RenderError, CancelledError } from './errors.js';
import { audioSegments } from '../shared/segments.js';

const SR = 48000;
const live = new Set();

export function killTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* ignore */ }
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
  }
}
export function killAllChildren() { for (const c of live) killTree(c); }
process.on('exit', killAllChildren);

/** Runs a process to completion, capturing stdout and the stderr tail. Abort kills the whole process tree. */
export function runProcess(bin, args, { signal, cwd, onStdout, onStderr } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CancelledError());
    const child = spawn(bin, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    live.add(child);
    const out = [];
    const tail = [];
    child.stdout.on('data', (d) => { out.push(d); onStdout?.(d); });
    child.stderr.on('data', (d) => {
      tail.push(d.toString());
      if (tail.length > 60) tail.shift();
      onStderr?.(d);
    });
    const onAbort = () => killTree(child);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (e) => { live.delete(child); reject(new RenderError('TOOL_MISSING', `Could not start ${path.basename(bin)}: ${e.message}`)); });
    child.on('close', (code) => {
      live.delete(child);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) return reject(new CancelledError());
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: tail.join('').trim() });
    });
  });
}

const lastLine = (s) => (s || '').trim().split('\n').filter(Boolean).pop() || '';

function parseRate(s) {
  if (!s || s === '0/0') return 0;
  const [a, b] = s.split('/').map(Number);
  return b ? a / b : a;
}

/** Reads dimensions (after rotation and SAR), duration, audio presence etc. */
export async function probeMedia(file, { signal } = {}) {
  const r = await runProcess(BIN.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file], { signal });
  if (r.code !== 0) throw new RenderError('UNREADABLE_MEDIA', `FFprobe could not read this file: ${lastLine(r.stderr) || 'unknown error'}`);
  let j;
  try { j = JSON.parse(r.stdout); } catch { throw new RenderError('UNREADABLE_MEDIA', 'FFprobe returned unreadable output'); }
  const streams = j.streams || [];
  const v = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const a = streams.find((s) => s.codec_type === 'audio');
  const meta = {
    hasVideo: !!v, hasAudio: !!a,
    formatName: j.format?.format_name, size: Number(j.format?.size) || 0,
    audioCodec: a?.codec_name, audioDuration: Number(a?.duration) || Number(j.format?.duration) || 0,
  };
  if (v) {
    const rotation = Number(v.side_data_list?.find((d) => d.rotation != null)?.rotation ?? v.tags?.rotate ?? 0) || 0;
    const [sn, sd] = String(v.sample_aspect_ratio || '1:1').split(':').map(Number);
    const sar = sn > 0 && sd > 0 ? sn / sd : 1;
    const swap = Math.abs(rotation) % 180 === 90;
    let w = swap ? v.height : v.width;
    const h = swap ? v.width : v.height;
    if (Math.abs(sar - 1) > 0.01) w = Math.round(w * sar);
    Object.assign(meta, {
      width: w, height: h, storedWidth: v.width, storedHeight: v.height, rotation, sar,
      duration: Number(v.duration) || Number(j.format?.duration) || 0,
      fps: parseRate(v.avg_frame_rate) || parseRate(v.r_frame_rate), videoCodec: v.codec_name, pixFmt: v.pix_fmt, colorSpace: v.color_space, colorRange: v.color_range,
    });
  } else {
    meta.duration = Number(j.format?.duration) || 0;
  }
  return meta;
}

export function assertUsableVideo(meta) {
  if (!meta.hasVideo) throw new RenderError('NO_VIDEO', 'The file has no video stream');
  if (!(meta.width > 0 && meta.height > 0)) throw new RenderError('BAD_VIDEO', 'The video has no readable dimensions');
  if (meta.width > LIMITS.maxDimension || meta.height > LIMITS.maxDimension) throw new RenderError('VIDEO_TOO_LARGE', `Video is ${meta.width}x${meta.height}; the maximum is ${LIMITS.maxDimension}px on either side`);
  if (!(meta.duration > 0)) throw new RenderError('BAD_VIDEO', 'The video has no readable duration');
  if (meta.duration > LIMITS.maxSourceSeconds) throw new RenderError('VIDEO_TOO_LONG', `Video is ${meta.duration.toFixed(1)}s; the maximum is ${LIMITS.maxSourceSeconds}s`);
  return meta;
}

export function assertUsableAudio(meta) {
  if (!meta.hasAudio) throw new RenderError('NO_AUDIO', 'The file has no audio stream');
  if (!(meta.audioDuration > 0)) throw new RenderError('BAD_AUDIO', 'The audio has no readable duration');
  return meta;
}

/**
 * Integrated loudness (LUFS, EBU R128) and sample peak (dBFS) of an audio file. `lufs` is null for clips too short
 * to measure (under about 0.4 s). Resolves with null when FFmpeg cannot analyse the file.
 */
export async function measureLoudness(file, { signal } = {}) {
  const r = await runProcess(BIN.ffmpeg, ['-hide_banner', '-nostdin', '-nostats', '-i', file, '-vn', '-af', 'ebur128=framelog=quiet,volumedetect', '-f', 'null', '-'], { signal });
  if (r.code !== 0) return null;
  const lufs = /\n\s*I:\s+(-?\d+(?:\.\d+)?)\s+LUFS/.exec(`\n${r.stderr}`);
  const peak = /max_volume:\s+(-?\d+(?:\.\d+)?)\s+dB/.exec(r.stderr);
  if (!peak) return null;
  return { lufs: lufs ? Number(lufs[1]) : null, peakDb: Number(peak[1]) };
}

// Level every imported pack aims for. Music is matched by loudness (a quiet and a loud track end up equally loud under the
// same musicVolume); a short effect has no meaningful loudness, so it is matched by its peak.
export const NORMALIZE = { musicLufs: -14, sfxPeakDb: -3, maxBoostDb: 12, maxCutDb: -24, headroomDb: -1 };

/** Gain in dB to bring a measured clip to the shared level; 0 when it cannot be measured. Never pushes the peak over -1 dBFS. */
export function computeGainDb(kind, m) {
  if (!m || !Number.isFinite(m.peakDb)) return 0;
  let g = kind === 'music' && Number.isFinite(m.lufs) ? NORMALIZE.musicLufs - m.lufs : NORMALIZE.sfxPeakDb - m.peakDb;
  g = Math.min(g, NORMALIZE.headroomDb - m.peakDb, NORMALIZE.maxBoostDb);
  g = Math.max(g, NORMALIZE.maxCutDb);
  return Math.round(g * 10) / 10;
}

/** Crop warning when a source of another aspect ratio is covered into 9:16. */
export function cropInfo(meta) {
  const s = Math.max(VIDEO.width / meta.width, VIDEO.height / meta.height);
  const visibleW = Math.min(1, VIDEO.width / (meta.width * s));
  const visibleH = Math.min(1, VIDEO.height / (meta.height * s));
  return { visibleFraction: visibleW * visibleH, visibleWidth: visibleW, visibleHeight: visibleH };
}

/** Video filter chain that normalises any source to CFR 30 fps, square pixels, downscale-only to cover 1080x1920. */
export function normalizeFilter(meta) {
  const f = [];
  if (Math.abs((meta.sar || 1) - 1) > 0.01) f.push('scale=trunc(iw*sar/2)*2:ih', 'setsar=1');
  f.push(`fps=${VIDEO.fps}`);
  const s = Math.max(VIDEO.width / meta.width, VIDEO.height / meta.height);
  if (s < 1) {
    const even = (n) => Math.max(2, Math.round(n / 2) * 2);
    f.push(`scale=${even(meta.width * s)}:${even(meta.height * s)}:flags=lanczos`);
  }
  return f.join(',');
}

const pad6 = (n) => String(n).padStart(6, '0');
export const frameName = (n) => `${pad6(n)}.png`;

/** Number of frames the normalisation produces, without writing any (decodes once). */
export async function countNormalizedFrames(file, meta, { signal } = {}) {
  let frames = 0;
  const r = await runProcess(BIN.ffmpeg, ['-v', 'error', '-nostdin', '-nostats', '-progress', 'pipe:1', '-i', file, '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', normalizeFilter(meta), '-fps_mode', 'passthrough', '-f', 'null', '-'], {
    signal, onStdout: (d) => { for (const m of d.toString().matchAll(/^frame=(\d+)/gm)) frames = Number(m[1]); },
  });
  if (r.code !== 0 || frames < 1) throw new RenderError('DECODE_FAILED', `Could not decode the video: ${lastLine(r.stderr)}`);
  return frames;
}

/** Decodes the whole source to numbered PNGs (000000.png ...). Returns the frame count. */
export async function spoolFrames(file, meta, outDir, { signal } = {}) {
  await fs.mkdir(outDir, { recursive: true });
  const r = await runProcess(BIN.ffmpeg, ['-v', 'error', '-nostdin', '-i', file, '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', normalizeFilter(meta), '-fps_mode', 'passthrough', '-start_number', '0', path.join(outDir, '%06d.png')], { signal });
  if (r.code !== 0) throw new RenderError('DECODE_FAILED', `Could not decode the video: ${lastLine(r.stderr)}`);
  const n = (await fs.readdir(outDir)).filter((x) => /^\d{6}\.png$/.test(x)).length;
  if (n < 1) throw new RenderError('DECODE_FAILED', 'Decoding produced no frames');
  return n;
}

/**
 * Writes only the wanted frames (a sorted list of frame numbers) as numbered PNGs (000123.png ...), decoding the source once.
 * The picture is the same as in the full spool: same filter chain.
 */
export async function spoolSelected(file, meta, outDir, indices, { signal } = {}) {
  await fs.mkdir(outDir, { recursive: true });
  const sorted = [...new Set(indices)].sort((a, b) => a - b);
  if (!sorted.length) return 0;
  // consecutive numbers become one between(a,b)
  const parts = [];
  for (let i = 0; i < sorted.length;) { let j = i; while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++; parts.push(sorted[i] === sorted[j] ? `eq(n\\,${sorted[i]})` : `between(n\\,${sorted[i]}\\,${sorted[j]})`); i = j + 1; }
  const tmp = path.join(outDir, 'sel');
  await fs.mkdir(tmp, { recursive: true });
  const r = await runProcess(BIN.ffmpeg, ['-v', 'error', '-nostdin', '-i', file, '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', `${normalizeFilter(meta)},select='${parts.join('+')}'`, '-fps_mode', 'passthrough', '-start_number', '0', path.join(tmp, '%06d.png')], { signal });
  if (r.code !== 0) throw new RenderError('DECODE_FAILED', `Could not decode the video: ${lastLine(r.stderr)}`);
  const made = (await fs.readdir(tmp)).filter((x) => /^\d{6}\.png$/.test(x)).sort();
  // the k-th file is the k-th wanted frame (frames come out in order); a source that ends early yields fewer
  for (let k = 0; k < made.length && k < sorted.length; k++) await fs.rename(path.join(tmp, made[k]), path.join(outDir, frameName(sorted[k])));
  await fs.rm(tmp, { recursive: true, force: true });
  return Math.min(made.length, sorted.length);
}

/** Extracts one normalised frame (same filter chain as the spool, so it is the same picture). */
export async function extractFrame(file, meta, index, outFile, { signal } = {}) {
  await fs.mkdir(path.dirname(outFile), { recursive: true });
  const r = await runProcess(BIN.ffmpeg, ['-v', 'error', '-nostdin', '-y', '-i', file, '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', `${normalizeFilter(meta)},select=eq(n\\,${index})`, '-fps_mode', 'passthrough', '-frames:v', '1', outFile], { signal });
  try { const st = await fs.stat(outFile); if (st.size > 0 && r.code === 0) return true; } catch { /* missing */ }
  return false;
}

/**
 * Builds the FFmpeg audio side: extra inputs + one filter_complex that ends in [aout].
 * Input 0 is always the video pipe, so audio inputs start at index 1.
 *
 * @param plan.source    { path, hasAudio, segments, volume }   original audio, driven by the source segments
 * @param plan.events    [{ path, start, offset, duration, volume, loop, fadeIn, fadeOut, fileDuration }]
 * @param plan.total     total output seconds
 */
export function buildAudioPlan({ source, events, total, firstInput = 1 }) {
  const inputArgs = [];
  const chains = [];
  const labels = [];
  let next = firstInput;
  const stereo = `aresample=${SR},aformat=sample_fmts=fltp:channel_layouts=stereo`;
  const ms = (s) => Math.max(0, Math.round(s * 1000));
  const num = (n) => Number(n.toFixed(6));

  if (source?.hasAudio && source.volume > 0) {
    const segs = audioSegments(source.segments).filter((s) => s.outStart < total - 1e-6);
    if (segs.length) {
      const idx = next++;
      inputArgs.push('-i', source.path);
      const pre = segs.length === 1 ? [`[${idx}:a]${stereo}[src0]`] : [`[${idx}:a]${stereo},asplit=${segs.length}${segs.map((_, i) => `[src${i}]`).join('')}`];
      chains.push(...pre);
      segs.forEach((s, i) => {
        const len = Math.min(s.srcEnd - s.srcStart, total - s.outStart);
        const parts = [`atrim=start=${num(s.srcStart)}:end=${num(s.srcStart + len)}`, 'asetpts=PTS-STARTPTS', `volume=${num(source.volume)}`];
        if (ms(s.outStart) > 0) parts.push(`adelay=${ms(s.outStart)}:all=1`);
        chains.push(`[src${i}]${parts.join(',')}[o${labels.length}]`);
        labels.push(`[o${labels.length}]`);
      });
    }
  }

  for (const e of events) {
    const idx = next++;
    inputArgs.push('-i', e.path);
    const dur = Math.min(e.duration, total - e.start);
    const parts = [stereo];
    if (e.offset > 0) parts.push(`atrim=start=${num(e.offset)}`, 'asetpts=PTS-STARTPTS');
    if (e.loop) {
      const samples = Math.max(1, Math.min(2147483647, Math.floor(Math.max(0.05, (e.fileDuration || dur) - (e.offset || 0)) * SR)));
      parts.push(`aloop=loop=-1:size=${samples}`);
    }
    parts.push(`atrim=end=${num(dur)}`, 'asetpts=PTS-STARTPTS');
    if (e.fadeIn > 0) parts.push(`afade=t=in:st=0:d=${num(Math.min(e.fadeIn, dur))}`);
    if (e.fadeOut > 0) { const fo = Math.min(e.fadeOut, dur); parts.push(`afade=t=out:st=${num(Math.max(0, dur - fo))}:d=${num(fo)}`); }
    parts.push(`volume=${num(e.volume)}`);
    if (ms(e.start) > 0) parts.push(`adelay=${ms(e.start)}:all=1`);
    chains.push(`[${idx}:a]${parts.join(',')}[o${labels.length}]`);
    labels.push(`[o${labels.length}]`);
  }

  let filter;
  if (!labels.length) {
    filter = `anullsrc=r=${SR}:cl=stereo,atrim=end=${num(total)}[aout]`; // silent track
  } else {
    const mix = labels.length > 1 ? `${labels.join('')}amix=inputs=${labels.length}:normalize=0:duration=longest:dropout_transition=0,` : `${labels[0]}`;
    // apad must come right after the mix: an aresample between amix and apad stops the padding, which left the
    // audio track shorter than the video (found by the T03 audio check). Every branch is already 48 kHz stereo.
    chains.push(`${mix}apad=whole_dur=${num(total)},alimiter=limit=0.97:level=0,atrim=end=${num(total)}[aout]`);
    filter = chains.join(';');
  }
  return { inputArgs, filter, hasMix: labels.length > 0, mixed: labels.length };
}

// ---------------------------------------------------------------- video encoder: CPU (x264) or the GPU's H.264 encoder
export const CPU_ENCODER = { name: 'libx264', label: 'CPU (x264)', pixFmt: 'yuv420p', gpu: false };
// Quality settings aim at the same look as x264 CRF 20; each is checked by a real test encode before it is ever used.
const GPU_ENCODERS = {
  h264_nvenc: { label: 'NVIDIA NVENC', pixFmt: 'yuv420p', args: ['-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', '21', '-b:v', '0', '-profile:v', 'high'] },
  h264_qsv: { label: 'Intel Quick Sync', pixFmt: 'nv12', args: ['-preset', 'slow', '-global_quality', '21', '-profile:v', 'high'] },
  h264_amf: { label: 'AMD AMF', pixFmt: 'nv12', args: ['-quality', 'quality', '-rc', 'cqp', '-qp_i', '20', '-qp_p', '22', '-profile:v', 'high'] },
  h264_videotoolbox: { label: 'Apple VideoToolbox', pixFmt: 'yuv420p', args: ['-q:v', '65', '-profile:v', 'high'] },
};
const GPU_ORDER = { win32: ['h264_nvenc', 'h264_qsv', 'h264_amf'], darwin: ['h264_videotoolbox'], linux: ['h264_nvenc', 'h264_qsv'] };
let gpuProbe = null;

/**
 * Finds a working GPU H.264 encoder, or null. An encoder being listed by FFmpeg proves nothing (the build lists NVENC on
 * machines without an NVIDIA card), so each candidate must really encode a short 1080x1920 clip with the production
 * settings. The answer is cached for the life of the process.
 */
export function detectGpuEncoder() {
  gpuProbe ||= (async () => {
    const listed = (await runProcess(BIN.ffmpeg, ['-hide_banner', '-encoders'], { signal: AbortSignal.timeout(15000) }).catch(() => null))?.stdout || '';
    for (const name of GPU_ORDER[process.platform] || []) {
      if (!listed.includes(name)) continue;
      const e = GPU_ENCODERS[name];
      const t = await runProcess(BIN.ffmpeg, [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i', `testsrc2=size=${VIDEO.width}x${VIDEO.height}:rate=${VIDEO.fps}`,
        '-frames:v', '20', '-vf', `format=${e.pixFmt}`, '-c:v', name, ...e.args, '-f', 'null', '-',
      ], { signal: AbortSignal.timeout(30000) }).catch(() => null);
      if (t && t.code === 0) return { name, ...e, gpu: true };
    }
    return null;
  })();
  return gpuProbe;
}

/** Picks the encoder for one video. Previews always use the CPU (tiny and fast); `mode` is cpu | auto | gpu. */
export async function chooseEncoder(mode, quality = 'final') {
  if (quality === 'preview' || mode === 'cpu') return { encoder: CPU_ENCODER, note: null };
  const gpu = await detectGpuEncoder();
  if (gpu) return { encoder: gpu, note: null };
  return { encoder: CPU_ENCODER, note: mode === 'gpu' ? 'No working GPU encoder was found, so the CPU encoder is used' : null };
}

/**
 * Starts FFmpeg reading piped frames. Frames are PNG (final) or JPEG (preview quality).
 * `video` is the encoder from chooseEncoder (default: x264 on the CPU); `threads` limits x264's threads (0 = automatic).
 * Returns { write(buf), end(), done, failed() }.
 */
/** Everything after the filter graph: video codec and settings, colour tags, audio codec, exact length, MP4 container. */
export function encodeOutputArgs({ outFile, totalFrames, total, video = CPU_ENCODER, threads = 0, preset = PERF.preset }) {
  const gpu = video.gpu;
  const videoArgs = gpu
    ? ['-c:v', video.name, ...video.args, ...(process.env.STUDIO_TEST_BREAK_GPU === '1' ? ['-studio_test_bad_option', '1'] : []), '-r', String(VIDEO.fps)]
    : ['-c:v', 'libx264', ...(threads > 0 ? ['-threads', String(threads)] : []), '-preset', preset, '-crf', String(VIDEO.crf), '-pix_fmt', 'yuv420p', '-r', String(VIDEO.fps)];
  return [...videoArgs, '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-c:a', 'aac', '-b:a', '192k', '-ar', String(SR), '-ac', '2', '-frames:v', String(totalFrames), '-t', total.toFixed(6), '-movflags', '+faststart', outFile];
}

export function startEncoder({ outFile, totalFrames, total, audio, quality = 'final', frameCodec = 'png', signal, video = CPU_ENCODER, threads = 0 }) {
  const preview = quality === 'preview';
  const gpu = !preview && video.gpu;
  const vf = preview
    ? `scale=${VIDEO.previewWidth}:${VIDEO.previewHeight}:flags=bicubic:out_color_matrix=bt709:out_range=tv,format=yuv420p`
    : `scale=flags=accurate_rnd+full_chroma_int:out_color_matrix=bt709:out_range=tv,format=${gpu ? video.pixFmt : 'yuv420p'}`;
  const videoArgs = gpu
    // STUDIO_TEST_BREAK_GPU is a test hook: it makes the GPU encode fail so the fallback to x264 can be proven
    ? ['-c:v', video.name, ...video.args, ...(process.env.STUDIO_TEST_BREAK_GPU === '1' ? ['-studio_test_bad_option', '1'] : []), '-r', String(VIDEO.fps)]
    : ['-c:v', 'libx264', ...(threads > 0 ? ['-threads', String(threads)] : []), '-preset', preview ? 'veryfast' : PERF.preset, '-crf', String(preview ? 28 : VIDEO.crf), '-pix_fmt', 'yuv420p', '-r', String(VIDEO.fps)];
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y', '-nostdin',
    '-f', 'image2pipe', '-c:v', frameCodec === 'jpeg' ? 'mjpeg' : 'png', '-framerate', String(VIDEO.fps), '-i', 'pipe:0',
    ...audio.inputArgs,
    '-filter_complex', audio.filter,
    '-map', '0:v', '-map', '[aout]',
    '-vf', vf,
    ...videoArgs,
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-c:a', 'aac', '-b:a', '192k', '-ar', String(SR), '-ac', '2',
    '-frames:v', String(totalFrames), '-t', total.toFixed(6),
    '-movflags', '+faststart', outFile,
  ];
  const child = spawn(BIN.ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
  live.add(child);
  const tail = [];
  let failed = null;
  child.stderr.on('data', (d) => { tail.push(d.toString()); if (tail.length > 60) tail.shift(); });
  child.stdin.on('error', (e) => { failed = failed || e; });
  const onAbort = () => killTree(child);
  signal?.addEventListener('abort', onAbort, { once: true });
  const done = new Promise((resolve) => {
    child.on('error', (e) => { failed = e; live.delete(child); resolve({ code: -1, stderr: e.message }); });
    child.on('close', (code) => { live.delete(child); signal?.removeEventListener('abort', onAbort); resolve({ code, stderr: tail.join('').trim() }); });
  });
  return {
    async write(buf) {
      if (failed || child.exitCode !== null) throw new RenderError('ENCODE_FAILED', `FFmpeg stopped early: ${lastLine(tail.join('')) || failed?.message || 'unknown error'}`);
      if (!child.stdin.write(buf)) await new Promise((res) => child.stdin.once('drain', res));
    },
    end() { try { child.stdin.end(); } catch { /* already closed */ } },
    done,
    failed: () => failed,
    kill: () => killTree(child),
  };
}

/** ffprobe the finished MP4 and compare it with what we asked for. */
export async function verifyOutput(file, { totalFrames, quality = 'final' }) {
  const meta = await runProcess(BIN.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file]);
  const problems = [];
  let info = {};
  try {
    const j = JSON.parse(meta.stdout);
    const v = j.streams?.find((s) => s.codec_type === 'video');
    const a = j.streams?.find((s) => s.codec_type === 'audio');
    const expect = quality === 'preview' ? [VIDEO.previewWidth, VIDEO.previewHeight] : [VIDEO.width, VIDEO.height];
    const duration = Number(j.format?.duration);
    const expected = totalFrames / VIDEO.fps;
    info = { width: v?.width, height: v?.height, codec: v?.codec_name, fps: v?.avg_frame_rate, pixFmt: v?.pix_fmt, audio: a ? `${a.codec_name} ${a.sample_rate}Hz ${a.channels}ch` : null, duration, expected, bytes: Number(j.format?.size) };
    if (!v) problems.push('no video stream');
    else {
      if (v.width !== expect[0] || v.height !== expect[1]) problems.push(`resolution is ${v.width}x${v.height}, expected ${expect[0]}x${expect[1]}`);
      if (v.codec_name !== 'h264') problems.push(`video codec is ${v.codec_name}, expected h264`);
      if (v.avg_frame_rate !== `${VIDEO.fps}/1`) problems.push(`frame rate is ${v.avg_frame_rate}, expected ${VIDEO.fps}/1`);
      if (v.pix_fmt !== 'yuv420p') problems.push(`pixel format is ${v.pix_fmt}, expected yuv420p`);
    }
    if (!a) problems.push('no audio stream');
    else if (a.codec_name !== 'aac' || a.sample_rate !== '48000' || a.channels !== 2) problems.push(`audio is ${a.codec_name} ${a.sample_rate}Hz ${a.channels}ch, expected aac 48000Hz 2ch`);
    if (!(Math.abs(duration - expected) <= 1 / VIDEO.fps + 1e-3)) problems.push(`duration is ${duration?.toFixed?.(3)}s, expected ${expected.toFixed(3)}s (+-1 frame)`);
  } catch (e) {
    problems.push(`could not read the output: ${e.message}`);
  }
  return { ok: problems.length === 0, problems, info };
}
