// Command line renderer: the engine without any UI.
//   node scripts/render-cli.mjs --template T01 --source samples/portrait.mp4 --number 001 \
//        --hook "Watch carefully" --challenge "Sell me this pen." [--param shrinkPercent=15 ...] \
//        [--music samples/music.mp3] [--sfx samples/sfx.wav] [--out outputs/t01.mp4] [--quality final|preview]
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createCompositionServer } from '../src/composition-server.js';
import { renderVideo, closeBrowser, analyzeFastRender } from '../src/renderer.js';
import { prepareRender } from '../src/validation.js';
import { probeMedia, assertUsableVideo, assertUsableAudio, countNormalizedFrames } from '../src/ffmpeg.js';
import { loadSeedTemplate, loadSeedAssets } from '../src/seed.js';
import { DIRS } from '../src/config.js';

export function parseArgs(argv) {
  const a = { param: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith('--')) continue;
    const key = k.slice(2);
    const v = argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    if (key === 'param') a.param.push(v); else a[key] = v;
  }
  return a;
}

/** Everything a render or an analysis needs from the seed templates and the options: files, assets, source facts, validated inputs. */
async function setupSeed(o) {
  const template = o.templateFiles || (await loadSeedTemplate(o.template));
  const assets = await loadSeedAssets();
  const meta = assertUsableVideo(await probeMedia(o.source));
  const normFrames = await countNormalizedFrames(o.source, meta);
  const values = { ...(o.params || {}) };
  for (const [flag, id, kind] of [['music', 'cli-music', 'music'], ['sfx', 'cli-sfx', 'sfx']]) {
    if (!o[flag]) continue;
    const am = assertUsableAudio(await probeMedia(o[flag]));
    assets[id] = { id, kind, name: path.basename(o[flag]), path: path.resolve(o[flag]), mime: 'audio/mpeg', meta: { duration: am.audioDuration } };
    values[flag === 'music' ? 'musicId' : 'sfxId'] = id;
  }
  if (o.musicVolume !== undefined) values.musicVolume = o.musicVolume;
  if (o.originalVolume !== undefined) values.originalVolume = o.originalVolume;
  const prep = await prepareRender({
    template, inputs: { number: o.number ?? '001', hookHtml: o.hook ?? '', challengeHtml: o.challenge ?? 'How would you respond?' },
    layers: [{ name: 'ui', values }], sourceMeta: meta,
    knownFonts: Object.values(assets).filter((x) => x.kind === 'font').map((x) => x.family),
  });
  if (!prep.ok) {
    const e = new Error(prep.errors.map((x) => `${x.field}: ${x.message}`).join('\n'));
    e.prep = prep;
    throw e;
  }
  return { template, assets, meta, normFrames, prep };
}

/** Would the fast renderer build this template? (planning only: no frames, no encode.) Returns analyzeFastRender's answer. */
export async function analyzeWithSeed(o) {
  const { template, assets, meta, normFrames, prep } = await setupSeed(o);
  const comp = o.comp || createCompositionServer({ port: 0 });
  if (!o.comp) await comp.listen();
  try {
    return await analyzeFastRender({ template, config: prep.config, inputs: prep.inputs, params: prep.params, source: { path: path.resolve(o.source), meta, normFrames }, assets, comp, log: o.log });
  } finally {
    if (!o.comp) await comp.close();
  }
}

/** Programmatic entry used by tests too. Returns the render result. */
export async function renderWithSeed(o) {
  const { template, assets, meta, normFrames, prep } = await setupSeed(o);
  const comp = o.comp || createCompositionServer({ port: 0 });
  if (!o.comp) await comp.listen();
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ss-render-'));
  try {
    const result = await renderVideo({
      template, config: prep.config, inputs: prep.inputs, params: prep.params, source: { path: path.resolve(o.source), meta, normFrames },
      assets, comp, quality: o.quality || 'final', outFile: path.resolve(o.out), workDir, signal: o.signal,
      onProgress: o.onProgress, log: o.log || ((lvl, msg) => console.log(`[${lvl}] ${msg}`)),
      pages: o.pages, encoder: o.encoder, batchFrames: o.batchFrames, encoderThreads: o.encoderThreads, prefetch: o.prefetch, capture: o.capture, jpegQuality: o.jpegQuality, engine: o.engine, dedupe: o.dedupe,
    });
    return { ...result, prep, assets };
  } finally {
    if (!o.comp) await comp.close();
    await fs.rm(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = parseArgs(process.argv.slice(2));
  if (!a.template || !a.source) {
    console.error('usage: node scripts/render-cli.mjs --template T01 --source clip.mp4 [--number 001] [--hook "..."] [--challenge "..."] [--param k=v] [--music f] [--sfx f] [--out out.mp4] [--quality final|preview]');
    process.exit(2);
  }
  const params = Object.fromEntries(a.param.map((p) => { const i = p.indexOf('='); return [p.slice(0, i), p.slice(i + 1)]; }));
  const out = a.out || path.join(DIRS.outputs, `${a.template}-${a.number || '001'}.mp4`);
  let last = 0;
  try {
    const r = await renderWithSeed({
      template: a.template, source: a.source, number: a.number, hook: a.hook, challenge: a.challenge, params, music: a.music, sfx: a.sfx, out, quality: a.quality,
      onProgress: (p) => { if (p.phase === 'render' && Date.now() - last > 1000) { last = Date.now(); process.stdout.write(`\r  frame ${p.frame}/${p.total}   `); } },
    });
    process.stdout.write('\n');
    console.log(`done: ${out}`);
    console.log(`  ${r.info.width}x${r.info.height} ${r.info.codec} ${r.info.fps}  audio ${r.info.audio}  ${r.info.duration?.toFixed(3)}s (expected ${r.info.expected.toFixed(3)}s)  ${(r.info.bytes / 1e6).toFixed(1)} MB  in ${(r.ms / 1000).toFixed(1)}s (${(r.ms / r.totalFrames).toFixed(0)} ms/frame)`);
    for (const w of r.prep.warnings) console.log(`  warning: ${w.message}`);
    for (const w of r.layoutWarnings) console.log(`  layout: ${w.message}`);
  } catch (e) {
    console.error(`\nFAILED: ${e.message}`);
    process.exitCode = 1;
  } finally {
    await closeBrowser();
  }
}
