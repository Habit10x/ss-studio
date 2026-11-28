// Regression tests for the FFmpeg audio graph. Needs the generated samples (npm run clips).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildAudioPlan } from '../src/ffmpeg.js';
import { identitySegments, normalizeSegments } from '../shared/segments.js';
import { DIRS, BIN } from '../src/config.js';

const S = (f) => path.join(DIRS.samples, f);
const have = fs.existsSync(S('short.mp4')) && fs.existsSync(S('music.mp3'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-audio-'));

function render(plan, total) {
  const out = path.join(tmp, `o-${Math.random().toString(16).slice(2)}.mp4`);
  const r = spawnSync(BIN.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=black:s=64x64:r=30:d=${total}`, ...plan.inputArgs, '-filter_complex', plan.filter, '-map', '0:v', '-map', '[aout]', '-c:v', 'libx264', '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-t', String(total), out], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const p = JSON.parse(spawnSync(BIN.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_streams', out], { encoding: 'utf8' }).stdout);
  return { out, audio: p.streams.find((s) => s.codec_type === 'audio') };
}
function level(file, start, dur) {
  const r = spawnSync(BIN.ffmpeg, ['-hide_banner', '-nostdin', '-ss', String(start), '-t', String(dur), '-i', file, '-vn', '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
  const m = /max_volume:\s*(-?[\d.]+)/.exec(r.stderr);
  return m ? Number(m[1]) : null;
}

test('audio: the track is exactly as long as the video for every kind of graph', { skip: !have }, () => {
  const total = 9;
  const segs = normalizeSegments([
    { outStart: 0, outEnd: 1.5, srcStart: 0, srcEnd: 1.5, audio: 'play' },
    { outStart: 1.5, outEnd: 3.5, srcStart: 1.5, srcEnd: 1.5, audio: 'mute' },
    { outStart: 3.5, outEnd: 4.5, srcStart: 1.5, srcEnd: 0.5, audio: 'mute' },
    { outStart: 4.5, outEnd: 6, srcStart: 0.5, srcEnd: 2, audio: 'play' },
  ], { sourceDuration: 2 }).segments;
  const music = { path: S('music.mp3'), start: 0, offset: 0, duration: total, volume: 0.3, loop: true, fadeIn: 0, fadeOut: 0.5, fileDuration: 20 };
  const cases = {
    'no audio at all (silent track)': { source: { hasAudio: false }, events: [] },
    'identity source only': { source: { path: S('short.mp4'), hasAudio: true, segments: identitySegments(2), volume: 1 }, events: [] },
    'segmented source only (two branches)': { source: { path: S('short.mp4'), hasAudio: true, segments: segs, volume: 1 }, events: [] },
    'segmented source + music + sfx (four branches)': { source: { path: S('short.mp4'), hasAudio: true, segments: segs, volume: 1 }, events: [music, { path: S('sfx.wav'), start: 3.5, offset: 0, duration: 0.6, volume: 0.3, loop: false, fadeIn: 0, fadeOut: 0, fileDuration: 0.6 }] },
    'music only': { source: { hasAudio: false }, events: [music] },
  };
  for (const [name, c] of Object.entries(cases)) {
    const { audio } = render(buildAudioPlan({ ...c, total }), total);
    assert.ok(Math.abs(Number(audio.duration) - total) < 0.05, `${name}: audio is ${audio.duration}s, expected ${total}s`);
  }
});

test('audio: original audio follows the freeze / rewind segment map and is silent where muted', { skip: !have }, () => {
  const total = 9;
  const segs = normalizeSegments([
    { outStart: 0, outEnd: 1.5, srcStart: 0, srcEnd: 1.5, audio: 'play' },
    { outStart: 1.5, outEnd: 3.5, srcStart: 1.5, srcEnd: 1.5, audio: 'mute' },
    { outStart: 3.5, outEnd: 4.5, srcStart: 1.5, srcEnd: 0.5, audio: 'mute' },
    { outStart: 4.5, outEnd: 6, srcStart: 0.5, srcEnd: 2, audio: 'play' },
  ], { sourceDuration: 2 }).segments;
  const { out } = render(buildAudioPlan({ source: { path: S('short.mp4'), hasAudio: true, segments: segs, volume: 1 }, events: [], total }), total);
  assert.ok(level(out, 0.2, 1.0) > -40, 'plays in the first segment');
  assert.ok(level(out, 1.7, 1.5) <= -60, 'muted during the freeze');
  assert.ok(level(out, 3.6, 0.8) <= -60, 'muted during the rewind');
  assert.ok(level(out, 4.7, 1.0) > -40, 'plays again in the replay');
  assert.ok(level(out, 6.3, 2.5) <= -60 && level(out, 6.3, 2.5) !== null, 'silent (but present) after the clip ends');
});

test('audio: zero-volume original and unusable events produce silence, not errors', { skip: !have }, () => {
  const { out, audio } = render(buildAudioPlan({ source: { path: S('short.mp4'), hasAudio: true, segments: identitySegments(2), volume: 0 }, events: [], total: 4 }), 4);
  assert.ok(Math.abs(Number(audio.duration) - 4) < 0.05);
  assert.ok(level(out, 0, 4) <= -60);
});
