// Speed and memory of one video on THIS computer for different settings (drawing pages x encoder).
//   node scripts/perf-bench.mjs [--template T01] [--source samples/short.mp4] [--matrix cpu:1,cpu:2,cpu:3,auto:1,auto:2]
// Prints frames per second, peak memory used by the whole machine while rendering, the output's SHA-256 (CPU renders
// must be identical whatever the page count) and, for GPU renders, the SSIM quality score against the first CPU render.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createCompositionServer } from '../src/composition-server.js';
import { closeBrowser } from '../src/renderer.js';
import { renderWithSeed, parseArgs } from './render-cli.mjs';
import { runProcess, detectGpuEncoder } from '../src/ffmpeg.js';
import { BIN } from '../src/config.js';

const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 16);

export async function ssim(a, b) {
  const r = await runProcess(BIN.ffmpeg, ['-hide_banner', '-nostdin', '-i', a, '-i', b, '-lavfi', '[0:v][1:v]ssim', '-f', 'null', '-']);
  return Number(/All:([0-9.]+)/.exec(r.stderr)?.[1]) || null;
}

/** Renders once per entry of `matrix` ("cpu:2" = x264 with 2 pages, "auto:1" = GPU if available with 1 page). */
export async function runMatrix({ template = 'T01', source = 'samples/short.mp4', matrix, outDir = os.tmpdir(), log = console.log, challenge = 'Sell me this pen.' }) {
  const comp = createCompositionServer({ port: 0 });
  await comp.listen();
  const rows = [];
  try {
    for (const entry of matrix) {
      const [encoder, pagesText] = entry.split(':');
      const pages = Number(pagesText) || 1;
      const out = path.join(outDir, `bench-${entry.replace(':', '-')}.mp4`);
      let minFree = os.freemem();
      const sampler = setInterval(() => { minFree = Math.min(minFree, os.freemem()); }, 300);
      const startFree = os.freemem();
      const t0 = Date.now();
      let r;
      try {
        r = await renderWithSeed({ template, source, number: '001', hook: 'Watch carefully', challenge, out, comp, encoder, pages, log: () => {} });
      } finally { clearInterval(sampler); }
      const sec = (Date.now() - t0) / 1000;
      rows.push({ entry, encoder: r.encoder, pages: r.pages, frames: r.totalFrames, seconds: +sec.toFixed(1), fps: +(r.totalFrames / sec).toFixed(1), peakUsedMb: Math.round((startFree - minFree) / 1048576), sha: sha(out), file: out, bytes: fs.statSync(out).size });
      log(`${entry.padEnd(8)} ${String(r.encoder).padEnd(20)} pages ${r.pages}  ${sec.toFixed(1)}s  ${(r.totalFrames / sec).toFixed(1)} fps  peak +${rows.at(-1).peakUsedMb} MB  ${(rows.at(-1).bytes / 1e6).toFixed(1)} MB  sha ${rows.at(-1).sha}`);
    }
  } finally { await comp.close(); }
  return rows;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = parseArgs(process.argv.slice(2));
  const gpu = await detectGpuEncoder();
  console.log(`This computer: ${os.cpus()[0].model.trim()}, ${os.cpus().length} threads, ${(os.totalmem() / 1073741824).toFixed(1)} GB RAM, GPU encoder: ${gpu ? gpu.label : 'none found'}`);
  try {
    const rows = await runMatrix({ template: a.template || 'T01', source: a.source || 'samples/short.mp4', matrix: (a.matrix || 'cpu:1,cpu:2,cpu:3,auto:1,auto:2').split(',') });
    const base = rows.find((r) => r.entry.startsWith('cpu'));
    for (const r of rows.filter((x) => x.entry.startsWith('cpu'))) console.log(`  ${r.entry}: identical to ${base.entry}: ${r.sha === base.sha ? 'YES' : 'NO'}`);
    if (base) for (const r of rows.filter((x) => !x.entry.startsWith('cpu') && /GPU|NVENC|Quick|AMF|Video/i.test(String(x.encoder)))) console.log(`  ${r.entry}: SSIM vs CPU render ${await ssim(r.file, base.file)}`);
  } finally { await closeBrowser(); }
}
