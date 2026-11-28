// Phase 0 spikes. Answers the open questions in the plan before any engine code is written:
//  (a) are paused WAAPI animations + currentTime deterministic and scrub-order independent?
//  (b) is Anime.js v4 timeline.seek(ms) deterministic with its main loop stopped?
//  (c) how many ms does one 1080x1920 PNG screenshot cost, and (d) how big is a PNG frame?
//  (e) piping screenshots into ffmpeg (image2pipe) vs writing a PNG spool to disk.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromium } from 'playwright';
import { BIN, DIRS } from '../src/config.js';

const log = (...a) => console.log(...a);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-spike-'));
const frames = path.join(tmp, 'frames');
fs.mkdirSync(frames);

// ---- spool 90 source frames and time it
let t0 = performance.now();
let r = spawnSync(BIN.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', path.join(DIRS.samples, 'portrait.mp4'), '-an', '-vf', 'fps=30', '-frames:v', '90', '-start_number', '0', path.join(frames, '%06d.png')]);
const spoolMs = performance.now() - t0;
const names = fs.readdirSync(frames).sort();
const sizes = names.map((n) => fs.statSync(path.join(frames, n)).size);
log(`source spool: ${names.length} PNG frames in ${spoolMs.toFixed(0)} ms (${(spoolMs / names.length).toFixed(1)} ms/frame), avg ${(sizes.reduce((a, b) => a + b, 0) / sizes.length / 1024).toFixed(0)} KB`);

const server = http.createServer((req, res) => {
  const f = path.join(frames, path.basename(req.url));
  if (fs.existsSync(f)) { res.setHeader('content-type', 'image/png'); fs.createReadStream(f).pipe(res); } else { res.statusCode = 404; res.end(); }
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ args: ['--force-color-profile=srgb', '--font-render-hinting=none', '--hide-scrollbars', '--disable-gpu'] });
const ctx = await browser.newContext({ viewport: { width: 1080, height: 1920 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
const same = (a, b) => Buffer.compare(a, b) === 0;
// Engine rule found in this spike: after changing state, wait two animation frames before capturing,
// otherwise ~30-45% of fresh-context renders differ by a few thousand pixels (compositor race).
const settle = (p) => p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const cdpOf = new WeakMap();
async function capture(p) {
  await settle(p);
  let c = cdpOf.get(p);
  if (!c) { c = await p.context().newCDPSession(p); cdpOf.set(p, c); }
  const r = await c.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, clip: { x: 0, y: 0, width: 1080, height: 1920, scale: 1 } });
  return Buffer.from(r.data, 'base64');
}
const shot = () => capture(page);
const results = [];
const rec = (name, ok, detail) => { results.push(ok); log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail || ''}`); };

// ---- (a) WAAPI determinism
const waapi = `<body style="margin:0;background:#101010"><div id=v style="position:absolute;inset:0;background:linear-gradient(#58717c,#20303d)"></div>
<h1 id=h style="position:absolute;top:300px;left:60px;color:#fff;font:800 72px Arial">Hello</h1><script>
window.m=document.getElementById('v').animate([{transform:'translateY(0) scale(1)',borderRadius:'0px'},{transform:'translateY(140px) scale(.8)',borderRadius:'40px'}],{duration:600,fill:'both',easing:'cubic-bezier(.22,1,.36,1)'});m.pause();
window.h=document.getElementById('h').animate([{opacity:0},{opacity:1}],{duration:450,fill:'both'});h.pause();</script>`;
await page.setContent(waapi);
const seekW = async (ms) => page.evaluate((x) => { m.currentTime = x; h.currentTime = x; }, ms);
await seekW(300); const a1 = await shot();
await seekW(0); const a0 = await shot();
await seekW(600); await shot();
await seekW(300); const a2 = await shot();
rec('WAAPI scrub 300ms -> 0 -> 600 -> 300ms gives identical PNG bytes', same(a1, a2));
rec('WAAPI states at 0 and 300 ms differ (animation really seeks)', !same(a0, a1));
const ctx2 = await browser.newContext({ viewport: { width: 1080, height: 1920 }, deviceScaleFactor: 1 });
const p2 = await ctx2.newPage(); await p2.setContent(waapi);
await p2.evaluate(() => { m.currentTime = 300; h.currentTime = 300; });
rec('WAAPI same frame in a fresh browser context is byte-identical (with 2x rAF settle)', same(a1, await capture(p2)));
await ctx2.close();

// ---- (b) Anime.js
const umd = fs.readFileSync(path.join(DIRS.root, 'node_modules', 'animejs', 'dist', 'bundles', 'anime.umd.min.js'), 'utf8');
await page.setContent('<body style="margin:0;background:#101010"><div id=b style="position:absolute;left:0;top:400px;width:200px;height:200px;background:#ffda45"></div><div id=c style="position:absolute;left:100px;top:900px;width:300px;height:100px;background:#fff;opacity:0"></div></body>');
await page.addScriptTag({ content: umd });
const info = await page.evaluate(() => {
  const A = window.anime;
  A.engine.useDefaultMainLoop = false; // we drive time ourselves
  A.engine.pause();
  const tl = A.createTimeline({ autoplay: false, defaults: { ease: 'outQuad' } });
  tl.add('#b', { x: 600, rotate: 45, duration: 1000 }, 0).add('#c', { opacity: 1, y: -80, duration: 500, ease: A.spring ? 'outElastic(1,.5)' : 'outQuad' }, 400);
  window.tl = tl;
  return { keys: Object.keys(A).slice(0, 40), hasSeek: typeof tl.seek === 'function', loop: A.engine.useDefaultMainLoop };
});
log('anime exports:', info.keys.join(', '));
const seekA = async (ms) => { await page.evaluate((x) => { tl.seek(x); }, ms); return shot(); };
const b1 = await seekA(700); const b0 = await seekA(0); await seekA(1500); const b2 = await seekA(700);
rec('Anime.js timeline.seek(ms) with main loop stopped: scrub order independent', same(b1, b2));
rec('Anime.js seek changes the picture', !same(b0, b1));
await new Promise((ok) => setTimeout(ok, 300));
rec('Anime.js stays put while time passes (no rAF-driven drift)', same(b2, await shot()));

// ---- (c)/(d) per-frame cost with a real source frame loaded over HTTP, text and WAAPI on top
// NOTE: do not page.goto('about:blank') here. Chromium then blocks the page from reaching 127.0.0.1
// (local-network restrictions apply to that opaque page). The real runner is served from 127.0.0.1 itself.
await page.setContent(`<body style="margin:0;background:#101010"><div id=v style="position:absolute;inset:0;overflow:hidden"><img id=f style="width:100%;height:100%;object-fit:cover"></div>
<h1 style="position:absolute;top:120px;left:60px;color:#fff;font:800 72px Arial;text-shadow:0 4px 20px #000">How would you respond?</h1><script>
window.m=document.getElementById('v').animate([{transform:'translateY(0) scale(1)',borderRadius:'0px'},{transform:'translateY(140px) scale(.8)',borderRadius:'40px'}],{duration:600,fill:'both'});m.pause();</script>`);
page.on('requestfailed', (r) => log('request failed:', r.url(), r.failure()?.errorText));
page.on('response', (r) => { if (r.status() !== 200) log('non-200:', r.url(), r.status()); });
const N = names.length;
const pngBuffers = [];
const stepTimes = [];
t0 = performance.now();
for (let i = 0; i < N; i++) {
  const s = performance.now();
  try {
    await page.evaluate(async ([src, ms]) => { const f = document.getElementById('f'); f.src = src; await f.decode(); m.currentTime = ms; }, [`${base}/${names[i]}`, i * 33.3]);
  } catch (e) {
    log(`frame ${i} (${names[i]}) failed: ${e.message.split('\n')[0]}`);
    throw e;
  }
  pngBuffers.push(await shot());
  stepTimes.push(performance.now() - s);
}
const totalMs = performance.now() - t0;
stepTimes.sort((a, b) => a - b);
const avgPng = pngBuffers.reduce((a, b) => a + b.length, 0) / N;
log(`render loop: ${N} frames in ${totalMs.toFixed(0)} ms -> avg ${(totalMs / N).toFixed(0)} ms/frame (median ${stepTimes[N >> 1].toFixed(0)}, p95 ${stepTimes[Math.floor(N * 0.95)].toFixed(0)}); output PNG avg ${(avgPng / 1024).toFixed(0)} KB`);
log(`=> a 15 s clip + 3 s CTA (540 frames) would take about ${(totalMs / N * 540 / 1000).toFixed(0)} s to render`);
rec('every screenshot is 1080x1920', pngBuffers.every((b) => b.readUInt32BE(16) === 1080 && b.readUInt32BE(20) === 1920));

// ---- (e) pipe vs disk
const enc = ['-hide_banner', '-loglevel', 'error', '-y', '-c:v', 'png', '-f', 'image2pipe', '-framerate', '30', '-i', 'pipe:0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', '-r', '30'];
async function pipeEncode(out) {
  const p = spawn(BIN.ffmpeg, [...enc, out], { stdio: ['pipe', 'ignore', 'pipe'] });
  const done = new Promise((ok) => p.on('close', ok));
  for (const b of pngBuffers) { if (!p.stdin.write(b)) await new Promise((ok) => p.stdin.once('drain', ok)); }
  p.stdin.end();
  return done;
}
t0 = performance.now();
const codePipe = await pipeEncode(path.join(tmp, 'pipe.mp4'));
const pipeMs = performance.now() - t0;
t0 = performance.now();
const spoolDir = path.join(tmp, 'out'); fs.mkdirSync(spoolDir);
pngBuffers.forEach((b, i) => fs.writeFileSync(path.join(spoolDir, `${String(i).padStart(6, '0')}.png`), b));
const rr = spawnSync(BIN.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-framerate', '30', '-i', path.join(spoolDir, '%06d.png'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', '-r', '30', path.join(tmp, 'disk.mp4')]);
const diskMs = performance.now() - t0;
log(`encode ${N} frames: pipe ${pipeMs.toFixed(0)} ms vs disk spool ${diskMs.toFixed(0)} ms (disk adds ${(avgPng * N / 1024 / 1024).toFixed(0)} MB of temp files)`);
rec('image2pipe encode succeeds', codePipe === 0 && fs.existsSync(path.join(tmp, 'pipe.mp4')) && rr.status === 0);

await browser.close(); server.close();
fs.rmSync(tmp, { recursive: true, force: true });
log(`\n${results.filter(Boolean).length}/${results.length} spike checks passed`);
process.exit(results.every(Boolean) ? 0 : 1);
