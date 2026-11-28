// Helpers shared by the acceptance scripts: decode frames, compare pixels, measure audio.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { BIN } from '../../src/config.js';

export const ff = (args) => spawnSync(BIN.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });

export function ffprobeJson(file) {
  const r = spawnSync(BIN.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file], { encoding: 'utf8' });
  return JSON.parse(r.stdout);
}

/** Per-frame MD5 of the decoded video, for exact equality checks between two renders. */
export function frameHashes(file) {
  const r = spawnSync(BIN.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', file, '-map', '0:v:0', '-f', 'framemd5', '-'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  return r.stdout.split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(',').pop().trim());
}

/** Decodes selected frames of an MP4 to PNG buffers. */
export function decodeFrames(file, indices) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-dec-'));
  try {
    const sel = indices.map((n) => `eq(n\\,${n})`).join('+');
    const r = ff(['-i', file, '-map', '0:v:0', '-vf', `select='${sel}'`, '-fps_mode', 'passthrough', path.join(dir, '%03d.png')]);
    if (r.status !== 0) throw new Error(`decode failed: ${r.stderr}`);
    const files = fs.readdirSync(dir).sort();
    const sorted = [...indices].map((n, i) => ({ n, i })).sort((a, b) => a.n - b.n);
    const out = new Array(indices.length);
    sorted.forEach((s, k) => { out[s.i] = fs.readFileSync(path.join(dir, files[k])); });
    return out;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

export function diffPng(a, b) {
  const x = PNG.sync.read(a);
  const y = PNG.sync.read(b);
  if (x.width !== y.width || x.height !== y.height) return { mean: Infinity, max: 255, differing: x.width * x.height, sizeMismatch: true };
  let sum = 0; let max = 0; let differing = 0;
  for (let i = 0; i < x.data.length; i += 4) {
    const d = Math.max(Math.abs(x.data[i] - y.data[i]), Math.abs(x.data[i + 1] - y.data[i + 1]), Math.abs(x.data[i + 2] - y.data[i + 2]));
    sum += (Math.abs(x.data[i] - y.data[i]) + Math.abs(x.data[i + 1] - y.data[i + 1]) + Math.abs(x.data[i + 2] - y.data[i + 2])) / 3;
    if (d) { differing++; if (d > max) max = d; }
  }
  return { mean: sum / (x.data.length / 4), max, differing };
}

export function pixelAt(png, x, y) {
  const p = PNG.sync.read(png);
  const i = (y * p.width + x) * 4;
  return [p.data[i], p.data[i + 1], p.data[i + 2]];
}

/** mean / max volume in dB from FFmpeg volumedetect (-91 means digital silence). */
export function volumeStats(file, { start, duration } = {}) {
  const pre = [];
  if (start != null) pre.push('-ss', String(start));
  if (duration != null) pre.push('-t', String(duration));
  const r = spawnSync(BIN.ffmpeg, ['-hide_banner', '-nostdin', ...pre, '-i', file, '-vn', '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
  const mean = /mean_volume:\s*(-?[\d.]+|-inf) dB/.exec(r.stderr);
  const max = /max_volume:\s*(-?[\d.]+|-inf) dB/.exec(r.stderr);
  const n = (m) => (m ? (m[1] === '-inf' ? -200 : Number(m[1])) : null);
  return { mean: n(mean), max: n(max) };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Minimal ZIP reader for the tests: returns [{ name, size, crcOk }] and verifies every CRC32. */
export function readZip(buf) {
  const zlib = require_zlib();
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a ZIP file (no end of central directory)');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central directory entry');
    const crc = buf.readUInt32LE(p + 16); const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28); const extraLen = buf.readUInt16LE(p + 30); const cmtLen = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const method = buf.readUInt16LE(p + 10);
    const lhExtra = buf.readUInt16LE(off + 28); const lhName = buf.readUInt16LE(off + 26);
    const data = buf.subarray(off + 30 + lhName + lhExtra, off + 30 + lhName + lhExtra + size);
    out.push({ name, size, method, crcOk: (zlib.crc32(data) >>> 0) === crc });
    p += 46 + nameLen + extraLen + cmtLen;
  }
  return out;
}
import { createRequire } from 'node:module';
const _req = createRequire(import.meta.url);
function require_zlib() { return _req('node:zlib'); }

/** Command lines of ffmpeg processes that mention `needle` (used to prove a cancelled render left nothing behind). */
export function ffmpegProcsMentioning(needle) {
  if (process.platform === 'win32') {
    const r = spawnSync('powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='ffmpeg.exe'\" | ForEach-Object { $_.CommandLine }"], { encoding: 'utf8' });
    return r.stdout.split(/\r?\n/).filter((l) => l.includes(needle));
  }
  const r = spawnSync('pgrep', ['-af', 'ffmpeg'], { encoding: 'utf8' });
  return r.stdout.split('\n').filter((l) => l.includes(needle));
}
