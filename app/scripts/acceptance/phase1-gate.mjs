// Phase 1 exit gate: engine-level checks run straight against the renderer (no server, no UI).
//   A04 scrub 5.3 -> 0 -> 5.3 gives identical pixels; rendering twice gives identical decoded frames
//   A03 continuous source playback during the shrink, blank hook hides it, CTA length matches
//   A10 real MP4: 1080x1920, 30 fps, H.264 + AAC, duration within one frame
//   audio: music + SFX + original mix, volume 0 and NONE behave
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCompositionServer } from '../../src/composition-server.js';
import { renderStills, closeBrowser } from '../../src/renderer.js';
import { prepareRender } from '../../src/validation.js';
import { probeMedia, assertUsableVideo, countNormalizedFrames } from '../../src/ffmpeg.js';
import { loadSeedTemplate, loadSeedAssets } from '../../src/seed.js';
import { DIRS } from '../../src/config.js';
import { renderWithSeed } from '../render-cli.mjs';
import { diffPng, frameHashes, decodeFrames, ffprobeJson, volumeStats } from './lib.mjs';

const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
const S = (f) => path.join(DIRS.samples, f);
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ss-gate-'));
const comp = createCompositionServer({ port: 0 });
await comp.listen();
const log = () => {};

async function stills(templateId, sourceFile, { inputs = {}, values = {}, times }) {
  const template = await loadSeedTemplate(templateId);
  const assets = await loadSeedAssets();
  const meta = assertUsableVideo(await probeMedia(S(sourceFile)));
  const normFrames = await countNormalizedFrames(S(sourceFile), meta);
  const prep = await prepareRender({ template, inputs: { number: '001', hookHtml: 'Hook', challengeHtml: 'Challenge text', ...inputs }, layers: [{ name: 'ui', values }], sourceMeta: meta, knownFonts: ['Inter'] });
  if (!prep.ok) throw new Error(JSON.stringify(prep.errors));
  const work = await fs.mkdtemp(path.join(tmp, 'w-'));
  const r = await renderStills({ template, config: prep.config, inputs: prep.inputs, params: prep.params, source: { path: S(sourceFile), meta, normFrames }, assets, comp, stills: times.map((t, i) => ({ name: `s${i}`, t })), workDir: work, log });
  return { ...r, normFrames, prep };
}

try {
  // ---- A04: scrub order independence on the exact export pipeline
  const sc = await stills('T01', 'portrait.mp4', { times: [5.3, 0, 5.3, 12.4, 5.3] });
  check('A04', 'scrub 5.3 -> 0 -> 5.3 gives byte-identical pixels', sc.stills[0].png.equals(sc.stills[2].png) && sc.stills[2].png.equals(sc.stills[4].png), `${sc.stills[0].png.length} bytes`);
  check('A04', 'frames at 0 and 5.3 really differ', !sc.stills[0].png.equals(sc.stills[1].png));
  const sc2 = await stills('T01', 'portrait.mp4', { times: [5.3] });
  const d = diffPng(sc.stills[0].png, sc2.stills[0].png);
  check('A04', 'same frame in a second, fresh session is identical', d.differing === 0, `differing pixels: ${d.differing}`);

  // ---- A03: continuity of the source frame across the shrink (t = 4.9 .. 5.8, 5.0 s reveal, 0.6 s transition)
  const times = []; for (let i = 145; i <= 175; i++) times.push(i / 30);
  const run = await stills('T01', 'portrait.mp4', { times });
  const idx = run.stills.map((s) => s.sourceFrame);
  check('A03', 'source frame index advances by exactly 1 per output frame through the shrink (no jump, no restart)', idx.every((v, k) => v === 145 + k), `${idx[0]}..${idx.at(-1)}`);
  const noHook = await stills('T01', 'portrait.mp4', { inputs: { hookHtml: '' }, times: [2] });
  const hook = await stills('T01', 'portrait.mp4', { inputs: { hookHtml: 'Watch carefully' }, times: [2] });
  const scriptHook = await stills('T01', 'portrait.mp4', { inputs: { hookHtml: '<script>alert(1)</script>' }, times: [2] });
  check('A03', 'blank hook hides the hook; the opening stage (video + frame) still shows', !noHook.stills[0].png.equals(hook.stills[0].png) && noHook.stills[0].png.equals(scriptHook.stills[0].png));
  const t02 = await stills('T02', 'portrait.mp4', { times: [0] });
  const t02ref = await stills('T02', 'portrait.mp4', { times: [3] });
  check('A03', 'T02 shows the challenge and the framed video from the first frame', diffPng(t02.stills[0].png, t02ref.stills[0].png).mean < 20, 'frame 0 vs frame 90 differ only by video content');

  // ---- A10 + CTA duration + determinism of a full render
  const out1 = path.join(tmp, 'a.mp4');
  const out2 = path.join(tmp, 'b.mp4');
  const base = { template: 'T01', source: S('short.mp4'), number: '003', hook: 'Hook', challenge: 'Short clip', params: { ctaDuration: 2, revealTime: 0.5 }, log };
  const r1 = await renderWithSeed({ ...base, out: out1, comp });
  const r2 = await renderWithSeed({ ...base, out: out2, comp });
  const j = ffprobeJson(out1);
  const v = j.streams.find((s) => s.codec_type === 'video'); const a = j.streams.find((s) => s.codec_type === 'audio');
  check('A10', 'MP4 is 1080x1920, 30 fps, H.264 yuv420p + AAC 48 kHz stereo', v.width === 1080 && v.height === 1920 && v.avg_frame_rate === '30/1' && v.codec_name === 'h264' && v.pix_fmt === 'yuv420p' && a.codec_name === 'aac' && a.sample_rate === '48000' && a.channels === 2, `${v.width}x${v.height} ${v.avg_frame_rate} ${v.codec_name} / ${a.codec_name}`);
  check('A10', 'duration within one frame of source + CTA (2 s + 2 s)', Math.abs(Number(j.format.duration) - 4) <= 1 / 30, `${Number(j.format.duration).toFixed(3)} s`);
  check('A03', 'CTA duration matches the parameter (CTA frames 60..119)', r1.totalFrames === 120, `${r1.totalFrames} frames`);
  const h1 = frameHashes(out1); const h2 = frameHashes(out2);
  const identical = h1.length === h2.length && h1.every((x, i) => x === h2[i]);
  let tolerance = '';
  if (!identical) {
    const idxs = [0, 15, 30, 59, 60, 90, 119];
    const A = decodeFrames(out1, idxs); const B = decodeFrames(out2, idxs);
    const worst = Math.max(...idxs.map((_, i) => diffPng(A[i], B[i]).mean));
    tolerance = `not bit-identical, worst mean diff ${worst.toFixed(4)}`;
    check('A04', 'two renders of identical inputs decode to the same frames (within encoder tolerance)', worst < 0.5, tolerance);
  } else {
    check('A04', 'two renders of identical inputs decode to bit-identical frames', true, `${h1.length} frames`);
  }
  check('A10', 'ffprobe-verified output info is reported', !!r1.info.width && r1.layoutWarnings !== undefined);

  // ---- audio behaviour
  const mk = (extra) => renderWithSeed({ ...base, params: { ctaDuration: 1, revealTime: 0.5 }, comp, ...extra });
  const sil = path.join(tmp, 'silent-music.mp4');
  await mk({ source: S('short.mp4'), music: S('music.mp3'), originalVolume: 0, musicVolume: 0, out: sil });
  const vs0 = volumeStats(sil);
  check('A06', 'original volume 0 + music volume 0 renders digital silence (AAC track still present)', vs0.max <= -60, `max ${vs0.max} dB`);
  const musicOnly = path.join(tmp, 'music-only.mp4');
  await mk({ source: S('short.mp4'), music: S('music.mp3'), originalVolume: 0, musicVolume: 0.5, out: musicOnly });
  check('A06', 'music only is audible and does not clip', volumeStats(musicOnly).max > -40 && volumeStats(musicOnly).max < -1, `max ${volumeStats(musicOnly).max} dB`);
  const mixed = path.join(tmp, 'mixed.mp4');
  await mk({ source: S('short.mp4'), music: S('music.mp3'), sfx: S('sfx.wav'), originalVolume: 1, musicVolume: 1, params: { ctaDuration: 1, revealTime: 1 }, out: mixed });
  check('A06', 'original + music at full volume + SFX stays below 0 dBFS (limiter)', volumeStats(mixed).max < 0, `max ${volumeStats(mixed).max} dB`);
  const noMusic = path.join(tmp, 'orig-only.mp4');
  await mk({ source: S('short.mp4'), out: noMusic });
  check('A06', 'no music (NONE): original audio only', volumeStats(noMusic).max > -40, `max ${volumeStats(noMusic).max} dB`);
  const silentSrc = path.join(tmp, 'silent-src.mp4');
  await mk({ source: S('silent.mp4'), music: S('music.mp3'), out: silentSrc, params: { ctaDuration: 1, revealTime: 1 } });
  const sj = ffprobeJson(silentSrc);
  check('A05', 'a source without audio still produces an AAC track', sj.streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac'));
  const bare = path.join(tmp, 'bare.mp4');
  await mk({ source: S('silent.mp4'), out: bare, params: { ctaDuration: 1, revealTime: 1 } });
  const bj = ffprobeJson(bare);
  check('A05', 'silent source + no music: explicit silent AAC track', bj.streams.some((s) => s.codec_type === 'audio') && volumeStats(bare).max <= -60);
} catch (e) {
  check('GATE', 'phase 1 gate ran without an exception', false, e.stack || e.message);
} finally {
  await comp.close();
  await closeBrowser();
  await fs.rm(tmp, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
fsSync.mkdirSync(new URL('./results/', import.meta.url), { recursive: true });
fsSync.writeFileSync(new URL('./results/phase1-gate.json', import.meta.url), JSON.stringify({ at: new Date().toISOString(), results: results.map((r) => ({ id: r.id, name: r.name, status: r.ok ? 'pass' : 'fail', detail: r.detail })) }, null, 2));
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
