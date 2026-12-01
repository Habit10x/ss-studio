// Rendi (https://www.rendi.dev) client: runs ONE FFmpeg command in the cloud. Used for the FFmpeg step of the hybrid renderer
// (compose the steady stretches, join the browser frames, encode with the audio); the browser drawing stays local.
// Flow: upload every local input -> POST the command with {{in_N}} / {{out_1}} placeholders -> poll -> download the MP4.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { RenderError, CancelledError } from './errors.js';
import { canPublish, publishFile, unpublish } from './rendi-files.js';

const API = String(process.env.RENDI_API_URL || 'https://api.rendi.dev').replace(/\/+$/, '');
export const rendiKey = () => String(process.env.RENDI_API_KEY || '').trim();
// after Rendi refuses for a reason that will not go away by itself (plan, key), stop trying for a while instead of failing every video
let pausedUntil = 0;
export const rendiEnabled = () => !!rendiKey() && Date.now() >= pausedUntil;
const sleep = (ms, signal) => new Promise((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); rej(new CancelledError()); }, { once: true });
});

async function call(method, route, { json, signal, timeoutMs = 60_000 } = {}) {
  const res = await fetch(`${API}${route}`, {
    method,
    headers: { 'X-API-KEY': rendiKey(), ...(json ? { 'content-type': 'application/json' } : {}) },
    body: json ? JSON.stringify(json) : undefined,
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const why = typeof body?.detail === 'string' ? body.detail : JSON.stringify(body?.detail ?? body ?? '').slice(0, 300);
    if (res.status === 401 || res.status === 403) pausedUntil = Date.now() + 10 * 60_000;
    throw new RenderError('RENDI_FAILED', `Rendi ${method} ${route} answered ${res.status}: ${why}`);
  }
  return body;
}

/** Uploads one local file (multipart direct upload) and returns its public storage URL. */
export async function uploadFile(file, { signal } = {}) {
  const { size } = await fsp.stat(file);
  const init = await call('POST', '/v1/files/init-upload', { json: { filename: path.basename(file), size_bytes: size }, signal });
  const partSize = Number(init.part_size);
  const urls = init.upload_urls;
  if (!init.file_id || !partSize || !Array.isArray(urls)) throw new RenderError('RENDI_FAILED', 'Rendi gave an unexpected answer to the upload request');
  const parts = [];
  const fh = await fsp.open(file, 'r');
  try {
    for (let i = 0; i < urls.length; i++) {
      const url = typeof urls[i] === 'string' ? urls[i] : urls[i].url;
      const buf = Buffer.alloc(Math.min(partSize, size - i * partSize));
      await fh.read(buf, 0, buf.length, i * partSize);
      let etag;
      for (let attempt = 1; ; attempt++) {
        try {
          const put = await fetch(url, { method: 'PUT', body: buf, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(300_000)]) : AbortSignal.timeout(300_000) });
          if (!put.ok) throw new Error(`HTTP ${put.status}`);
          etag = put.headers.get('etag');
          break;
        } catch (e) { if (signal?.aborted) throw new CancelledError(); if (attempt >= 3) throw new RenderError('RENDI_FAILED', `Uploading ${path.basename(file)} to Rendi failed: ${e.message}`); await sleep(1000 * attempt, signal); }
      }
      parts.push({ part_number: i + 1, etag });
    }
  } finally { await fh.close(); }
  await call('POST', `/v1/files/${init.file_id}/complete-upload`, { json: parts, signal });
  for (let i = 0; i < 120; i++) {
    const f = await call('GET', `/v1/files/${init.file_id}`, { signal });
    if (f.status === 'STORED') return { fileId: init.file_id, url: f.storage_url };
    if (f.status === 'FAILED') throw new RenderError('RENDI_FAILED', `Rendi could not store ${path.basename(file)}`);
    await sleep(1000, signal);
  }
  throw new RenderError('RENDI_FAILED', `Rendi took too long to store ${path.basename(file)}`);
}

/**
 * Runs `command` (no leading "ffmpeg") with the given local input files and writes the output to outFile.
 * inputs: { in_1: '/local/path', ... }; the command refers to them as {{in_1}} and to the output as {{out_1}}.
 * Returns { runSeconds, totalSeconds, uploadMs, downloadMs, uploadedBytes }.
 */
export async function runOnRendi({ command, inputs, outFile, maxSeconds = Number(process.env.RENDI_MAX_SECONDS) || 60, vcpu = Number(process.env.RENDI_VCPU) || 4, signal, onStatus }) {
  if (!rendiEnabled()) throw new RenderError('RENDI_FAILED', 'Rendi is not available (no RENDI_API_KEY, or paused after a refusal)');
  const t0 = performance.now();
  const names = Object.keys(inputs);
  let uploadedBytes = 0;
  const urls = {};
  const fileIds = [];
  const tokens = [];
  const viaLinks = canPublish(); // the server publishes secret links Rendi downloads from (works on the Free plan); otherwise upload to Rendi (paid plans)
  try {
    const queue = [...names];
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (queue.length) {
        const name = queue.shift();
        uploadedBytes += (await fsp.stat(inputs[name])).size;
        if (viaLinks) { const p = publishFile(inputs[name]); tokens.push(p.token); urls[name] = p.url; continue; }
        const up = await uploadFile(inputs[name], { signal });
        urls[name] = up.url; fileIds.push(up.fileId);
      }
    }));
  const uploadMs = performance.now() - t0;
  onStatus?.('queued');
  const { command_id: id } = await call('POST', '/v1/run-ffmpeg-command', {
    json: { input_files: urls, output_files: { out_1: 'out.mp4' }, ffmpeg_command: command, max_command_run_seconds: maxSeconds, ...(vcpu ? { vcpu_count: vcpu } : {}) },
    signal,
  });
  let job;
  for (;;) {
    await sleep(2000, signal);
    job = await call('GET', `/v1/commands/${id}`, { signal });
    if (job.status === 'SUCCESS') break;
    if (job.status === 'FAILED') throw new RenderError('RENDI_FAILED', `Rendi FFmpeg failed (${job.error_status || 'error'}): ${String(job.error_message || '').slice(-400)}`);
    onStatus?.(String(job.status).toLowerCase());
    if (performance.now() - t0 > (maxSeconds + 600) * 1000) throw new RenderError('RENDI_FAILED', 'Rendi took too long');
  }
  const url = job.output_files?.out_1?.storage_url;
  if (!url) throw new RenderError('RENDI_FAILED', 'Rendi finished but gave no output file');
  const d0 = performance.now();
  const res = await fetch(url, { signal });
  if (!res.ok || !res.body) throw new RenderError('RENDI_FAILED', `Could not download the result from Rendi (HTTP ${res.status})`);
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(outFile));
  // free Rendi's storage (the result and the uploaded inputs): best effort
  if (job.output_files.out_1.file_id) fileIds.push(job.output_files.out_1.file_id);
  await Promise.all(fileIds.map((f) => call('DELETE', `/v1/files/${f}`, { timeoutMs: 15_000 }).catch(() => {})));
  return { runSeconds: job.ffmpeg_command_run_seconds, totalSeconds: job.total_processing_seconds, uploadMs: Math.round(uploadMs), downloadMs: Math.round(performance.now() - d0), uploadedBytes, vcpu: job.vcpu_count };
  } finally { for (const t of tokens) unpublish(t); }
}
