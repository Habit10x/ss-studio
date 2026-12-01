// What does ONE screenshot cost in this browser, for different page contents and settings? Finds the floor.
//   node scripts/capture-floor.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { fileURLToPath } from 'node:url';
import { runProcess } from '../src/ffmpeg.js';
import { BIN } from '../src/config.js';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(os.tmpdir(), 'ss-floor');
fs.mkdirSync(dir, { recursive: true });
const frame = path.join(dir, 'f.png');
await runProcess(BIN.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-ss', '3', '-i', path.join(APP, 'samples', 'portrait.mp4'), '-frames:v', '1', '-vf', 'scale=1080:1920', frame]);
const dataUrl = `data:image/png;base64,${fs.readFileSync(frame).toString('base64')}`;
const base = ['--force-color-profile=srgb', '--font-render-hinting=none', '--hide-scrollbars'];
const CONFIGS = {
  'engine settings (software, no GPU)': [...base, '--disable-gpu'],
  'GPU allowed (default flags)': [...base],
  'GPU via ANGLE/D3D11 + GPU raster': [...base, '--use-angle=d3d11', '--enable-gpu-rasterization', '--ignore-gpu-blocklist', '--enable-zero-copy'],
};
const PAGES = {
  'blank white page': '<body style="margin:0;background:#fff"></body>',
  'just the video frame (img)': `<body style="margin:0"><img src="${dataUrl}" style="display:block;width:1080px;height:1920px"></body>`,
  'frame + big text + rounded shrunk video': `<body style="margin:0;background:#111;color:#fff;font:700 64px Arial"><div style="position:absolute;top:120px;left:60px;width:960px">How would you respond to this argument today?</div><img src="${dataUrl}" style="position:absolute;top:500px;left:140px;width:800px;height:1422px;border-radius:40px;object-fit:cover"></body>`,
  'frame + backdrop blur 40px over it': `<body style="margin:0"><img src="${dataUrl}" style="display:block;width:1080px;height:1920px"><div style="position:absolute;inset:300px 60px;backdrop-filter:blur(40px);background:rgba(0,0,0,.3)"></div></body>`,
};
const N = 40;
for (const [cname, args] of Object.entries(CONFIGS)) {
  let browser;
  try { browser = await chromium.launch({ args }); } catch (e) { console.log(`\n## ${cname}: could not start (${String(e.message).split('\n')[0]})`); continue; }
  console.log(`\n## ${cname}`);
  const gpu = await (await browser.newContext()).newPage().then(async (p) => { await p.goto('chrome://gpu'); return p.evaluate(() => document.body.innerText.match(/Graphics Feature Status[\s\S]{0,400}/)?.[0]?.replace(/\n+/g, ' | ').slice(0, 200)); }).catch(() => '(gpu page unavailable)');
  console.log(`   ${gpu}`);
  for (const [pname, html] of Object.entries(PAGES)) {
    const ctx = await browser.newContext({ viewport: { width: 1080, height: 1920 }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    await page.setContent(html, { waitUntil: 'load' });
    const cdp = await ctx.newCDPSession(page);
    const clip = { x: 0, y: 0, width: 1080, height: 1920, scale: 1 };
    const time = async (opts) => { await cdp.send('Page.captureScreenshot', { ...opts, clip }); const t0 = performance.now(); let bytes = 0; for (let i = 0; i < N; i++) { const r = await cdp.send('Page.captureScreenshot', { ...opts, clip }); bytes += r.data.length * 0.75; } return `${((performance.now() - t0) / N).toFixed(1)} ms (${Math.round(bytes / N / 1024)} KB)`; };
    const png = await time({ format: 'png', optimizeForSpeed: true });
    const jpg = await time({ format: 'jpeg', quality: 95 });
    console.log(`   ${pname.padEnd(42)} png ${png.padEnd(18)} jpeg95 ${jpg}`);
    await ctx.close();
  }
  await browser.close();
}
