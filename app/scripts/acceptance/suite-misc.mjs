// Misc acceptance suite: remote import safety, local-only binding, no CORS, cancellation with process-tree
// cleanup, restart recovery, concurrency, storage cleanup, starter templates and the documentation (A12).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SAMPLES, APP, Api, startServer, assert, eq, sleep, waitJob } from './harness.mjs';
import { ffmpegProcsMentioning } from './lib.mjs';
import { snapshot, reserveMb, videoCostMb } from '../../agent/governor.mjs';

const INPUTS = { number: '001', hookHtml: 'Hi', challengeHtml: 'Sell me this pen.' };

export async function misc({ api, server, test, state, notDone }) {
  const upShort = async (a = api) => (await a.upload('/api/assets', path.join(SAMPLES, 'short.mp4'), { kind: 'video', name: 'short', dedupe: 'true', license: 'generated' })).data.meta;
  const upPortrait = async () => (await api.upload('/api/assets', path.join(SAMPLES, 'portrait.mp4'), { kind: 'video', name: 'portrait', dedupe: 'true', license: 'generated' })).data.meta;

  await test('P6-SEED', 'the three starter templates are published (T01 curiosity, T02 challenge-first, T03 freeze & rewind) and pass their own checks', async () => {
    const pub = (await api.get('/api/published')).data;
    for (const id of ['T01', 'T02', 'T03']) assert(pub.some((t) => t.id === id && t.latestVersion === 1), `${id} published`);
    const v = (await api.get('/api/templates/T03/versions/1')).data;
    assert(/getSourceSegments/.test(v.js) && v.dependencies.animejs, 'T03 uses the segments hook and records dependency versions');
    return pub.map((t) => `${t.id} v${t.latestVersion}`).join(', ');
  });

  await test('P6-PREVIEW', 'low-resolution preview render: 360x640 H.264 + AAC with the same timing, kept out of outputs/, downloadable', async () => {
    const short = await upShort();
    const body = { templateId: 'T02', sourceAssetId: short.id, inputs: INPUTS, params: { ctaDuration: 2 }, draft: false };
    const prev = (await api.post('/api/jobs', { ...body, quality: 'preview' })).data;
    await api.post(`/api/jobs/${prev.id}/render`);
    const job = await waitJob(api, prev.id);
    eq(job.state, 'completed', `preview job (${job.error?.message})`);
    eq(job.output.kind, 'job', 'stored with the job, not in outputs/');
    assert(!fs.readdirSync(server.outDir).includes(job.output.filename), 'outputs/ is not cluttered by preview clips');
    const dl = await api.get(`/api/jobs/${job.id}/output`, { raw: true });
    assert(dl.ok, 'downloadable');
    const f = path.join(os.tmpdir(), `ss-prev-${process.pid}.mp4`);
    fs.writeFileSync(f, dl.buffer);
    const p = (await import('./lib.mjs')).ffprobeJson(f);
    fs.rmSync(f, { force: true });
    const v = p.streams.find((s) => s.codec_type === 'video'); const a = p.streams.find((s) => s.codec_type === 'audio');
    assert(v.width === 360 && v.height === 640 && v.avg_frame_rate === '30/1' && v.codec_name === 'h264' && a?.codec_name === 'aac', `format ${v.width}x${v.height} ${v.avg_frame_rate} ${v.codec_name}`);
    assert(Math.abs(Number(p.format.duration) - 4) <= 1 / 30 + 1e-3, `same timing as the final render (${p.format.duration}s for 2 s clip + 2 s CTA)`);
    return `360x640, ${(job.output.renderMs / 1000).toFixed(1)}s render, ${(Number(p.format.size) / 1e3).toFixed(0)} KB`;
  });

  await test('P6-SSRF', 'remote URL import refuses private, loopback, link-local, metadata, odd-spelling, credentialed and non-http URLs', async () => {
    const bad = ['http://127.0.0.1/x.mp4', 'http://localhost/x.mp4', 'http://[::1]/x.mp4', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.5/x.mp4', 'http://192.168.1.1/x.mp4', 'http://172.16.0.9/x.mp4',
      'http://2130706433/x.mp4', 'http://0x7f.0.0.1/x.mp4', 'http://0.0.0.0/x.mp4', 'http://[::ffff:127.0.0.1]/x.mp4', 'http://127.0.0.1:3101/runner.html', 'http://127.0.0.1:3100/api/health',
      'file:///C:/Windows/win.ini', 'ftp://example.com/x.mp4', 'http://user:pw@example.com/x.mp4', 'http://example.com:8080/x.mp4', 'gopher://example.com/', 'javascript:alert(1)', 'not a url', ''];
    const codes = new Set();
    for (const url of bad) {
      const r = await api.post('/api/assets/import-url', { url, kind: 'video' });
      assert(!r.ok && r.status >= 400 && r.status < 500, `${url || '(empty)'} must be refused, got ${r.status} ${JSON.stringify(r.error)}`);
      codes.add(r.error?.code);
    }
    return `${bad.length} refused (${[...codes].join(', ')})`;
  });

  await test('P6-SEC', 'the server answers only on loopback, sends no CORS headers, and the composition origin is separate', async () => {
    const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
    let note = 'no LAN interface to probe';
    if (lan) {
      const url = new URL(server.base);
      const refused = await fetch(`http://${lan.address}:${url.port}/api/health`, { signal: AbortSignal.timeout(4000) }).then(() => false, () => true);
      assert(refused, `the admin port must not be reachable on ${lan.address}`);
      note = `not reachable on ${lan.address}`;
    }
    for (const p of ['/api/health', '/api/templates', '/api/library']) {
      const r = await fetch(`${server.base}${p}`, { headers: { origin: 'http://evil.example' } });
      assert(!r.headers.get('access-control-allow-origin'), `${p} must not allow any foreign origin`);
    }
    const pre = await fetch(`${server.base}/api/templates`, { method: 'OPTIONS', headers: { origin: 'http://evil.example', 'access-control-request-method': 'POST' } });
    assert(!pre.headers.get('access-control-allow-origin'), 'no CORS preflight approval');
    assert(new URL(server.compBase).port !== new URL(server.base).port, 'composition runs on its own origin / port');
    const csp = (await fetch(`${server.compBase}/runner.html`)).headers.get('content-security-policy');
    assert(/default-src 'none'/.test(csp) && /connect-src 'self'/.test(csp) && !/unsafe-eval/.test(csp), 'the runner page carries a strict CSP');
    const ui = (await fetch(`${server.base}/`)).headers;
    assert(/frame-src/.test(ui.get('content-security-policy')) && ui.get('x-frame-options') === 'DENY', 'admin UI headers');
    return note;
  });

  await test('P6-CANCEL', 'cancelling a rendering job kills the whole process tree, leaves no output or work files, and the server keeps working', async () => {
    const portrait = await upPortrait();
    const c = (await api.post('/api/jobs', { templateId: 'T01', sourceAssetId: portrait.id, inputs: INPUTS, draft: false })).data;
    await api.post(`/api/jobs/${c.id}/render`);
    let frames = 0;
    for (let i = 0; i < 240 && frames < 20; i++) { frames = (await api.get(`/api/jobs/${c.id}`)).data.progress?.frame || 0; await sleep(300); }
    assert(frames >= 20, 'the job was actually rendering');
    assert(ffmpegProcsMentioning(server.root).length >= 1, 'an ffmpeg process for this server is running before the cancel');
    const t0 = Date.now();
    const r = await api.post(`/api/jobs/${c.id}/cancel`);
    assert(r.ok, r.error?.message);
    const job = await waitJob(api, c.id, { timeoutMs: 30000 });
    eq(job.state, 'cancelled', 'state');
    const took = Date.now() - t0;
    await sleep(1200);
    eq(ffmpegProcsMentioning(server.root).length, 0, 'no ffmpeg process left behind');
    // the job turns "cancelled" immediately; the decoded-frame folder (hundreds of MB) is deleted a moment later
    const work = path.join(server.dataDir, 'jobs', c.id, 'work');
    for (let i = 0; i < 60 && fs.existsSync(work); i++) await sleep(500);
    assert(!fs.existsSync(work), 'work directory removed within 30 s of the cancel');
    assert(!fs.readdirSync(server.outDir).some((n) => n.includes(c.id.slice(0, 8))), 'no output file');
    eq((await api.post(`/api/jobs/${c.id}/cancel`)).error?.code, 'JOB_NOT_CANCELLABLE', 'a cancelled job cannot be cancelled again');
    const short = await upShort();
    const next = (await api.post('/api/jobs', { templateId: 'T02', sourceAssetId: short.id, inputs: INPUTS, params: { ctaDuration: 1 }, draft: false })).data;
    await api.post(`/api/jobs/${next.id}/render`);
    eq((await waitJob(api, next.id)).state, 'completed', 'the next job renders normally');
    return `stopped in ${took} ms at frame ~${frames}`;
  });

  await test('P6-QUEUE', 'a job cancelled while queued never starts', async () => {
    const portrait = await upPortrait();
    const mk = async () => (await api.post('/api/jobs', { templateId: 'T01', sourceAssetId: portrait.id, inputs: INPUTS, draft: false })).data.id;
    const [a, b] = [await mk(), await mk()];
    await api.post(`/api/jobs/${a}/render`); await api.post(`/api/jobs/${b}/render`);
    await sleep(800);
    eq((await api.get(`/api/jobs/${b}`)).data.state, 'queued', 'second job waits (concurrency 1)');
    eq((await api.post(`/api/jobs/${b}/cancel`)).data.state, 'cancelled', 'cancelled in the queue');
    await api.post(`/api/jobs/${a}/cancel`);
    await waitJob(api, a, { timeoutMs: 30000 });
    eq((await api.get('/api/health')).data.queue.concurrency, 1, 'default concurrency');
    return 'queue honours cancel';
  });

  await test('P6-RECOVERY', 'after a hard crash mid-render the job is re-queued, completes, and finished work is untouched', async () => {
    const portrait = await upPortrait();
    const done = state.a10;
    const c = (await api.post('/api/jobs', { templateId: 'T01', sourceAssetId: portrait.id, inputs: { ...INPUTS, number: '777' }, draft: false })).data;
    await api.post(`/api/jobs/${c.id}/render`);
    let frames = 0;
    for (let i = 0; i < 240 && frames < 25; i++) { frames = (await api.get(`/api/jobs/${c.id}`)).data.progress?.frame || 0; await sleep(300); }
    assert(frames >= 25, 'rendering before the crash');
    await server.stop({ hard: true });
    assert(ffmpegProcsMentioning(server.root).length === 0 || (await sleep(1500), ffmpegProcsMentioning(server.root).length === 0), 'the crash took the render processes with it');
    const port = Number(new URL(server.base).port);
    const s2 = await startServer({ dir: server.root, port, compPort: Number(new URL(server.compBase).port) });
    Object.assign(server, { child: s2.child, stop: s2.stop });
    const after = (await api.get(`/api/jobs/${c.id}`)).data;
    assert(['queued', 'rendering'].includes(after.state), `re-queued after restart, state ${after.state}`);
    assert(after.logs.some((l) => /Recovered after a restart/.test(l.msg)), 'the log says it was recovered');
    const fin = await waitJob(api, c.id);
    eq(fin.state, 'completed', `recovered job completes (${fin.error?.message})`);
    if (done) eq((await api.get(`/api/jobs/${done.id}`)).data.state, 'completed', 'a job finished before the crash is unchanged');
    const pub = (await api.get('/api/published')).data;
    assert(pub.length >= 3 && pub.every((t) => t.latestVersion >= 1), 'templates and versions survived the restart');
    return `crashed at frame ~${frames}, recovered and completed`;
  });

  await test('A01', 'Render sample from an unpublished draft: preview quality only, kept out of outputs/, labelled as a draft; broken drafts are refused', async () => {
    const short = await upShort();
    const c = (await api.post('/api/templates', { name: 'sample render' })).data;
    const d = c.draft;
    const before = fs.readdirSync(server.outDir).length;
    const body = { templateId: c.id, template: { html: d.html, css: d.css, js: d.js, config: d.config }, sourceAssetId: short.id, inputs: { number: '1', hookHtml: '', challengeHtml: 'Draft sample' } };
    const j = await api.post('/api/jobs', { ...body, quality: 'final' });
    assert(j.ok, `create: ${j.error?.message}`);
    eq(j.data.request.quality, 'preview', 'a draft sample is always preview quality, even when final is requested');
    eq(j.data.template.version, 0, 'marked as a draft render, not a published version');
    await api.post(`/api/jobs/${j.data.id}/render`);
    const job = await waitJob(api, j.data.id);
    eq(job.state, 'completed', `sample job (${job.error?.message})`);
    assert(job.output.kind === 'job' && /-draft-/.test(job.output.filename), 'stored with the job and named as a draft');
    eq(fs.readdirSync(server.outDir).length, before, 'outputs/ unchanged: a draft never produces a deliverable');
    const dl = await api.get(`/api/jobs/${job.id}/output`, { raw: true });
    const f = path.join(os.tmpdir(), `ss-draft-${process.pid}.mp4`);
    fs.writeFileSync(f, dl.buffer);
    const v = (await import('./lib.mjs')).ffprobeJson(f).streams.find((s) => s.codec_type === 'video');
    fs.rmSync(f, { force: true });
    assert(v.width === 360 && v.height === 640, `low-resolution output ${v.width}x${v.height}`);
    eq((await api.post(`/api/jobs/${job.id}/duplicate`)).error?.code, 'DRAFT_SAMPLE', 'draft samples cannot be duplicated into jobs');
    const bad = await api.post('/api/jobs', { ...body, template: { ...body.template, js: `${d.js}\nsetTimeout(() => {}, 1);` }, quality: 'preview' });
    eq(bad.status, 400, 'a draft with a banned API cannot even be rendered as a sample');
    eq((await api.post('/api/jobs', { templateId: c.id, sourceAssetId: short.id, inputs: body.inputs })).error?.code, 'NOT_PUBLISHED', 'without the draft files the unpublished template still cannot render');
    return `${(job.output.renderMs / 1000).toFixed(1)}s, ${job.output.filename}`;
  });

  await test('P6-STORAGE','storage report and cleanup only touch temporary files; outputs, assets and templates are never deleted', async () => {
    const before = fs.readdirSync(server.outDir).length;
    const assetsBefore = fs.readdirSync(path.join(server.dataDir, 'assets')).length;
    const s = (await api.get('/api/storage')).data;
    assert(s.assets > 0 && s.outputs > 0 && /never deleted/.test(s.policy), 'report with policy');
    const c = await api.post('/api/storage/cleanup');
    assert(c.ok && typeof c.data.cleaned === 'number', 'cleanup ran');
    eq(fs.readdirSync(server.outDir).length, before, 'outputs untouched');
    eq(fs.readdirSync(path.join(server.dataDir, 'assets')).length, assetsBefore, 'assets untouched');
    assert(fs.readdirSync(path.join(server.dataDir, 'templates')).length >= 3, 'templates untouched');
    assert(!fs.existsSync(path.join(server.dataDir, 'tmp')) || fs.readdirSync(path.join(server.dataDir, 'tmp')).length === 0, 'temporary files removed');
    return `${(s.assets / 1e6).toFixed(0)} MB assets, ${(s.outputs / 1e6).toFixed(0)} MB outputs`;
  });

  await test('P6-CONCURRENCY', 'RENDER_CONCURRENCY=2 renders two jobs at the same time; REMOTE_IMPORT=off disables URL import', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-accept2-'));
    const s2 = await startServer({ dir, port: 3120, compPort: 3121, env: { RENDER_CONCURRENCY: '2', REMOTE_IMPORT: 'off' } });
    try {
      const a2 = new Api(s2.base);
      eq((await a2.get('/api/health')).data.queue.concurrency, 2, 'configured concurrency');
      eq((await a2.post('/api/assets/import-url', { url: 'https://example.com/x.mp4', kind: 'video' })).error?.code, 'REMOTE_IMPORT_DISABLED', 'remote import disabled');
      const short = await upShort(a2);
      const ids = [];
      for (let i = 0; i < 2; i++) { const j = (await a2.post('/api/jobs', { templateId: 'T02', sourceAssetId: short.id, inputs: { ...INPUTS, number: `c${i}` }, params: { ctaDuration: 2 }, draft: false })).data; await a2.post(`/api/jobs/${j.id}/render`); ids.push(j.id); }
      let peak = 0;
      for (let i = 0; i < 600; i++) {
        const states = await Promise.all(ids.map(async (id) => (await a2.get(`/api/jobs/${id}`)).data.state));
        peak = Math.max(peak, states.filter((s) => s === 'rendering').length);
        if (states.every((s) => s === 'completed')) break;
        if (states.some((s) => s === 'failed')) throw new Error('a concurrent job failed');
        await sleep(250);
      }
      eq(peak, 2, 'both jobs were rendering at once');
      const outs = fs.readdirSync(s2.outDir);
      eq(outs.length, 2, 'two outputs'); eq(new Set(outs).size, 2, 'unique names');
      return `peak ${peak} simultaneous renders`;
    } finally { await s2.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ } }
  });

  await test('P6-AUTO-CONCURRENCY', 'RENDER_CONCURRENCY=auto sizes the pool to the machine and renders that many jobs in parallel instead of one after another', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-accept3-'));
    const s3 = await startServer({ dir, port: 3122, compPort: 3123, env: { RENDER_CONCURRENCY: 'auto' } });
    try {
      const a3 = new Api(s3.base);
      const conc = (await a3.get('/api/health')).data.queue.concurrency;
      const expected = Math.max(1, Math.min(8, Math.floor(Math.floor(os.cpus().length * 0.75))));
      eq(conc, expected, 'auto concurrency follows the CPU count (fast level = 75% of threads, one page each)');
      const snap = snapshot(); // free memory before the jobs start
      const short = await upShort(a3);
      const n = Math.min(conc + 1, 4), ids = [];
      for (let i = 0; i < n; i++) { const j = (await a3.post('/api/jobs', { templateId: 'T02', sourceAssetId: short.id, inputs: { ...INPUTS, number: `a${i}` }, params: { ctaDuration: 2 }, draft: false })).data; await a3.post(`/api/jobs/${j.id}/render`); ids.push(j.id); }
      let peak = 0;
      for (let i = 0; i < 1200; i++) {
        const states = await Promise.all(ids.map(async (id) => (await a3.get(`/api/jobs/${id}`)).data.state));
        peak = Math.max(peak, states.filter((s) => s === 'rendering').length);
        if (states.every((s) => s === 'completed')) break;
        if (states.some((s) => s === 'failed')) throw new Error('a parallel job failed');
        await sleep(250);
      }
      assert(peak >= 1 && peak <= conc, `never more than ${conc} at once (peak ${peak})`);
      // the memory gate may legitimately keep jobs serial when the computer has little free memory (that is its job)
      const roomForTwo = snap.freeMb - reserveMb(snap) >= 2 * videoCostMb(1) + 300;
      if (conc > 1 && roomForTwo) assert(peak > 1, `ran in parallel (peak ${peak})`);
      eq(fs.readdirSync(s3.outDir).length, n, 'every job produced an output');
      return `auto = ${conc} at once on ${os.cpus().length} threads; ${n} jobs, peak ${peak} simultaneous`;
    } finally { await s3.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ } }
  });

  // ------------------------------------------------------------------ A12
  await test('A12', 'documentation: install and run commands, sample input, limitations, and an honest list of what is not done', async () => {
    const readme = fs.readFileSync(path.join(APP, 'README.md'), 'utf8');
    for (const must of ['npm ci', 'npx playwright install chromium', 'npm start', 'start.cmd', 'FFMPEG_PATH', 'inputs/', 'batch_example.csv', 'getSourceSegments', 'Limitations', 'TEST_REPORT.md']) assert(readme.includes(must), `README mentions "${must}"`);
    assert(/not (a|the) security boundary|not a full security boundary/i.test(readme), 'README is honest about the sandbox');
    assert(/Not done|not implemented|Known gaps/i.test(readme), 'README lists what is not done');
    assert(fs.existsSync(path.join(APP, 'start.cmd')), 'Windows start script exists');
    assert(fs.existsSync(path.join(APP, 'samples', 'batch_example.csv')), 'sample batch input exists');
    return 'README + start.cmd + sample CSV';
  });
  notDone('A11', 'human visual approval of exported MP4s before scaling', 'Requires a person to watch the MP4s (see outputs/ and the contact sheets); automated checks cannot judge taste');
  notDone('P6-XPLAT', 'cross-platform tests (macOS / Linux)', 'Only Windows 11 was available. Code avoids shell strings and uses platform branches (taskkill vs process groups) but was not run elsewhere');
}
