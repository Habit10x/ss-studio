// Core acceptance suite over the real HTTP API: A01 (template lifecycle), A02 (job isolation),
// A09 (validation + safety) and A10 (real MP4 output, logs, download).
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { SAMPLES, APP, assert, eq, waitJob } from './harness.mjs';
import { ffprobeJson } from './lib.mjs';

const isPng = (b) => b.length > 1000 && b.subarray(0, 4).toString('hex') === '89504e47';
const pixel = (buf, x, y) => { const p = PNG.sync.read(buf); const i = (y * p.width + x) * 4; return [p.data[i], p.data[i + 1], p.data[i + 2]]; };
const INPUTS = { number: '027', hookHtml: 'What would <span style="color:#ffda45">you</span> say?', challengeHtml: 'How would you respond?' };

export async function core({ api, server, test, state }) {
  // shared fixtures: a short and a normal sample video asset
  const up = async (file, name) => { const r = await api.upload('/api/assets', path.join(SAMPLES, file), { kind: 'video', name, dedupe: 'true', license: 'generated test pattern' }); assert(r.ok, `upload ${file}: ${r.status} ${r.error?.message}`); return r.data.meta; };
  state.shortAsset = await up('short.mp4', 'short sample');
  state.portraitAsset = await up('portrait.mp4', 'portrait sample');

  // ------------------------------------------------------------------ A01
  await test('A01', 'blank draft -> edit all four files -> upload sample -> preview at 0 / reveal / end -> publish v1; Video Studio lists only published', async () => {
    const c = await api.post('/api/templates', { name: 'A01 template' });
    eq(c.status, 201, 'create status');
    const id = c.data.id;
    assert(c.data.hasDraft && c.data.latestVersion === 0, 'a new template starts as an unpublished draft');
    const sample = await api.upload('/api/assets', path.join(SAMPLES, 'portrait.mp4'), { kind: 'video', name: 'A01 sample upload', dedupe: 'true', license: 'generated' });
    assert(sample.ok && sample.data.meta.preview.width === 1080 && sample.data.meta.preview.proxy, 'sample uploaded, probed, proxy created');
    const d = c.data.draft;
    const edit = {
      name: 'A01 edited',
      html: `${d.html}<div id="tag">A01</div>`,
      css: `${d.css}#tag{position:absolute;right:40px;bottom:40px;font-size:36px;color:#fff;z-index:5}`,
      js: d.js.replace('intro.pause();', "intro.pause();\n  q('tag').textContent = 'A01 v' + ctx.params.challengeTop;"),
      config: { ...JSON.parse(d.config), name: 'A01 edited' },
      sampleAssetId: sample.data.meta.id,
      sampleInputs: INPUTS,
    };
    const s = await api.put(`/api/templates/${id}/draft`, edit);
    assert(s.ok, `save draft: ${s.error?.message}`);
    const got = (await api.get(`/api/templates/${id}`)).data.draft;
    assert(got.html.includes('id="tag"') && got.css.includes('#tag') && got.js.includes("q('tag')") && JSON.parse(got.config).name === 'A01 edited', 'all four files saved');
    const frames = [];
    for (const t of [0, 3, 11.9]) {
      const f = await api.post('/api/preview/frame', { template: { html: got.html, css: got.css, js: got.js, config: got.config }, inputs: INPUTS, sourceAssetId: sample.data.meta.id, t }, { raw: true });
      assert(f.ok && isPng(f.buffer), `preview frame at ${t}s: ${f.status} ${f.buffer.toString().slice(0, 200)}`);
      frames.push(f.buffer);
    }
    assert(!frames[0].equals(frames[1]) && !frames[1].equals(frames[2]), 'frames at 0, 3 and 11.9 s differ');
    const p0 = await api.post(`/api/templates/${id}/publish`, { confirmed: true });
    eq(p0.error?.code, 'CHECK_REQUIRED', 'publishing without a publish check is refused');
    const chk = await api.post(`/api/templates/${id}/publish-check`);
    assert(chk.data.ok && chk.data.stills.length === 3, `publish check: ${JSON.stringify(chk.data.errors)}`);
    assert(chk.data.fastRender && typeof chk.data.fastRender.eligible === 'boolean' && (chk.data.fastRender.eligible || chk.data.fastRender.reason), `the publish check says whether the fast renderer builds the draft: ${JSON.stringify(chk.data.fastRender)}`);
    for (const st of chk.data.stills) { const img = await api.get(st.url, { raw: true }); assert(isPng(img.buffer), `check image ${st.name}`); }
    const p1 = await api.post(`/api/templates/${id}/publish`, {});
    eq(p1.error?.code, 'CONFIRMATION_REQUIRED', 'publishing without confirmation is refused');
    const pub = await api.post(`/api/templates/${id}/publish`, { confirmed: true });
    assert(pub.ok && pub.data.version === 1, `publish v1: ${pub.error?.message}`);
    const ver = (await api.get(`/api/templates/${id}/versions/1`)).data;
    assert(ver.engineVersion && ver.dependencies.animejs && ver.dependencies.chromium && ver.contentHash && Object.keys(ver.assetHashes).length >= 1, 'version snapshot carries engineVersion, dependency versions and asset hashes');
    const blank = await api.post('/api/templates', { name: 'A01 unpublished' });
    const list = (await api.get('/api/published')).data.map((t) => t.id);
    assert(list.includes(id) && !list.includes(blank.data.id), 'Video Studio lists the published template and not the draft-only one');
    state.a01 = id;
    return `template ${id} v1, hash ${ver.contentHash.slice(0, 10)}`;
  });

  await test('A01', 'editing a published template creates a draft from that version; publishing increments to v2 and v1 stays unchanged', async () => {
    const id = state.a01;
    const v1 = (await api.get(`/api/templates/${id}/versions/1`)).data;
    const dd = await api.post(`/api/templates/${id}/draft`, { fromVersion: 1 });
    eq(dd.status, 201, 'draft from version');
    eq(dd.data.draft.baseVersion, 1, 'baseVersion');
    assert((await api.post(`/api/templates/${id}/draft`, {})).status === 409, 'a second draft is refused');
    await api.put(`/api/templates/${id}/draft`, { css: `${dd.data.draft.css}#tag{color:#ff0}` });
    assert((await api.post(`/api/templates/${id}/publish-check`)).data.ok, 'check ok');
    const p = await api.post(`/api/templates/${id}/publish`, { confirmed: true });
    eq(p.data.version, 2, 'incremented version');
    const v1b = (await api.get(`/api/templates/${id}/versions/1`)).data;
    eq(v1b.contentHash, v1.contentHash, 'v1 content hash unchanged');
    assert(v1b.css === v1.css && !v1b.css.includes('#ff0'), 'v1 css unchanged');
    const a = await api.post(`/api/templates/${id}/archive`);
    assert(a.data.status === 'archived', 'archived');
    const jb = await api.post('/api/jobs', { templateId: id, sourceAssetId: state.shortAsset.id, inputs: INPUTS, draft: true });
    eq(jb.error?.code, 'TEMPLATE_ARCHIVED', 'archived templates are hidden from new jobs');
    assert(!(await api.get('/api/published')).data.some((t) => t.id === id), 'archived template not listed');
    assert((await api.get(`/api/templates/${id}/versions/1`)).ok, 'archived versions still readable (never deleted)');
    await api.post(`/api/templates/${id}/unarchive`);
    return 'v1 hash stable, archive hides from new jobs only';
  });

  // ------------------------------------------------------------------ A02
  await test('A02', 'job A shrink 15 %, job B 25 %, master stays 20 %; code override changes only A; reset restores the snapshot', async () => {
    const v1 = (await api.get('/api/templates/T01/versions/1')).data;
    const masterShrink = JSON.parse(v1.config).defaults.shrinkPercent;
    eq(masterShrink, 20, 'master default shrink');
    const mk = (params, overrides) => ({ templateId: 'T01', version: 1, sourceAssetId: state.portraitAsset.id, inputs: INPUTS, params, overrides, draft: true });
    const A = await api.post('/api/jobs', mk({ shrinkPercent: 15 }, { css: v1.css.replace('#101010', '#0a2540') }));
    const B = await api.post('/api/jobs', mk({ shrinkPercent: 25 }));
    assert(A.ok && B.ok, `jobs created: ${A.error?.message} ${B.error?.message}`);
    eq(A.data.resolved.params.shrinkPercent, 15, 'job A shrink');
    eq(B.data.resolved.params.shrinkPercent, 25, 'job B shrink');
    assert(A.data.overriddenFiles.join() === 'css' && B.data.overriddenFiles.length === 0, 'only job A has a code override');
    assert(A.data.snapshot.css.includes('#0a2540') && !B.data.snapshot.css.includes('#0a2540'), 'override lives in job A snapshot only');
    const v1After = (await api.get('/api/templates/T01/versions/1')).data;
    eq(v1After.contentHash, v1.contentHash, 'master version untouched');
    eq(JSON.parse(v1After.config).defaults.shrinkPercent, 20, 'master shrink still 20');
    const frame = async (j, overrides) => (await api.post('/api/preview/frame', { templateId: 'T01', version: 1, sourceAssetId: state.portraitAsset.id, inputs: INPUTS, params: j.request.params, overrides, t: 6 }, { raw: true })).buffer;
    const fa = await frame(A.data, A.data.request.overrides);
    const fb = await frame(B.data, undefined);
    const bgA = pixel(fa, 3, 1900); const bgB = pixel(fb, 3, 1900);
    assert(bgA.join() !== bgB.join() && bgA[2] > bgA[0] + 20, `override changes only A's background (A ${bgA}, B ${bgB})`);
    const reset = await api.put(`/api/jobs/${A.data.id}`, mk({ shrinkPercent: 15 }));
    assert(reset.ok && reset.data.overriddenFiles.length === 0 && reset.data.snapshot.css === v1.css, 'reset restores the selected version snapshot');
    return `A=15, B=25, master=20; bg A ${bgA} vs B ${bgB}`;
  });

  await test('A02', 'reset to defaults: params with blank values inherit the template default; unknown / invalid overrides are rejected', async () => {
    const bad = await api.post('/api/jobs', { templateId: 'T01', sourceAssetId: state.shortAsset.id, inputs: INPUTS, params: { shrinkPercent: 999, nope: 1 } });
    eq(bad.status, 400, 'invalid override is rejected');
    const msgs = (bad.error?.details || []).map((e) => e.code).sort().join();
    eq(msgs, 'INVALID_VALUE,UNKNOWN_PARAM', 'both problems reported');
    const ok = await api.post('/api/jobs', { templateId: 'T01', sourceAssetId: state.shortAsset.id, inputs: INPUTS, params: { shrinkPercent: '', revealTime: '' }, draft: true });
    eq(ok.data.resolved.params.shrinkPercent, 20, 'blank inherits');
    // short clip policy: reveal 5 s on a 2 s clip is clamped and reported
    assert(ok.data.resolved.adjustments.some((a) => a.key === 'revealTime' && a.to === 1.4), 'short-video clamp reported');
    assert(ok.data.validation.warnings.some((w) => w.code === 'PARAM_ADJUSTED'), 'adjustment shown as a warning before render');
    return 'reveal 5 -> 1.4 on a 2 s clip';
  });

  // ------------------------------------------------------------------ A09
  await test('A09', 'invalid templates cannot publish (random, timers, fetch, syntax error, missing export, <script>)', async () => {
    const c = await api.post('/api/templates', { name: 'A09 bad' });
    const id = c.data.id; const d = c.data.draft;
    const cases = [
      ['random', { js: d.js.replace('intro.pause();', 'intro.pause(); const r = Math.random();') }, /random/i],
      ['timer', { js: `${d.js}\nsetTimeout(() => {}, 10);` }, /timers/i],
      ['fetch', { js: `${d.js}\nfetch('http://example.com');` }, /network/i],
      ['raf', { js: `${d.js}\nrequestAnimationFrame(() => {});` }, /requestAnimationFrame/],
      ['wall clock', { js: `${d.js}\nconst n = Date.now();` }, /wall-clock/],
      ['syntax', { js: `${d.js}\nconst = ;` }, /Syntax/i],
      ['missing export', { js: d.js.replace('export function getAudioEvents', 'function getAudioEvents') }, /must export getAudioEvents/],
      ['script tag', { html: `${d.html}<script>alert(1)</script>` }, /script/i],
      ['external url', { html: `${d.html}<img src="http://evil.example/x.png">` }, /external/i],
      ['bad config', { config: '{ "name": "x" }' }, /schemaVersion|defaults/],
      ['import', { js: `import x from 'lodash';\n${d.js}` }, /animejs/],
    ];
    const out = [];
    for (const [label, patch, rx] of cases) {
      await api.put(`/api/templates/${id}/draft`, { html: d.html, css: d.css, js: d.js, config: d.config, ...patch });
      const chk = await api.post(`/api/templates/${id}/publish-check`);
      assert(chk.data && !chk.data.ok && chk.data.errors.some((e) => rx.test(e.message)), `${label}: expected a lint error matching ${rx}, got ${JSON.stringify(chk.data?.errors)}`);
      const pub = await api.post(`/api/templates/${id}/publish`, { confirmed: true });
      assert(!pub.ok && pub.status === 409, `${label}: publish must be refused (got ${pub.status})`);
      out.push(label);
    }
    eq((await api.get(`/api/templates/${id}`)).data.latestVersion, 0, 'nothing was published');
    return `${out.length} invalid templates refused`;
  });

  await test('A09', 'a draft cannot render as published; archived / unknown templates and versions are refused', async () => {
    const c = await api.post('/api/templates', { name: 'A09 draft only' });
    const r = await api.post('/api/jobs', { templateId: c.data.id, sourceAssetId: state.shortAsset.id, inputs: INPUTS });
    eq(r.error?.code, 'NOT_PUBLISHED', 'draft-only template');
    eq((await api.post('/api/jobs', { templateId: 'T01', version: 99, sourceAssetId: state.shortAsset.id, inputs: INPUTS })).status, 404, 'unknown version');
    eq((await api.post('/api/jobs', { templateId: 'T99', sourceAssetId: state.shortAsset.id, inputs: INPUTS })).status, 404, 'unknown template');
    return 'refused';
  });

  await test('A09', 'unsafe HTML in hook / challenge is sanitised; scripts and handlers never reach the render', async () => {
    const j = await api.post('/api/jobs', { templateId: 'T01', sourceAssetId: state.shortAsset.id, draft: true,
      inputs: { number: '1', hookHtml: '<img src=x onerror=alert(1)><script>alert(2)</script>Hi <span style="position:fixed;color:red">there</span>', challengeHtml: '<b onclick=alert(3)>Yo</b><iframe src=//evil></iframe>' } });
    assert(j.ok, `job: ${j.error?.message}`);
    eq(j.data.resolved.inputs.hookHtml, 'Hi <span style="color:red">there</span>', 'hook sanitised');
    eq(j.data.resolved.inputs.challengeHtml, '<b>Yo</b>', 'challenge sanitised');
    assert(j.data.validation.warnings.some((w) => w.code === 'HTML_SANITIZED'), 'user is told the markup was cleaned');
    const f = await api.post('/api/preview/frame', { templateId: 'T01', sourceAssetId: state.shortAsset.id, inputs: j.data.request.inputs, t: 0 }, { raw: true });
    assert(isPng(f.buffer), 'sanitised content still renders');
    eq((await api.post('/api/jobs', { templateId: 'T01', sourceAssetId: state.shortAsset.id, inputs: { number: '1', hookHtml: 'x', challengeHtml: '<script>x</script>' } })).error?.details?.[0]?.code, 'CHALLENGE_REQUIRED', 'a challenge that is blank after cleaning is an error');
    return 'sanitised';
  });

  await test('A09', 'path traversal, hostile ids, bad hosts / origins and bad uploads are rejected', async () => {
    const codes = {};
    const t = async (label, p, expectStatuses) => { const r = await api.get(p, { raw: true }); codes[label] = r.status; assert(expectStatuses.includes(r.status), `${label}: ${r.status} ${r.buffer.toString().slice(0, 120)}`); assert(!/"name": "speaksharp-studio-app"|createCompositionServer/.test(r.buffer.toString()), `${label}: leaked a source file`); };
    await t('asset id traversal', '/api/assets/..%2f..%2fpackage.json/content', [400, 404]);
    await t('asset id dots', '/api/assets/../../package.json', [400, 404]);
    await t('template id traversal', '/api/templates/..%2f..%2f', [400, 404]);
    await t('job id traversal', '/api/jobs/..%2f..', [400, 404]);
    await t('static traversal', '/..%2f..%2fsrc%2fserver.js', [400, 403, 404]);
    await t('static traversal 2', '/%2e%2e/%2e%2e/package.json', [400, 403, 404]);
    await t('shared traversal', '/shared/..%2fsrc%2fconfig.js', [400, 403, 404]);
    await t('check image name', '/api/templates/T01/checks/..%2f..%2fdraft.json', [404]);
    // wrong host header (DNS rebinding) and cross-site origin
    const hostStatus = await new Promise((resolve) => { const u = new URL(server.base); const req = http.request({ host: u.hostname, port: u.port, path: '/api/health', headers: { host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); }); req.end(); });
    eq(hostStatus, 403, 'foreign Host header');
    eq((await api.post('/api/templates', { name: 'x' }, { headers: { origin: 'http://evil.example' } })).status, 403, 'foreign Origin on a mutation');
    eq((await api.post('/api/templates', { name: 'x' }, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403, 'cross-site fetch metadata');
    // uploads
    const tmp = path.join(os.tmpdir(), `ss-bad-${process.pid}`);
    fs.mkdirSync(tmp, { recursive: true });
    const bad = async (label, name, buf, fields, code) => { const r = await api.uploadBuffer('/api/assets', buf, name, fields); eq(r.error?.code, code, label); };
    await bad('executable', 'x.exe', Buffer.from('MZ....'), { kind: 'video' }, 'UNSUPPORTED_TYPE');
    await bad('fake mp4', 'fake.mp4', Buffer.from('this is not a video at all'.repeat(50)), { kind: 'video' }, 'UNREADABLE_MEDIA');
    await bad('png with wrong content', 'a.png', Buffer.from('not a png'.repeat(20)), { kind: 'image', license: 'x' }, 'CONTENT_MISMATCH');
    await bad('svg with script', 'a.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), { kind: 'image', license: 'x' }, 'UNSAFE_SVG');
    await bad('svg with handler', 'b.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>'), { kind: 'image', license: 'x' }, 'UNSAFE_SVG');
    await bad('audio without licence', 'm.wav', fs.readFileSync(path.join(SAMPLES, 'sfx.wav')), { kind: 'music', name: 'x' }, 'LICENSE_REQUIRED');
    await bad('wrong kind', 'x.mp4', fs.readFileSync(path.join(SAMPLES, 'short.mp4')), { kind: 'font', license: 'x' }, 'UNSUPPORTED_TYPE');
    const hostile = await api.uploadBuffer('/api/assets', fs.readFileSync(path.join(SAMPLES, 'sfx.wav')), '../../../evil.wav', { kind: 'sfx', license: 'generated', name: 'hostile name' });
    assert(hostile.ok, 'a hostile filename is reduced to its basename and stored under a generated id');
    assert(/^[0-9a-f-]{36}$/.test(hostile.data.meta.id) && !fs.existsSync(path.join(server.root, 'evil.wav')), 'stored under a UUID, nothing written outside the store');
    eq((await api.upload('/api/assets', path.join(SAMPLES, 'music.mp3'), { kind: 'music', name: 'no licence' })).error?.code, 'LICENSE_REQUIRED', 'a licence record is required for music');
    return Object.entries(codes).map(([k, v]) => `${k}:${v}`).join(' ');
  });

  // ------------------------------------------------------------------ A10
  await test('A10', 'a real job renders a 1080x1920 30 fps H.264/AAC MP4; logs, progress and download work', async () => {
    const mk = await api.post('/api/jobs', { templateId: 'T02', sourceAssetId: state.shortAsset.id, inputs: { number: '010', hookHtml: '', challengeHtml: 'Explain it to a child.' }, params: { ctaDuration: 2 }, draft: false, label: 'A10' });
    assert(mk.ok, `create: ${mk.error?.message}`);
    eq(mk.data.state, 'draft', 'created in draft');
    const r = await api.post(`/api/jobs/${mk.data.id}/render`);
    assert(r.ok && r.data.state === 'queued', `queued: ${r.error?.message}`);
    let sawProgress = false;
    const t0 = Date.now();
    for (;;) {
      const j = (await api.get(`/api/jobs/${mk.data.id}`)).data;
      if (j.state === 'rendering' && j.progress?.phase === 'render' && j.progress.frame > 0 && j.progress.total > 0) sawProgress = true;
      if (['completed', 'failed', 'cancelled'].includes(j.state)) break;
      if (Date.now() - t0 > 300000) throw new Error('render timeout');
      await new Promise((x) => setTimeout(x, 400));
    }
    const job = (await api.get(`/api/jobs/${mk.data.id}`)).data;
    eq(job.state, 'completed', `state (${job.error?.message})`);
    assert(sawProgress, 'per-frame progress was visible while rendering');
    assert(job.logs.length >= 3 && job.logs.some((l) => /Rendering \d+ frames/.test(l.msg)), 'job logs recorded');
    assert(!JSON.stringify(job.logs).includes(server.root), 'logs contain no file paths');
    const dl = await api.get(`/api/jobs/${job.id}/output`, { raw: true });
    assert(dl.ok && /attachment/.test(dl.headers.get('content-disposition') || ''), 'download works');
    const file = path.join(os.tmpdir(), `a10-${process.pid}.mp4`);
    fs.writeFileSync(file, dl.buffer);
    const j = ffprobeJson(file);
    const v = j.streams.find((s) => s.codec_type === 'video'); const a = j.streams.find((s) => s.codec_type === 'audio');
    assert(v.width === 1080 && v.height === 1920 && v.avg_frame_rate === '30/1' && v.codec_name === 'h264' && a.codec_name === 'aac' && a.sample_rate === '48000', 'format');
    assert(Math.abs(Number(j.format.duration) - 4) <= 1 / 30, `duration ${j.format.duration} within one frame of 2 s clip + 2 s CTA`);
    fs.rmSync(file, { force: true });
    state.a10 = job;
    assert(fs.readdirSync(server.outDir).includes(job.output.filename), 'file is in outputs/ under its unique name');
    eq((await api.post(`/api/jobs/${job.id}/render`)).error?.code, 'JOB_NOT_RENDERABLE', 'a completed job cannot be rendered over');
    const dup = await api.post(`/api/jobs/${job.id}/duplicate`);
    assert(dup.ok && dup.data.state === 'draft' && dup.data.id !== job.id, 'duplicate job creates a new draft');
    return `${job.output.filename}, ${(job.output.renderMs / 1000).toFixed(1)}s render`;
  });

  void APP;
}
