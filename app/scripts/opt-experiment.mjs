// A/B experiment: the same creative rendered with each speed option on its own, compared with the baseline.
//   node scripts/opt-experiment.mjs [--seconds 20] [--template T01] [--pages 1] [--variants base,prefetch,jpeg95,jpeg100]
// For each variant: wall time, frames/s, per-frame cost of each step, and quality against the baseline MP4
// (identical bytes? SSIM and PSNR from FFmpeg). "Without reducing final visual quality" is judged by these numbers.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createCompositionServer } from '../src/composition-server.js';
import { closeBrowser } from '../src/renderer.js';
import { renderWithSeed, parseArgs } from './render-cli.mjs';
import { runProcess } from '../src/ffmpeg.js';
import { BIN } from '../src/config.js';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const a = parseArgs(process.argv.slice(2));
const seconds = Number(a.seconds || 20);
const template = a.template || 'T01';
const pages = Number(a.pages || 1);
const VARIANTS = {
  base: { prefetch: false, capture: 'png' },
  prefetch: { prefetch: true, capture: 'png' },
  jpeg90: { prefetch: true, capture: 'jpeg', jpegQuality: 90 },
  jpeg95: { prefetch: true, capture: 'jpeg', jpegQuality: 95 },
  jpeg100: { prefetch: true, capture: 'jpeg', jpegQuality: 100 },
  hybrid: { prefetch: true, capture: 'png', engine: 'hybrid' },
};
const names = String(a.variants || 'base,prefetch,jpeg95,jpeg100').split(',');

const dir = path.join(os.tmpdir(), 'ss-opt-experiment');
fs.mkdirSync(dir, { recursive: true });
const source = path.join(dir, `source-${seconds}s.mp4`);
if (!fs.existsSync(source)) {
  const r = await runProcess(BIN.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-stream_loop', '-1', '-i', path.join(APP, 'samples', 'portrait.mp4'), '-t', String(seconds), '-vf', 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', '-c:a', 'aac', '-ar', '48000', '-b:a', '160k', source]);
  if (r.code !== 0) throw new Error(r.stderr);
}
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 12);
async function compare(x, y) {
  const r = await runProcess(BIN.ffmpeg, ['-hide_banner', '-nostdin', '-i', x, '-i', y, '-lavfi', '[0:v][1:v]ssim;[0:v][1:v]psnr', '-f', 'null', '-']);
  return { ssim: Number(/SSIM[^\n]*All:([0-9.]+)/.exec(r.stderr)?.[1]) || null, psnr: Number(/PSNR[^\n]*average:([0-9.inf]+)/.exec(r.stderr)?.[1]) || null };
}

console.log(`${os.cpus()[0].model.trim()}, ${os.cpus().length} threads; ${template}, ${seconds}s source, ${pages} page(s)`);
const comp = createCompositionServer({ port: 0 });
await comp.listen();
const rows = [];
try {
  for (const n of names) {
    const out = path.join(dir, `out-${n}.mp4`);
    const t0 = Date.now();
    const r = await renderWithSeed({ template, source, number: '001', hook: 'Watch carefully', challenge: 'Sell me this pen.', out, comp, encoder: 'cpu', pages, log: () => {}, ...VARIANTS[n] });
    const wall = (Date.now() - t0) / 1000;
    const base = rows.find((x) => x.name === 'base');
    const q = base ? (sha(out) === base.sha ? { identical: true } : { identical: false, ...(await compare(out, base.file)) }) : {};
    const row = { engine: r.engine, name: n, wall: +wall.toFixed(1), fps: +(r.totalFrames / wall).toFixed(1), frames: r.totalFrames, sha: sha(out), file: out, per: r.timings.msPerFrame, secs: r.timings.seconds, ...q };
    rows.push(row);
    const per = row.per;
    console.log(`${n.padEnd(9)} ${String(row.wall).padStart(6)} s  ${String(row.fps).padStart(5)} fps | engine ${row.engine} | per frame ms: source ${per.applySourceFrame} | paint ${per.waitForPaint} | screenshot ${per.screenshot} | ${row.identical === true ? 'IDENTICAL to base' : row.ssim ? `SSIM ${row.ssim} PSNR ${row.psnr} dB` : ''}  (${(fs.statSync(out).size / 1e6).toFixed(1)} MB)`);
  }
} finally { await comp.close(); await closeBrowser(); }
