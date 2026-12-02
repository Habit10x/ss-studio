// Can THIS computer render? Runs the pieces a render needs on tiny synthetic input and reports each: FFmpeg and ffprobe, the H.264
// and AAC encoders, the video filters of the fast renderer, the audio filters of the mix, and the browser drawing a frame.
//   node agent/agent.mjs --selftest        (the Mac installer runs this before it connects the computer)
// Exit code 0 when everything a render needs works. The GPU encoder is reported but never required.
import { spawnSync } from 'node:child_process';
import { BIN } from '../src/config.js';
import { getBrowser, closeBrowser } from '../src/renderer.js';
import { detectGpuEncoder } from '../src/ffmpeg.js';

const ff = (args, bin = BIN.ffmpeg) => {
  const r = spawnSync(bin, ['-hide_banner', '-nostdin', '-v', 'error', ...args], { encoding: 'utf8', timeout: 90_000, windowsHide: true });
  if (r.error) throw new Error(r.error.code === 'ENOENT' ? `${bin} was not found` : r.error.message);
  if (r.status !== 0) throw new Error(String(r.stderr || '').trim().split('\n').filter(Boolean).pop() || `exit code ${r.status}`);
  return r;
};
const lavfi = (spec) => ['-f', 'lavfi', '-i', spec];

// the same kinds of steps composeHybrid builds: normalise, hold the last frame, trim, scale, crop, mask, layer twice, repeat a still, concat
const VIDEO_GRAPH = [
  '[0:v]fps=30,tpad=stop=-1:stop_mode=clone,trim=start_frame=0:end_frame=10,setpts=PTS-STARTPTS,scale=96:96:force_original_aspect_ratio=increase:flags=bicubic,crop=96:96,crop=96:96:0:0:exact=1,format=yuv420p[v]',
  '[1:v]crop=96:96:0:0,format=gray,loop=loop=9:size=1,setpts=N/30/TB[m]',
  '[v][m]alphamerge[va]',
  '[2:v]scale=flags=accurate_rnd+full_chroma_int:out_color_matrix=bt709:out_range=tv,format=yuv420p,loop=loop=9:size=1,setpts=N/30/TB[b]',
  '[b][va]overlay=0:0:format=yuv420[c]',
  '[3:v]crop=48:48:0:0,format=yuva420p,loop=loop=9:size=1,setpts=N/30/TB[a]',
  '[c][a]overlay=10:10:format=yuv420,setsar=1[g0]',
  '[4:v]scale=flags=accurate_rnd+full_chroma_int:out_color_matrix=bt709:out_range=tv,format=yuv420p,loop=loop=4:size=1,setpts=N/30/TB,setsar=1[g1]',
  '[g0][g1]concat=n=2:v=1:a=0[out]',
].join(';');
// the audio mix of buildAudioPlan: resample, loop, fade, delay, mix without normalising, pad to length, limit
const AUDIO_GRAPH = [
  '[0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=0:1,asetpts=PTS-STARTPTS,aloop=loop=-1:size=48000,afade=t=in:st=0:d=0.1,afade=t=out:st=0.5:d=0.3,adelay=200|200,volume=0.5[a0]',
  '[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asplit=2[a1][a2]',
  '[a2]anullsink',
  '[a0][a1]amix=inputs=2:normalize=0:duration=longest:dropout_transition=0,apad=whole_dur=1,alimiter=limit=0.97:level=0,atrim=end=1[aout]',
].join(';');

export async function selftest({ log = console.log, keepBrowser = false } = {}) {
  const checks = [];
  const check = async (name, fn) => {
    try { const detail = await fn(); checks.push({ name, ok: true, detail }); log(`  ok    ${name}${detail ? `: ${detail}` : ''}`); } catch (e) { checks.push({ name, ok: false, detail: e.message }); log(`  FAIL  ${name}: ${e.message}`); }
  };
  await check('FFmpeg runs', () => spawnSync(BIN.ffmpeg, ['-version'], { encoding: 'utf8', windowsHide: true }).stdout.split('\n')[0].replace('ffmpeg version ', '').split(' ').slice(0, 1).join(' '));
  await check('ffprobe runs', () => { const r = spawnSync(BIN.ffprobe, ['-version'], { encoding: 'utf8', windowsHide: true }); if (r.status !== 0) throw new Error('ffprobe did not run'); return r.stdout.split('\n')[0].replace('ffprobe version ', '').split(' ')[0]; });
  await check('H.264 (x264) and AAC encoders', () => {
    const enc = spawnSync(BIN.ffmpeg, ['-hide_banner', '-encoders'], { encoding: 'utf8', windowsHide: true }).stdout;
    const missing = ['libx264', 'aac'].filter((n) => !new RegExp(`\\s${n}\\s`).test(enc));
    if (missing.length) throw new Error(`this FFmpeg build has no ${missing.join(' or ')} encoder`);
  });
  await check('video filters of the fast renderer', () => {
    ff([...lavfi('testsrc2=size=160x160:rate=30:duration=1'), ...lavfi('color=c=white:size=96x96:rate=30:duration=1'), ...lavfi('color=c=gray:size=96x96:rate=30:duration=1'), ...lavfi('color=c=red@0.8:size=48x48:rate=30:duration=1,format=rgba'), ...lavfi('color=c=blue:size=96x96:rate=30:duration=1'),
      '-filter_complex', VIDEO_GRAPH, '-map', '[out]', '-f', 'null', '-']);
    // the helpers of the checks: pick frames, find the opaque rectangle of a layer, compare two pictures
    ff([...lavfi('testsrc2=size=64x64:rate=30:duration=1'), ...lavfi('testsrc2=size=64x64:rate=30:duration=1'), '-filter_complex', '[0:v]select=eq(n\\,2)[x];[x][1:v]ssim', '-f', 'null', '-']);
    ff([...lavfi('color=c=red:size=64x64:rate=5:duration=1,format=rgba'), '-vf', 'alphaextract,cropdetect=limit=0:round=2:skip=0:reset=0', '-f', 'null', '-']);
  });
  await check('audio filters of the mix', () => { ff([...lavfi('sine=frequency=440:duration=1'), ...lavfi('sine=frequency=330:duration=1'), '-filter_complex', AUDIO_GRAPH, '-map', '[aout]', '-f', 'null', '-']); });
  await check('browser draws a frame', async () => {
    const browser = await getBrowser();
    const context = await browser.newContext({ viewport: { width: 200, height: 200 } });
    try {
      const page = await context.newPage();
      await page.setContent('<body style="margin:0;background:#c33;font:30px sans-serif">Hello</body>');
      const png = await page.screenshot();
      if (png.length < 200) throw new Error('the picture is empty');
    } finally { await context.close(); }
    return `Chromium ${browser.version()}`;
  });
  const gpu = await detectGpuEncoder().catch(() => null);
  log(`  info  GPU encoder: ${gpu ? gpu.label : 'none found (the CPU encoder is used)'}`);
  if (!keepBrowser) await closeBrowser().catch(() => {});
  return { ok: checks.every((c) => c.ok), checks, gpu: gpu?.label || null };
}
