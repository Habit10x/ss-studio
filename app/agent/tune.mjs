// Speed test: renders a short video made on the spot with a few settings and keeps the fastest that is safe.
// Used by the agent (`--tune`, and on first start of the installed helper) and stored in its config.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProcess, detectGpuEncoder } from '../src/ffmpeg.js';
import { BIN } from '../src/config.js';
import { runMatrix, ssim } from '../scripts/perf-bench.mjs';
import { MAX_PAGES, snapshot } from './governor.mjs';

/** A GPU encoder must be clearly faster than the CPU one AND look the same, or it is not used. */
export const GPU_MIN_SPEEDUP = 1.1;
export const GPU_MIN_SSIM = 0.99;

/** Chooses the result from measured rows (separate from the measuring so it can be tested). */
export function pick(rows, { gpuRow = null, gpuSsim = null } = {}) {
  const cpu = rows.filter((r) => !r.gpu);
  const fastest = Math.max(...cpu.map((r) => r.fps));
  // fewest pages within 5 % of the fastest: the same speed for less memory
  const best = cpu.filter((r) => r.fps >= fastest * 0.95).sort((a, b) => a.pages - b.pages)[0];
  const useGpu = !!gpuRow && gpuRow.fps >= best.fps * GPU_MIN_SPEEDUP && (gpuSsim ?? 0) >= GPU_MIN_SSIM;
  return { pages: best.pages, encoder: useGpu ? 'gpu' : 'cpu', fps: useGpu ? gpuRow.fps : best.fps, cpuFps: best.fps, gpuFps: gpuRow?.fps ?? null, ssim: gpuSsim, at: new Date().toISOString() };
}

export async function tune({ log = () => {}, template = 'T02' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-tune-'));
  try {
    const clip = path.join(dir, 'clip.mp4');
    const made = await runProcess(BIN.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
      '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', clip]);
    if (made.code !== 0) throw new Error(`could not make the test clip: ${made.stderr}`);
    const snap = snapshot();
    const maxPages = Math.min(MAX_PAGES, Math.max(2, Math.floor(snap.threads / 2))); // more pages than half the threads never helped in measurements
    const matrix = Array.from({ length: maxPages }, (_, i) => `cpu:${i + 1}`);
    const rows = (await runMatrix({ template, source: clip, matrix, outDir: dir, log: (m) => log(`  ${m}`) })).map((r) => ({ ...r, gpu: false }));
    const cpuBest = pick(rows);
    let gpuRow = null;
    let gpuSsim = null;
    if (await detectGpuEncoder()) {
      const g = (await runMatrix({ template, source: clip, matrix: [`auto:${cpuBest.pages}`], outDir: dir, log: (m) => log(`  ${m}`) }))[0];
      gpuRow = { ...g, gpu: true };
      const ref = rows.find((r) => r.pages === cpuBest.pages);
      gpuSsim = await ssim(g.file, ref.file);
    }
    return pick(rows, { gpuRow, gpuSsim });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
