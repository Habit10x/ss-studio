import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'metrics-'));
process.env.STUDIO_DATA_DIR = dir;
const m = await import('../src/metrics.js');

const job = (owner = '') => ({ owner, template: { id: 'T03', version: 1 }, request: { quality: 'final' } });
const result = {
  totalFrames: 470, duration: 15.67, engine: 'universal', pages: 2, encoder: 'CPU (x264)', info: { bytes: 7.4 * 1048576 }, warnings: [],
  timings: { seconds: { decode: 5.9, browserAndAssets: 0, draw: 1363, encodeFinish: 1.4, verify: 0.6, total: 1371 }, msPerFrame: { screenshot: 850, waitForPaint: 133 }, screenshotBytesPerFrame: 1436672, spoolMB: 120 },
};

test('sampler reports CPU, memory and a frames-over-time curve', async () => {
  let frame = 0;
  const s = m.startSampler({ everyMs: 20, progress: () => ({ phase: 'render', frame: (frame += 10) }) });
  const end = Date.now() + 250;
  while (Date.now() < end) { /* burn a little CPU */ }
  await new Promise((r) => setTimeout(r, 100));
  const r = s.stop();
  assert.ok(r.samples >= 3, `samples ${r.samples}`);
  assert.ok(r.memPeakMb > 0);
  assert.ok(r.cpuAvgPct === null || (r.cpuAvgPct >= 0 && r.cpuAvgPct <= 100));
  assert.ok(r.cpuPeakPct === null || r.cpuPeakPct >= r.cpuAvgPct);
  assert.ok(r.timeline.length >= 2 && r.timeline.length <= 61);
  assert.ok(r.timeline.at(-1).frame >= r.timeline[0].frame);
});

test('report has the machine, settings, stage seconds, rate and fallbacks', () => {
  const r = m.buildReport({ id: 'j1', job: job('ana'), status: 'completed', result, resources: { cpuAvgPct: 91.2, cpuPeakPct: 100, memPeakMb: 1400, samples: 5, timeline: [] },
    queuedMs: 3000, wallMs: 1371000, perf: { pages: 2 }, backlog: 2, runningAtStart: 1, sourceMeta: { duration: 15.67, width: 1080, height: 1920, fps: 30, videoCodec: 'h264', size: 5 * 1048576 },
    hybridReason: 'a filter on the video', rendi: { fellBack: true } });
  assert.equal(r.template, 'T03');
  assert.equal(r.settings.workers, 2);
  assert.equal(r.settings.engine, 'universal');
  assert.equal(r.seconds.queued, 3);
  assert.equal(r.seconds.draw, 1363);
  assert.equal(r.rate.framesPerSecond, +(470 / 1371).toFixed(2));
  assert.equal(r.rate.msPerFrame.screenshot, 850);
  assert.equal(r.source.width, 1080);
  assert.ok(r.machine.threads >= 1 && r.machine.ramMb > 0 && r.machine.cpuModel);
  assert.equal(r.result.fallbacks.length, 2);
  assert.match(m.summaryLine(r), /470 frames in 1371s = 0\.34 frames\/s .*normal renderer, 2 worker page\(s\)/);
  const failed = m.buildReport({ id: 'j2', job: job(), status: 'failed', error: Object.assign(new Error('boom'), { code: 'X' }), wallMs: 5000 });
  assert.equal(failed.error.code, 'X');
  assert.equal(failed.frames, null);
});

test('reports are stored newest first, filtered by person, exported as CSV, and the file rotates', async () => {
  const mk = (id, owner) => m.buildReport({ id, job: job(owner), status: 'completed', result, wallMs: 1000 });
  await m.recordReport(mk('a', 'ana'));
  await m.recordReport(mk('b', 'ben'));
  await m.recordReport(mk('c', ''));
  const all = await m.readReports({});
  assert.deepEqual(all.map((r) => r.jobId), ['c', 'b', 'a']);
  assert.deepEqual((await m.readReports({ person: 'ana' })).map((r) => r.jobId), ['c', 'a']); // their own, and unowned
  assert.equal((await m.readReports({ limit: 1 })).length, 1);
  const csv = m.toCsv(all).split('\n');
  assert.equal(csv.length, 4);
  assert.match(csv[0], /^at,jobId,status,template,where,frames/);
  assert.match(csv[1], /,c,completed,T03,server,470,/);
  assert.match(m.toCsv([{ ...all[0], error: { message: 'has, comma and "quote"' } }]), /"has, comma and ""quote"""/);
  const file = path.join(dir, 'metrics', 'renders.jsonl');
  fs.appendFileSync(file, `${'x'.repeat(5 * 1024 * 1024)}\n`);
  await m.recordReport(mk('d', 'ana'));
  assert.ok(fs.existsSync(path.join(dir, 'metrics', 'renders.1.jsonl')), 'rotated');
  assert.deepEqual((await m.readReports({ limit: 1 })).map((r) => r.jobId), ['d']);
});

test('speed score measures an encode (slow: a few seconds)', async () => {
  const s = await m.measureSpeedScore();
  assert.ok(s.multi > 0 && s.single > 0, JSON.stringify(s));
  assert.ok(s.multi >= s.single * 0.5);
});
