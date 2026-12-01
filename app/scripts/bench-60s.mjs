// Standard benchmark: a 60-second, 1080x1920, 30 fps creative (1800 frames), rendered with the real engine.
//   node scripts/bench-60s.mjs [--template T01] [--variants cpu:1,cpu:2] [--seconds 60]
// For every variant it prints the time of each stage, the average cost of a frame, CPU and memory use, the disk the
// temporary frames take, the real MP4 that came out (checked with ffprobe) and which stage is the bottleneck.
// Results are also written to scripts/acceptance/results/bench-60s.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCompositionServer } from '../src/composition-server.js';
import { closeBrowser } from '../src/renderer.js';
import { renderWithSeed, parseArgs } from './render-cli.mjs';
import { runProcess, probeMedia } from '../src/ffmpeg.js';
import { BIN } from '../src/config.js';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const a = parseArgs(process.argv.slice(2));
const seconds = Number(a.seconds || 60);
const template = a.template || 'T01';
const variants = String(a.variants || 'cpu:1').split(',');

// the source: the project's portrait sample, looped to the wanted length at 1080x1920, 30 fps, with audio
async function makeSource(dir) {
  const out = path.join(dir, `source-${seconds}s.mp4`);
  if (fs.existsSync(out)) return out;
  const r = await runProcess(BIN.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-stream_loop', '-1', '-i', path.join(APP, 'samples', 'portrait.mp4'), '-t', String(seconds),
    '-vf', 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', '-c:a', 'aac', '-ar', '48000', '-b:a', '160k', out]);
  if (r.code !== 0) throw new Error(`could not make the source: ${r.stderr}`);
  return out;
}

const cpuTimes = () => os.cpus().reduce((s, c) => { const t = c.times; s.idle += t.idle; s.total += t.user + t.nice + t.sys + t.idle + t.irq; return s; }, { idle: 0, total: 0 });

const dir = path.join(os.tmpdir(), 'ss-bench-60s');
fs.mkdirSync(dir, { recursive: true });
const source = await makeSource(dir);
const sm = await probeMedia(source);
console.log(`Source: ${path.basename(source)}  ${sm.width}x${sm.height}  ${sm.duration.toFixed(1)}s  ${sm.fps.toFixed(2)} fps  ${(sm.size / 1e6).toFixed(0)} MB`);
console.log(`Computer: ${os.cpus()[0].model.trim()}, ${os.cpus().length} threads, ${(os.totalmem() / 1073741824).toFixed(1)} GB RAM, ${process.platform}`);

const comp = createCompositionServer({ port: 0 });
await comp.listen();
const rows = [];
try {
  for (const v of variants) {
    const [encoder, pagesText, engine] = v.split(':');
    const pages = Number(pagesText) || 1;
    const out = path.join(dir, `out-${v.replaceAll(':', '-')}.mp4`);
    const c0 = cpuTimes();
    const startFree = os.freemem();
    let minFree = startFree;
    const sampler = setInterval(() => { minFree = Math.min(minFree, os.freemem()); }, 400);
    const t0 = Date.now();
    let r;
    try { r = await renderWithSeed({ template, source, number: '001', hook: 'Watch carefully', challenge: 'Sell me this pen.', out, comp, encoder, pages, engine, log: () => {} }); } finally { clearInterval(sampler); }
    const wall = (Date.now() - t0) / 1000;
    const c1 = cpuTimes();
    const cpuPct = Math.round((1 - (c1.idle - c0.idle) / (c1.total - c0.total)) * 100);
    const T = r.timings;
    const probe = await probeMedia(out);
    const row = { variant: v, pages: r.pages, encoder: r.encoder, frames: r.totalFrames, wallSeconds: +wall.toFixed(1), fps: +(r.totalFrames / wall).toFixed(1), cpuPercent: cpuPct, memoryUsedMB: Math.round((startFree - minFree) / 1048576), spoolMB: T.spoolMB, outputMB: +(fs.statSync(out).size / 1e6).toFixed(1), outDuration: +probe.duration.toFixed(3), timings: T };
    rows.push(row);
    const per = T.msPerFrame; const sec = T.seconds;
    // the stage that takes the most wall-clock time, and inside the draw stage the per-frame step that costs the most
    const stages = [['decoding the source to frames', sec.decode], ['starting the browser and loading assets', sec.browserAndAssets], ['drawing and capturing frames', sec.draw], ['finishing the encode', sec.encodeFinish], ['verifying the MP4', sec.verify]].sort((x, y) => y[1] - x[1]);
    const steps = [['running the template code', per.runTemplate], ['waiting for the browser to paint', per.waitForPaint], ['taking the screenshot', per.screenshot], ['feeding FFmpeg', per.feedEncoder]].sort((x, y) => y[1] - x[1]);
    console.log(`\n=== ${v}: ${r.encoder}, ${r.pages} page(s), engine ${r.engine} ===`);
    console.log(`total ${wall.toFixed(1)} s for ${r.totalFrames} frames = ${row.fps} frames/s  (${(r.totalFrames / 30 / wall).toFixed(2)}x real time)`);
    console.log(`stages (s):  decode ${sec.decode} | browser+assets ${sec.browserAndAssets} | draw ${sec.draw} | finish encode ${sec.encodeFinish} | verify ${sec.verify}`);
    console.log(`per frame (ms, summed over pages):  template ${per.runTemplate} | paint wait ${per.waitForPaint} | apply source frame ${per.applySourceFrame} | screenshot ${per.screenshot} | encoder feed ${per.feedEncoder}   (screenshot ${(T.screenshotBytesPerFrame / 1024).toFixed(0)} KB)`);
    console.log(`resources:  CPU ${cpuPct}% average | memory +${row.memoryUsedMB} MB | temporary frames on disk ${T.spoolMB} MB | output ${row.outputMB} MB, ${row.outDuration}s`);
    console.log(`bottleneck: ${stages[0][0]} (${stages[0][1]} s of ${sec.total} s); inside drawing, ${steps[0][0]} (${steps[0][1]} ms of ${steps.reduce((s, x) => s + x[1], 0).toFixed(1)} ms per frame)`);
  }
} finally { await comp.close(); await closeBrowser(); }
fs.mkdirSync(path.join(APP, 'scripts', 'acceptance', 'results'), { recursive: true });
fs.writeFileSync(path.join(APP, 'scripts', 'acceptance', 'results', 'bench-60s.json'), JSON.stringify({ at: new Date().toISOString(), computer: `${os.cpus()[0].model.trim()}, ${os.cpus().length} threads, ${(os.totalmem() / 1073741824).toFixed(1)} GB`, template, seconds, rows }, null, 2));
