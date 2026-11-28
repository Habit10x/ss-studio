// Phase 0 smoke test: prints tool versions, takes a 1080x1920 Chromium screenshot,
// encodes 30 PNG frames to MP4 with FFmpeg, and verifies the result with ffprobe.
// Exits non-zero if anything fails, so it can gate later phases.
import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { BIN, DIRS } from '../src/config.js';

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
};
const run = (bin, args) => spawnSync(bin, args, { encoding: 'utf8' });

console.log('--- versions ---');
console.log('node      ', process.version, `(${process.platform} ${os.arch()})`);
const ffv = run(BIN.ffmpeg, ['-version']);
check('ffmpeg available', ffv.status === 0, ffv.stdout?.split('\n')[0]);
const fpv = run(BIN.ffprobe, ['-version']);
check('ffprobe available', fpv.status === 0, fpv.stdout?.split('\n')[0]);
const enc = run(BIN.ffmpeg, ['-hide_banner', '-encoders']).stdout || '';
check('libx264 encoder', /libx264 /.test(enc));
check('aac encoder', /\baac\b/.test(enc));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-smoke-'));
const framesDir = path.join(tmp, 'frames');
fs.mkdirSync(framesDir);

let browser;
try {
  browser = await chromium.launch({ args: ['--force-color-profile=srgb', '--font-render-hinting=none', '--hide-scrollbars'] });
  console.log('chromium  ', browser.version());
  check('chromium launches', true, browser.version());
  const ctx = await browser.newContext({ viewport: { width: 1080, height: 1920 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  await page.setContent('<body style="margin:0;background:#101010"><div id="b" style="width:200px;height:200px;background:#ffda45"></div></body>');
  const shot = await page.screenshot({ type: 'png' });
  const w = shot.readUInt32BE(16), h = shot.readUInt32BE(20);
  check('screenshot is 1080x1920', w === 1080 && h === 1920, `${w}x${h}, ${shot.length} bytes`);

  // 30 frames with a moving box
  for (let i = 0; i < 30; i++) {
    await page.evaluate((x) => { document.getElementById('b').style.transform = `translateX(${x}px)`; }, i * 20);
    fs.writeFileSync(path.join(framesDir, `${String(i).padStart(6, '0')}.png`), await page.screenshot({ type: 'png' }));
  }
  check('30 frames written', fs.readdirSync(framesDir).length === 30);
  await ctx.close();
} catch (e) {
  check('chromium screenshot', false, e.message);
} finally {
  await browser?.close();
}

const mp4 = path.join(tmp, 'smoke.mp4');
const e = run(BIN.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-framerate', '30', '-i', path.join(framesDir, '%06d.png'),
  '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '1',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', '-r', '30', '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-movflags', '+faststart', mp4]);
check('ffmpeg encodes PNG sequence', e.status === 0 && fs.existsSync(mp4), e.stderr?.trim().split('\n').pop());

if (fs.existsSync(mp4)) {
  const p = run(BIN.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', mp4]);
  const j = JSON.parse(p.stdout);
  const v = j.streams.find((s) => s.codec_type === 'video'), a = j.streams.find((s) => s.codec_type === 'audio');
  check('video is 1080x1920 H.264 30fps', v?.width === 1080 && v?.height === 1920 && v?.codec_name === 'h264' && v?.avg_frame_rate === '30/1', `${v?.width}x${v?.height} ${v?.codec_name} ${v?.avg_frame_rate}`);
  check('audio is AAC 48 kHz stereo', a?.codec_name === 'aac' && a?.sample_rate === '48000' && a?.channels === 2, `${a?.codec_name} ${a?.sample_rate} ${a?.channels}ch`);
  const d = Number(j.format.duration);
  check('duration within one frame of 1.000 s', Math.abs(d - 1) <= 1 / 30, `${d.toFixed(3)} s`);
}

fs.rmSync(tmp, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
