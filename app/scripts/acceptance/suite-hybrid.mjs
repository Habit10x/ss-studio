// The hybrid fast renderer, against the real engine: compatible templates are rendered much faster with the SAME picture, sound,
// length and frame count; incompatible ones and failed checks fall back to the normal renderer; cancel leaves nothing behind.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createCompositionServer } from '../../src/composition-server.js';
import { closeBrowser } from '../../src/renderer.js';
import { renderWithSeed } from '../render-cli.mjs';
import { APP, assert, eq } from './harness.mjs';
import { ffprobeJson } from './lib.mjs';

const TAGS = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'];
function makeSource(dir, name, seconds, { tagged }) {
  const out = path.join(dir, name);
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-stream_loop', '-1', '-i', path.join(APP, 'samples', 'portrait.mp4'), '-t', String(seconds), '-vf', 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', ...(tagged ? TAGS : []), '-c:a', 'aac', '-ar', '48000', '-b:a', '160k', out], { encoding: 'utf8' });
  assert(r.status === 0, `source: ${r.stderr}`);
  return out;
}
/** Per-frame SSIM of two MP4s: { mean, min } */
function ssim(a, b, dir) {
  const stats = path.join(dir, 'ssim.txt');
  const r = spawnSync('ffmpeg', ['-hide_banner', '-nostdin', '-i', a, '-i', b, '-lavfi', 'ssim=stats_file=ssim.txt', '-f', 'null', '-'], { encoding: 'utf8', cwd: dir });
  assert(r.status === 0, `ssim: ${r.stderr.slice(-200)}`);
  const v = fs.readFileSync(stats, 'utf8').split('\n').map((l) => /All:([0-9.]+)/.exec(l)?.[1]).filter(Boolean).map(Number);
  return { mean: v.reduce((s, x) => s + x, 0) / v.length, min: Math.min(...v), frames: v.length };
}
/** Original-audio samples of an MP4 as 16-bit mono at 16 kHz */
function audioSamples(file) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-nostdin', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', '-'], { maxBuffer: 1 << 28 });
  assert(r.status === 0, 'audio decode');
  return new Int16Array(r.stdout.buffer, r.stdout.byteOffset, Math.floor(r.stdout.length / 2));
}

export async function hybrid({ test }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-hybrid-'));
  const comp = createCompositionServer({ port: 0 });
  await comp.listen();
  const logs = [];
  const render = (o) => renderWithSeed({ source: o.source, template: o.template || 'T01', number: '001', hook: 'Watch carefully', challenge: 'Sell me this pen.', out: path.join(root, o.out), comp, encoder: 'cpu', pages: 1, log: (l, m) => logs.push(`${l}: ${m}`), ...o.opts });
  const tagged = makeSource(root, 'tagged.mp4', 6, { tagged: true });
  const untagged = makeSource(root, 'untagged.mp4', 6, { tagged: false });
  const info = (f) => { const p = ffprobeJson(f); return { v: p.streams.find((s) => s.codec_type === 'video'), a: p.streams.find((s) => s.codec_type === 'audio'), dur: Number(p.format.duration) }; };
  const state = {};
  try {
    await test('HYBRID', 'T01: the fast renderer is used, and its MP4 matches the normal renderer: same size, frame count, duration, format, picture and sound', async () => {
      const t0 = Date.now(); const h = await render({ source: tagged, out: 'h1.mp4', opts: { engine: 'hybrid' } }); const th = (Date.now() - t0) / 1000;
      const t1 = Date.now(); const n = await render({ source: tagged, out: 'n1.mp4', opts: { engine: 'universal' } }); const tn = (Date.now() - t1) / 1000;
      eq(h.engine, 'hybrid', 'the hybrid renderer was used');
      eq(n.engine, 'universal', 'the normal renderer was used');
      assert(h.hybrid.coverage > 0.9, `steady frames ${Math.round(h.hybrid.coverage * 100)}%`);
      const a = info(path.join(root, 'h1.mp4')); const b = info(path.join(root, 'n1.mp4'));
      assert(a.v.width === 1080 && a.v.height === 1920 && a.v.avg_frame_rate === '30/1' && a.v.codec_name === 'h264' && a.v.pix_fmt === 'yuv420p' && a.a.codec_name === 'aac', 'format');
      eq(Number(a.v.nb_frames), Number(b.v.nb_frames), 'identical frame count');
      assert(Math.abs(a.dur - b.dur) < 1 / 30, `duration ${a.dur} vs ${b.dur}`);
      const s = ssim(path.join(root, 'h1.mp4'), path.join(root, 'n1.mp4'), root);
      eq(s.frames, Number(a.v.nb_frames), 'every frame compared');
      assert(s.mean >= 0.99 && s.min >= 0.95, `picture: mean similarity ${s.mean.toFixed(4)}, worst frame ${s.min.toFixed(4)}`);
      const x = audioSamples(path.join(root, 'h1.mp4')); const y = audioSamples(path.join(root, 'n1.mp4'));
      assert(Math.abs(x.length - y.length) <= 16000 / 30, `audio length ${x.length} vs ${y.length}`);
      let diff = 0; let mag = 0; const len = Math.min(x.length, y.length);
      for (let i = 0; i < len; i++) { diff += Math.abs(x[i] - y[i]); mag += Math.abs(y[i]); }
      assert(mag > 0 && diff / mag < 0.02, `sound is the same sample for sample (relative difference ${(diff / mag).toFixed(5)}), so it is in sync`);
      state.t = { th, tn };
      return `picture ${s.mean.toFixed(4)} mean / ${s.min.toFixed(4)} worst; fast ${th.toFixed(1)}s vs normal ${tn.toFixed(1)}s`;
    });

    await test('HYBRID', 'T02 (challenge visible from the first frame): the fast renderer is used and matches the normal renderer', async () => {
      const h = await render({ source: tagged, template: 'T02', out: 'h2.mp4', opts: { engine: 'hybrid' } });
      const n = await render({ source: tagged, template: 'T02', out: 'n2.mp4', opts: { engine: 'universal' } });
      eq(h.engine, 'hybrid', 'the hybrid renderer was used');
      const s = ssim(path.join(root, 'h2.mp4'), path.join(root, 'n2.mp4'), root);
      assert(s.mean >= 0.99 && s.min >= 0.95, `picture: mean ${s.mean.toFixed(4)}, worst ${s.min.toFixed(4)}`);
      eq(h.totalFrames, n.totalFrames, 'frame count');
      return `picture ${s.mean.toFixed(4)} mean / ${s.min.toFixed(4)} worst`;
    });

    await test('HYBRID', 'a source without colour tags still works (colours are converted exactly like the normal renderer does) and matches it', async () => {
      const h = await render({ source: untagged, out: 'h3.mp4', opts: { engine: 'hybrid' } });
      const n = await render({ source: untagged, out: 'n3.mp4', opts: { engine: 'universal' } });
      eq(h.engine, 'hybrid', 'the hybrid renderer was used');
      const s = ssim(path.join(root, 'h3.mp4'), path.join(root, 'n3.mp4'), root);
      assert(s.mean >= 0.99 && s.min >= 0.95, `picture: mean ${s.mean.toFixed(4)}, worst ${s.min.toFixed(4)}`);
      return `picture ${s.mean.toFixed(4)} mean / ${s.min.toFixed(4)} worst`;
    });

    await test('HYBRID', 'T03 (freeze and rewind) cannot be built from layers: the normal renderer is used and says why, with the same result as always', async () => {
      logs.length = 0;
      const h = await render({ source: tagged, template: 'T03', out: 'h4.mp4', opts: { engine: 'hybrid' } });
      eq(h.engine, 'universal', 'the normal renderer was used');
      assert(logs.some((l) => /Fast renderer not used: /.test(l)), `the reason is logged: ${logs.filter((l) => /Fast/.test(l)).join(' | ')}`);
      const n = await render({ source: tagged, template: 'T03', out: 'n4.mp4', opts: { engine: 'universal' } });
      const s = ssim(path.join(root, 'h4.mp4'), path.join(root, 'n4.mp4'), root);
      assert(s.min > 0.999, `identical picture (worst frame ${s.min})`);
      eq(h.totalFrames, n.totalFrames, 'frame count');
      return `${logs.find((l) => /Fast renderer not used/.test(l))}`;
    });

    await test('HYBRID', 'if the fast result does not match the browser (a deliberately flipped video), the check catches it and the normal renderer produces the video', async () => {
      logs.length = 0;
      process.env.STUDIO_TEST_BREAK_HYBRID = '1';
      let h;
      try { h = await render({ source: tagged, out: 'h5.mp4', opts: { engine: 'hybrid' } }); } finally { delete process.env.STUDIO_TEST_BREAK_HYBRID; }
      eq(h.engine, 'universal', 'fell back to the normal renderer');
      assert(logs.some((l) => /did not match the browser/.test(l)), 'the mismatch is logged');
      const s = ssim(path.join(root, 'h5.mp4'), path.join(root, 'n1.mp4'), root);
      assert(s.min > 0.999, `the final video is the normal one (worst frame ${s.min})`);
      return 'caught, fell back, correct video';
    });

    await test('HYBRID', 'preview quality never uses the fast renderer; cancelling a fast render stops it and leaves no files behind', async () => {
      const p = await render({ source: tagged, out: 'p.mp4', opts: { engine: 'hybrid', quality: 'preview' } });
      eq(p.engine, 'universal', 'previews use the normal renderer');
      const before = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('ss-render-')).length;
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 4000);
      let cancelled = false;
      try { await render({ source: tagged, out: 'c.mp4', opts: { engine: 'hybrid', signal: ac.signal } }); } catch (e) { cancelled = /cancel/i.test(e.message) || e.name === 'CancelledError' || e.code === 'CANCELLED'; }
      assert(cancelled, 'the render was cancelled');
      await new Promise((r) => setTimeout(r, 1500));
      eq(fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('ss-render-')).length, before, 'no working folder is left');
      assert(!fs.existsSync(path.join(root, 'c.mp4')), 'no output was stored');
      return 'previews unchanged; cancel is clean';
    });
  } finally {
    await comp.close();
    await closeBrowser();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }
  }
}
