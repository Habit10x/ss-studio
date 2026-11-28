// Generates the test media used by the smoke test, acceptance tests and samples.
// Everything is synthetic (FFmpeg testsrc2 + sine), so there are no licensing concerns.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DIRS, BIN } from '../src/config.js';

const out = DIRS.samples;
fs.mkdirSync(out, { recursive: true });

function ff(args, label) {
  const r = spawnSync(BIN.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' });
  if (r.status !== 0) {
    console.error(`FAIL  ${label}\n${r.stderr}`);
    process.exit(1);
  }
  console.log(`ok    ${label}`);
}
const V = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '20'];
const A = ['-c:a', 'aac', '-b:a', '128k', '-ar', '48000'];
const tone = (f) => `sine=frequency=${f}:sample_rate=48000`;
const f = (name) => path.join(out, name);

// portrait 1080x1920, 12 s, with audio (the default sample clip)
ff(['-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=30:duration=12', '-f', 'lavfi', '-i', tone(440), '-t', '12', ...V, ...A, '-shortest', f('portrait.mp4')], 'portrait.mp4 (1080x1920, 12s, audio)');
// landscape 1920x1080, 8 s, with audio
ff(['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=8', '-f', 'lavfi', '-i', tone(330), '-t', '8', ...V, ...A, '-shortest', f('landscape.mp4')], 'landscape.mp4 (1920x1080, 8s, audio)');
// variable frame rate: drop frames irregularly, keep real timestamps
ff(['-f', 'lavfi', '-i', 'testsrc2=size=720x1280:rate=60:duration=8', '-f', 'lavfi', '-i', tone(550), '-vf', "select='lt(mod(n,5),3)'", '-fps_mode:v', 'vfr', '-t', '8', ...V, ...A, '-shortest', f('vfr.mp4')], 'vfr.mp4 (variable frame rate)');
// rotated: stored landscape, display matrix says rotate 90 -> displays portrait
ff(['-display_rotation', '90', '-i', f('landscape.mp4'), '-c', 'copy', f('rotated.mp4')], 'rotated.mp4 (rotation metadata)');
// silent portrait, 6 s
ff(['-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=30:duration=6', '-t', '6', ...V, '-an', f('silent.mp4')], 'silent.mp4 (no audio stream)');
// short clip, 2 s
ff(['-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=30:duration=2', '-f', 'lavfi', '-i', tone(660), '-t', '2', ...V, ...A, '-shortest', f('short.mp4')], 'short.mp4 (2s)');
// long clip, 60 s, lower resolution to keep generation quick
ff(['-f', 'lavfi', '-i', 'testsrc2=size=540x960:rate=30:duration=60', '-f', 'lavfi', '-i', tone(220), '-t', '60', ...V, ...A, '-shortest', f('long.mp4')], 'long.mp4 (60s)');
// audio: music (20 s two-tone) and a short SFX
ff(['-f', 'lavfi', '-i', `${tone(262)}`, '-f', 'lavfi', '-i', `${tone(392)}`, '-filter_complex', '[0:a][1:a]amix=inputs=2:normalize=0,volume=0.5', '-t', '20', f('music.mp3')], 'music.mp3 (20s)');
ff(['-f', 'lavfi', '-i', tone(880), '-t', '0.6', '-af', 'afade=t=out:st=0.4:d=0.2', f('sfx.wav')], 'sfx.wav (0.6s)');

// inputs/ is the folder that batch CSV relative paths resolve against
const inputs = DIRS.inputs;
fs.mkdirSync(inputs, { recursive: true });
fs.copyFileSync(f('portrait.mp4'), path.join(inputs, 'video1.mp4'));
fs.copyFileSync(f('landscape.mp4'), path.join(inputs, 'video2.mp4'));
fs.copyFileSync(f('short.mp4'), path.join(inputs, 'short.mp4'));
console.log('ok    copied video1.mp4 / video2.mp4 / short.mp4 into inputs/');
