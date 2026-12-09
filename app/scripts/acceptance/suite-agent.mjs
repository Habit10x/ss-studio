// Render-agent acceptance suite: a real agent process renders the website's queued videos on "another computer".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import { APP, SAMPLES, Api, startServer, assert, eq, sleep, waitJob } from './harness.mjs';
import { ffprobeJson, frameHashes, decodeFrames, diffPng } from './lib.mjs';
import { detectGpuEncoder } from '../../src/ffmpeg.js';
import { ssim } from '../perf-bench.mjs';
import { decodeCode } from '../../public/connection-code.js';
import { spawnSync } from 'node:child_process';

const PW = 'agent suite password 1';
const AS_SUITE = { headers: { 'x-studio-person': 'Suite' } }; // connection codes and their removal belong to a named person
const INPUTS = { number: '001', hookHtml: '', challengeHtml: 'Rendered on another computer' };

const AMPLE_MEMORY = path.join(os.tmpdir(), `ss-agent-suite-free-mb-${process.pid}.txt`);
export function startAgent({ url, token, name, cache, extraEnv = {} }) {
  fs.writeFileSync(AMPLE_MEMORY, '8000');
  const child = spawn(process.execPath, [path.join(APP, 'agent', 'agent.mjs'), '--url', url, '--token', token, '--name', name, '--cache', cache, '--poll-ms', '400'], { cwd: APP, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, AGENT_ONLY_PLUGGED_IN: '0', AGENT_TEST_FREE_MB_FILE: AMPLE_MEMORY, ...extraEnv } });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const stop = async () => {
    if (child.exitCode !== null) return;
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else child.kill('SIGKILL');
    for (let i = 0; i < 50 && child.exitCode === null; i++) await sleep(100);
  };
  return { child, output: () => out, stop };
}
export async function until(fn, { timeoutMs = 60000, everyMs = 300, what = 'condition' } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}${until.context ? `
--- agent output (end) ---
${until.context().slice(-900)}` : ''}`); await sleep(everyMs); }
}

export async function agent({ test, notDone }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-agent-suite-'));
  const cache = path.join(root, 'agent-cache');
  const S = await startServer({ dir: path.join(root, 'S'), port: 3180, compPort: 3181, env: { RENDER_MODE: 'agent', STUDIO_PASSWORD: PW, AGENT_LEASE_SECONDS: '8', AGENT_ONLINE_SECONDS: '6', INSTALLER_URL: 'http://installer.invalid/SpeakSharp-Render-Setup.exe' } });
  const web = new Api(S.base);
  const login = await web.post('/api/auth/login', { password: PW });
  assert(login.ok, 'login');
  web.defaultHeaders = { cookie: login.headers.get('set-cookie').split(';')[0] };
  const up = async (a, file) => (await a.upload('/api/assets', path.join(SAMPLES, file), { kind: 'video', name: file, dedupe: 'true', license: 'generated' })).data.meta;
  const shortAsset = await up(web, 'short.mp4');
  const portrait = await up(web, 'portrait.mp4');
  const mkJob = async (a, asset, extra = {}) => { const c = await a.post('/api/jobs', { templateId: 'T02', sourceAssetId: asset.id, inputs: INPUTS, params: { ctaDuration: 1 }, ...extra }); assert(c.ok, `create job: ${c.error?.message}`); const r = await a.post(`/api/jobs/${c.data.id}/render`); assert(r.ok, `queue job: ${r.error?.message}`); return c.data.id; };
  const raw = (method, p, token, body, extra = {}) => fetch(`${S.base}${p}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body && typeof body === 'object' && !Buffer.isBuffer(body) ? { 'content-type': 'application/json' } : {}), ...extra }, body: method === 'GET' || !body ? undefined : (Buffer.isBuffer(body) ? body : JSON.stringify(body)) });
  const t1 = (await web.post('/api/agents', { name: 'Test PC' })).data;
  const state = {};
  let A1 = null;
  try {
    await test('AGENT', 'tokens: agent endpoints need a valid bearer token (the login cookie does not count); the token cannot use the Studio API; only a hash is stored; revoking works', async () => {
      assert(t1.token.startsWith('ssa_') && t1.token.length > 40, 'a long random token');
      const listed = JSON.stringify((await web.get('/api/agents')).data);
      assert(!listed.includes(t1.token) && !/tokenHash/.test(listed), 'the token and its hash are never listed');
      const disk = fs.readFileSync(path.join(S.dataDir, 'agents.json'), 'utf8');
      assert(!disk.includes(t1.token) && /tokenHash/.test(disk), 'only a hash is stored on disk');
      for (const [m, p] of [['POST', '/api/agent/claim'], ['POST', '/api/agent/heartbeat'], ['GET', '/api/agent/assets/x'], ['POST', '/api/agent/jobs/x/progress'], ['PUT', '/api/agent/jobs/x/output'], ['POST', '/api/agent/jobs/x/fail']]) {
        const none = await raw(m, p, null, m === 'PUT' ? Buffer.from('x') : {});
        eq(none.status, 401, `${m} ${p} without a token`);
        const wrong = await raw(m, p, 'ssa_not-a-real-token-at-all-0000000000000000000000', m === 'PUT' ? Buffer.from('x') : {});
        eq(wrong.status, 401, `${m} ${p} with a wrong token`);
        const cookieOnly = await raw(m, p, null, m === 'PUT' ? Buffer.from('x') : {}, { cookie: web.defaultHeaders.cookie });
        eq(cookieOnly.status, 401, `${m} ${p} with only the login cookie`);
      }
      eq((await raw('GET', '/api/templates', t1.token)).status, 401, 'an agent token cannot call the Studio API');
      eq((await raw('POST', '/api/agents', t1.token, { name: 'x' })).status, 401, 'an agent token cannot create more tokens');
      const anon = new Api(S.base);
      eq((await anon.post('/api/agents', { name: 'x' })).status, 401, 'creating a token needs the Studio login');
      const t2 = (await web.post('/api/agents', { name: 'Revoked PC' })).data;
      eq((await raw('POST', '/api/agent/heartbeat', t2.token, { info: {} })).status, 200, 'a fresh token works');
      await web.del(`/api/agents/${t2.id}`);
      eq((await raw('POST', '/api/agent/heartbeat', t2.token, { info: {} })).status, 401, 'a revoked token stops working immediately');
      state.t2 = (await web.post('/api/agents', { name: 'Other PC' })).data;
      return 'bearer-only, hashed at rest, revocable';
    });

    await test('AGENT', 'RENDER_MODE=agent: with no computer connected the server does not render, the job waits in the queue', async () => {
      state.q1 = await mkJob(web, shortAsset);
      await sleep(7000);
      const j = (await web.get(`/api/jobs/${state.q1}`)).data;
      eq(j.state, 'queued', 'still queued after 7 s');
      const st = (await web.get('/api/render-status')).data;
      assert(st.mode === 'agent' && st.agentsOnline === 0 && st.queue.waiting === 1, `status: ${JSON.stringify({ mode: st.mode, online: st.agentsOnline, waiting: st.queue.waiting })}`);
      return 'queued, nothing rendered on the server';
    });

    await test('AGENT', 'a connected computer claims the waiting job, reports progress, renders on its own machine and uploads a verified MP4', async () => {
      A1 = startAgent({ url: S.base, token: t1.token, name: 'Test PC', cache });
      until.context = () => A1.output();
      await until(async () => (await web.get('/api/render-status')).data.agentsOnline === 1, { timeoutMs: 90000, what: 'the agent to come online' });
      const status = (await web.get('/api/render-status')).data;
      assert(status.agents[0].online && status.agents[0].info?.cpus > 0 && status.agents[0].info.ffmpeg, `agent details reported: ${JSON.stringify(status.agents[0].info)}`);
      let sawRendering = false; let sawProgress = false;
      const j = await until(async () => {
        const x = (await web.get(`/api/jobs/${state.q1}`)).data;
        if (x.state === 'rendering' && x.agent?.name === 'Test PC') { sawRendering = true; if (x.progress?.phase === 'render' && x.progress.frame > 0) sawProgress = true; }
        return ['completed', 'failed', 'cancelled'].includes(x.state) ? x : null;
      }, { timeoutMs: 180000, everyMs: 250, what: 'the agent to finish' });
      eq(j.state, 'completed', `state (${j.error?.message})`);
      assert(sawRendering && sawProgress, 'the website showed it rendering on that computer, with per-frame progress');
      eq(j.output.agent, 'Test PC', 'output says which computer rendered it');
      assert(j.logs.some((l) => /Claimed by Test PC/.test(l.msg)) && j.logs.some((l) => /Rendered on Test PC/.test(l.msg)), 'logs record the agent');
      const dl = await web.get(`/api/jobs/${j.id}/output`, { raw: true });
      assert(dl.ok, 'downloadable from the website');
      const f = path.join(root, 'agent-out.mp4');
      fs.writeFileSync(f, dl.buffer);
      state.agentFile = f;
      const p = ffprobeJson(f);
      const v = p.streams.find((s) => s.codec_type === 'video'); const a = p.streams.find((s) => s.codec_type === 'audio');
      assert(v.width === 1080 && v.height === 1920 && v.avg_frame_rate === '30/1' && v.codec_name === 'h264' && a.codec_name === 'aac', 'format');
      assert(Math.abs(Number(p.format.duration) - 3) <= 1 / 30 + 1e-3, `duration ${p.format.duration}`);
      assert(fs.readdirSync(S.outDir).includes(j.output.filename), 'stored in outputs/ under its normal name');
      assert(A1.output().includes('connected to the Studio') && A1.output().includes('rendering on this computer'), 'agent console shows what it did');
      state.q1job = j;
      return `${j.output.filename}, ${(j.output.renderMs / 1000).toFixed(1)}s on the agent`;
    });

    await test('AGENT', 'the video rendered on the agent is identical to the same video rendered by the server itself', async () => {
      const C = await startServer({ dir: path.join(root, 'C'), port: 3182, compPort: 3183 });
      try {
        const ca = new Api(C.base);
        const cs = await up(ca, 'short.mp4');
        const id = await mkJob(ca, cs);
        const j = await waitJob(ca, id);
        eq(j.state, 'completed', 'server render');
        assert(!j.agent && !j.output.agent, 'rendered by the server, not an agent');
        const f = path.join(root, 'server-out.mp4');
        fs.writeFileSync(f, (await ca.get(`/api/jobs/${id}/output`, { raw: true })).buffer);
        const h1 = frameHashes(state.agentFile); const h2 = frameHashes(f);
        if (h1.length === h2.length && h1.every((x, i) => x === h2[i])) return `${h1.length} frames, bit-identical`;
        const idx = [0, 30, 60, 89]; const A = decodeFrames(state.agentFile, idx); const B = decodeFrames(f, idx);
        const worst = Math.max(...idx.map((_, i) => diffPng(A[i], B[i]).mean));
        assert(h1.length === h2.length && worst < 0.5, `frames differ: ${h1.length} vs ${h2.length}, worst mean diff ${worst}`);
        return `${h1.length} frames, within encoder tolerance (worst mean diff ${worst.toFixed(4)})`;
      } finally { await C.stop(); }
    });

    await test('AGENT', 'UI: "Render locally" detects the computer: Windows gets the installer download and a code, Mac gets one line for Terminal; waiting connections can be cancelled', async () => {
      const browser = await chromium.launch();
      const WIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
      const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
      const open = async (ua, platform) => {
        const ctx = await browser.newContext({ viewport: { width: 1400, height: 1000 }, userAgent: ua });
        await ctx.addCookies([{ name: 'ss_session', value: web.defaultHeaders.cookie.split('=')[1], url: S.base }]);
        await ctx.addInitScript((p) => { Object.defineProperty(Navigator.prototype, 'platform', { get: () => p }); Object.defineProperty(Navigator.prototype, 'userAgentData', { get: () => undefined }); try { localStorage.setItem('ss_person', 'Tester'); } catch { /* sandboxed */ } }, platform);
        const hits = [];
        await ctx.route('http://installer.invalid/**', (r) => { hits.push(r.request().url()); r.fulfill({ status: 200, headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename=SpeakSharp-Render-Setup.exe' }, body: 'x' }); });
        const page = await ctx.newPage();
        page.on('dialog', (d) => d.accept());
        const problems = [];
        page.on('console', (m) => { if (m.type() === 'error' && !/401|installer\.invalid|Failed to load resource/.test(m.text())) problems.push(m.text()); });
        await page.goto(S.base);
        await page.waitForSelector('.ws:not(.hidden) #tplList .item', { timeout: 60000 });
        await page.waitForFunction(() => /Render locally · (On|Off)/.test(document.getElementById('rendBtn').textContent), null, { timeout: 30000 });
        await page.locator('#rendBtn').click();
        await page.waitForSelector('.modal .card');
        return { page, hits, problems };
      };
      try {
        const w = await open(WIN_UA, 'Win32');
        const row = w.page.locator('.modal .card', { hasText: 'Test PC' });
        assert(await row.locator('.dot.on').count() === 1, 'Test PC shows online');
        assert((await w.page.locator('#rcStatus').innerText()).trim().length > 0, 'a status line is shown above the list');
        assert(!(await w.page.locator('.modal details.adv').evaluate((d) => d.open)), 'technical details are collapsed');
        await w.page.locator('.modal summary').click();
        assert(/Mode: agent/.test(await w.page.locator('.modal details.adv').innerText()), 'mode is explained under Advanced');
        await w.page.locator('.modal summary').click();
        await w.page.locator('.modal button', { hasText: 'Connect another computer' }).click();
        await w.page.waitForSelector('#connectBtn');
        eq(await w.page.locator('#connectBtn').innerText(), 'Connect this Windows PC', 'the button names the detected computer');
        await w.page.locator('.modal summary').click();
        await w.page.locator('#nameIn').fill('Second PC');
        await w.page.locator('#connectBtn').click();
        await w.page.waitForSelector('.modal .tabs');
        assert(/Windows/.test(await w.page.locator('.modal .tabs button.active').innerText()), 'Windows tab is chosen for a Windows computer');
        await until(() => w.hits.length > 0, { timeoutMs: 8000, what: 'the installer download to start by itself' });
        eq(w.hits[0], 'http://installer.invalid/SpeakSharp-Render-Setup.exe', 'the download address');
        const code = await w.page.locator('.modal textarea').first().inputValue();
        const d = decodeCode(code);
        eq(d.url, new URL(S.base).origin, 'the code names this Studio');
        eq(d.name, 'Second PC', 'the code names the computer');
        assert(!/ssa_/.test(await w.page.locator('.modal').innerText()) && !code.includes('ssa_'), 'the permanent token is never shown');
        assert(/SpeakSharp-Render-Setup\.exe/.test(await w.page.locator('.modal').innerText()) && await w.page.locator('.modal .steps li').count() === 3, 'Windows steps are shown as three short steps');
        await w.page.locator('.modal .tabs button', { hasText: 'Mac' }).click();
        await w.page.waitForFunction(() => document.querySelector('.modal textarea')?.value.startsWith('curl'), null, { timeout: 10000 });
        const mac = await w.page.locator('.modal textarea').first().inputValue();
        assert(mac.startsWith('curl -fsSL ' + S.base + '/install/mac.sh | bash -s -- ssc1.'), 'Mac tab: one curl line with the code');
        await w.page.locator('.modal .tabs button', { hasText: 'Other' }).click();
        await w.page.waitForFunction(() => /agent\/setup\.mjs --code ssc1\./.test(document.querySelector('.modal textarea')?.value || ''), null, { timeout: 10000 });
        assert((await w.page.locator('.modal textarea').count()) === 2 && /agent\/setup\.mjs --code ssc1\./.test(await w.page.locator('.modal textarea').first().inputValue()), 'Other tab: manual commands');
        await w.page.locator('.modal button', { hasText: 'Done' }).click();
        await w.page.waitForSelector('.modal .card:has-text("Second PC")');
        const pend = w.page.locator('.modal .card', { hasText: 'Second PC' });
        assert(/Waiting to connect/.test(await pend.innerText()) && /expires in/.test(await pend.innerText()), 'a connection nobody used yet is listed as waiting, with its expiry');
        await pend.locator('button', { hasText: 'Cancel' }).click();
        await w.page.waitForFunction(() => !document.querySelector('.modal')?.innerText.includes('Second PC'), null, { timeout: 15000 });
        assert(w.problems.length === 0, `console errors: ${w.problems.join(' | ')}`);

        const m = await open(MAC_UA, 'MacIntel');
        eq(await m.page.locator('.modal .card').first().isVisible(), true, 'the list of computers is shown first');
        await m.page.locator('.modal button', { hasText: 'Connect another computer' }).click();
        await m.page.waitForSelector('#connectBtn');
        eq(await m.page.locator('#connectBtn').innerText(), 'Connect this Mac', 'the button names the detected Mac');
        await m.page.locator('.modal summary').click();
        await m.page.locator('#nameIn').fill('Mac mini');
        await m.page.locator('#connectBtn').click();
        await m.page.waitForSelector('.modal .tabs');
        assert(/Mac/.test(await m.page.locator('.modal .tabs button.active').innerText()), 'Mac tab is chosen for a Mac');
        assert((await m.page.locator('.modal textarea').first().inputValue()).includes('| bash -s -- ssc1.'), 'the Terminal line is shown');
        await sleep(1500);
        eq(m.hits.length, 0, 'no installer download is started for a Mac');
        assert(/Terminal/.test(await m.page.locator('.modal').innerText()), 'Terminal instructions are shown');
        assert(m.problems.length === 0, `console errors: ${m.problems.join(' | ')}`);
        const pm = (await web.get('/api/agents', { headers: { 'x-studio-person': 'Tester' } })).data.find((x) => x.name === 'Mac mini');
        await web.del(`/api/agents/${pm.id}`, { headers: { 'x-studio-person': 'Tester' } });
      } finally { await browser.close(); }
      return 'Windows: download + code; Mac: one line; cancel works';
    });

    await test('AGENT', 'cancelling a video that an agent is rendering stops the agent; the agent keeps working for the next job', async () => {
      const before = fs.readdirSync(S.outDir).length;
      const id = await mkJob(web, portrait, { templateId: 'T01', params: {} });
      await until(async () => { const j = (await web.get(`/api/jobs/${id}`)).data; return j.state === 'rendering' && j.progress?.phase === 'render' && j.progress.frame > 25; }, { timeoutMs: 120000, what: 'rendering on the agent' });
      eq((await web.post(`/api/jobs/${id}/cancel`)).data.state, 'cancelled', 'cancelled');
      await until(() => /stopped: the job was cancelled/.test(A1.output()), { timeoutMs: 20000, what: 'the agent to notice' });
      await sleep(1500);
      eq(fs.readdirSync(S.outDir).length, before, 'no output was stored');
      const next = await mkJob(web, shortAsset);
      eq((await until(async () => { const j = (await web.get(`/api/jobs/${next}`)).data; return ['completed', 'failed'].includes(j.state) ? j : null; }, { timeoutMs: 120000, what: 'the next job' })).state, 'completed', 'the agent rendered the next job');
      return 'stopped within a few seconds, then carried on';
    });

    await test('AGENT', 'if a computer disappears mid-render the job returns to the queue after the lease and another run finishes it', async () => {
      const id = await mkJob(web, shortAsset, { params: { ctaDuration: 2 } });
      await until(async () => { const j = (await web.get(`/api/jobs/${id}`)).data; return j.state === 'rendering' && j.progress?.phase === 'render' && j.progress.frame > 8; }, { timeoutMs: 90000, what: 'rendering' });
      await A1.stop();
      const back = await until(async () => { const j = (await web.get(`/api/jobs/${id}`)).data; return j.state === 'queued' ? j : null; }, { timeoutMs: 40000, what: 'the lease to expire' });
      assert(back.logs.some((l) => /Lost contact with Test PC/.test(l.msg)), 'the log says contact was lost');
      assert(!back.agent, 'no longer assigned');
      A1 = startAgent({ url: S.base, token: t1.token, name: 'Test PC', cache });
      const done = await until(async () => { const j = (await web.get(`/api/jobs/${id}`)).data; return ['completed', 'failed'].includes(j.state) ? j : null; }, { timeoutMs: 150000, what: 'a new agent to finish it' });
      eq(done.state, 'completed', `state (${done.error?.message})`);
      return 'recovered by a fresh agent run';
    });

    await test('AGENT', 'uploads are verified: garbage, a wrong frame count and another computer\'s upload are all refused; the asset download is checksum-exact', async () => {
      await A1.stop();
      await sleep(500);
      // wait until the server no longer treats the agent as holding anything, then claim by hand
      const id = await mkJob(web, shortAsset);
      const claim = await (await raw('POST', '/api/agent/claim', t1.token, {})).json();
      assert(claim.ok && claim.data.job?.jobId === id, 'manual claim');
      const spec = claim.data.job;
      assert(!JSON.stringify(spec).includes(S.root) && !/"path"/.test(JSON.stringify(spec)), 'the spec contains no server file paths');
      const dl = await raw('GET', `/api/agent/assets/${spec.source.asset.id}`, t1.token);
      assert(dl.ok, 'asset download');
      const bytes = Buffer.from(await dl.arrayBuffer());
      const sum = (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex');
      eq(sum, spec.source.asset.sha256, 'downloaded bytes match the recorded checksum');
      assert([400, 404].includes((await raw('GET', '/api/agent/assets/..%2f..%2fagents.json', t1.token)).status), 'asset ids cannot traverse');
      const meta = (n) => Buffer.from(JSON.stringify({ totalFrames: n, duration: n / 30, renderMs: 1000, layoutWarnings: [] })).toString('base64');
      eq((await raw('POST', `/api/agent/jobs/${id}/progress`, state.t2.token, { progress: { phase: 'render', frame: 1, total: 2 } })).status, 409, 'another computer cannot report on this job');
      eq((await raw('PUT', `/api/agent/jobs/${id}/output`, state.t2.token, fs.readFileSync(state.agentFile), { 'x-studio-meta': meta(90), 'content-type': 'video/mp4' })).status, 409, 'another computer cannot upload for this job');
      const bad = await raw('PUT', `/api/agent/jobs/${id}/output`, t1.token, fs.readFileSync(state.agentFile), { 'x-studio-meta': meta(300), 'content-type': 'video/mp4' });
      eq(bad.status, 422, 'a real MP4 with the wrong frame count is refused');
      const j1 = (await web.get(`/api/jobs/${id}`)).data;
      assert(j1.state === 'failed' && j1.error.code === 'VERIFY_FAILED', `job failed with a clear reason: ${JSON.stringify(j1.error)}`);
      const before = fs.readdirSync(S.outDir).length;
      const id2 = await mkJob(web, shortAsset);
      const spec2 = (await (await raw('POST', '/api/agent/claim', t1.token, {})).json()).data.job;
      assert(spec2.jobId === id2, 'second manual claim');
      eq((await raw('PUT', `/api/agent/jobs/${id2}/output`, t1.token, crypto_random(2_000_000), { 'x-studio-meta': meta(90), 'content-type': 'video/mp4' })).status, 422, 'random bytes are refused');
      eq((await web.get(`/api/jobs/${id2}`)).data.state, 'failed', 'job failed');
      eq(fs.readdirSync(S.outDir).length, before, 'nothing refused was ever stored in outputs/');
      assert(!fs.existsSync(path.join(S.dataDir, 'tmp')) || fs.readdirSync(path.join(S.dataDir, 'tmp')).every((n) => !n.endsWith('.agent.part')), 'refused uploads leave no temp files');
      const id3 = await mkJob(web, shortAsset);
      await raw('POST', '/api/agent/claim', t1.token, {});
      const failed = await raw('POST', `/api/agent/jobs/${id3}/fail`, t1.token, { code: 'TEST', message: 'the computer reported a problem' });
      eq(failed.status, 200, 'an agent can report a failure');
      const j3 = (await web.get(`/api/jobs/${id3}`)).data;
      assert(j3.state === 'failed' && /reported a problem/.test(j3.error.message), 'and the website shows it');
      return 'verification, ownership, checksums';
    });
  // ---- connection codes, the installed helper's setup, disconnect, version check, Mac install files
  await test('UI', 'Render locally: a name typed under Advanced survives the 5-second refresh, Enter connects, the installer download starts, an unnamed computer is named automatically, and the panel shows "Connected" by itself', async () => {
    const browser = await chromium.launch();
    try {
      const ctx = await browser.newContext({ viewport: { width: 1400, height: 1000 }, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36' });
      await ctx.addCookies([{ name: 'ss_session', value: web.defaultHeaders.cookie.split('=')[1], url: S.base }]);
      await ctx.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'Win32' }); Object.defineProperty(Navigator.prototype, 'userAgentData', { get: () => undefined }); try { localStorage.setItem('ss_person', 'Tester'); } catch { /* sandboxed */ } });
      const hits = [];
      await ctx.route('http://installer.invalid/**', (r) => { hits.push(r.request().url()); r.fulfill({ status: 200, headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename=SpeakSharp-Render-Setup.exe' }, body: 'x' }); });
      const page = await ctx.newPage();
      await page.goto(S.base);
      await page.waitForSelector('.ws:not(.hidden) #tplList .item', { timeout: 60000 });
      const AS_TESTER = { headers: { 'x-studio-person': 'Tester' } };
      await page.locator('#rendBtn').click();
      await page.waitForSelector('.modal .card');
      await page.locator('.modal button', { hasText: 'Connect another computer' }).click();
      await page.waitForSelector('#connectBtn');
      await page.locator('.modal summary').click();
      await page.locator('#nameIn').fill('Typed PC');
      await sleep(7500);
      eq(await page.locator('#nameIn').inputValue(), 'Typed PC', 'the typed name is still there after the panel refreshed');
      await page.locator('#nameIn').press('Enter');
      await page.waitForSelector('.modal .tabs', { timeout: 15000 });
      await until(() => hits.length > 0, { timeoutMs: 8000, what: 'the installer download' });
      // the computer redeems the code and reports in: the panel notices by itself and moves to the list
      const secret = decodeCode(await page.locator('.modal textarea').first().inputValue()).secret;
      const paired = await (await fetch(`${S.base}/api/agent/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ secret }) })).json();
      eq((await raw('POST', '/api/agent/heartbeat', paired.data.token, { info: {} })).status, 200, 'the new computer reports in');
      await page.waitForSelector('#justConnected', { timeout: 15000 });
      assert(/Typed PC/.test(await page.locator('#justConnected').innerText()), 'the panel says which computer connected');
      assert(await page.locator('.modal .card', { hasText: 'Typed PC' }).locator('.dot.on').count() === 1, 'and lists it as online');
      assert(/online and renders your videos/.test(await page.locator('#rcStatus').innerText()), 'the status line says your computer is online');
      await page.waitForFunction(() => /Render locally · On/.test(document.getElementById('rendBtn').textContent), null, { timeout: 15000 });
      // no name typed: the computer is named after its kind
      await page.locator('.modal button', { hasText: 'Connect another computer' }).click();
      await page.waitForSelector('#connectBtn');
      await page.locator('#connectBtn').click();
      await page.waitForSelector('.modal .tabs', { timeout: 15000 });
      const mine = (await web.get('/api/agents', AS_TESTER)).data;
      const auto = mine.find((a) => a.name === 'Windows PC');
      assert(auto, `an unnamed computer is called "Windows PC" (found: ${mine.map((a) => a.name).join(', ')})`);
      for (const a of [auto, mine.find((x) => x.name === 'Typed PC')]) await web.del(`/api/agents/${a.id}`, AS_TESTER);
      return 'name kept, Enter works, download started, auto name, connected by itself';
    } finally { await browser.close(); }
  });

  await test('PAIR', 'a connection code works once: wrong, reused, cancelled and expired codes are refused; the token is only returned to the one who redeems it', async () => {
    const pairUrl = `${S.base}/api/agent/pair`;
    const redeem = (secret) => fetch(pairUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ secret }) });
    const c1 = (await web.post('/api/agents', { name: 'Code PC', pairing: true }, AS_SUITE)).data;
    assert(c1.secret && !c1.token, 'creating a connection returns a code secret, never a token');
    const list = JSON.stringify((await web.get('/api/agents', AS_SUITE)).data);
    assert(!list.includes(c1.secret) && /waiting|pending/.test(list), 'the secret is not listed; the computer is listed as waiting');
    const disk = fs.readFileSync(path.join(S.dataDir, 'agents.json'), 'utf8');
    assert(!disk.includes(c1.secret), 'only a hash of the secret is stored');
    const days = (new Date(c1.expiresAt) - Date.now()) / 86400000;
    assert(days > 6.9 && days <= 7.01, `valid for about 7 days (${days.toFixed(2)})`);
    const ok = await (await redeem(c1.secret)).json();
    assert(ok.ok && ok.data.token.startsWith('ssa_') && ok.data.name === 'Code PC', 'the right secret returns the permanent token');
    eq((await raw('POST', '/api/agent/heartbeat', ok.data.token, { info: {} })).status, 200, 'that token works');
    eq((await redeem(c1.secret)).status, 400, 'the same code cannot be used twice');
    eq((await redeem('A'.repeat(32))).status, 400, 'a wrong secret is refused');
    eq((await redeem('short')).status, 400, 'a malformed secret is refused');
    const c2 = (await web.post('/api/agents', { name: 'Cancelled PC', pairing: true }, AS_SUITE)).data;
    await web.del(`/api/agents/${c2.id}`, AS_SUITE);
    eq((await redeem(c2.secret)).status, 400, 'a cancelled code is refused');
    const c3 = (await web.post('/api/agents', { name: 'Expired PC', pairing: true }, AS_SUITE)).data;
    const file = path.join(S.dataDir, 'agents.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    j.pending.find((p) => p.id === c3.id).expiresAt = new Date(Date.now() - 1000).toISOString();
    fs.writeFileSync(file, JSON.stringify(j));
    eq((await redeem(c3.secret)).status, 400, 'an expired code is refused');
    state.codePc = ok.data;
    return 'once, 7 days, refused when wrong / reused / cancelled / expired';
  });

  await test('PAIR', 'the installed helper: setup turns a code into config.json, the helper then connects with only that file, renders a video, and --disconnect removes it from the Studio', async () => {
    const dir = fs.mkdtempSync(path.join(root, 'helper-'));
    const cfg = path.join(dir, 'config.json');
    const c = (await web.post('/api/agents', { name: 'Installed PC', pairing: true }, AS_SUITE)).data;
    const code = (await import('../../public/connection-code.js')).encodeCode({ url: S.base, secret: c.secret, name: c.name, id: c.id });
    const setup = (args) => spawnSync(process.execPath, [path.join(APP, 'agent', 'setup.mjs'), ...args, '--config', cfg], { encoding: 'utf8' });
    const bad = setup(['--code', 'ssc1.not-a-code']);
    eq(bad.status, 2, 'a bad code fails');
    assert(/not a valid connection code/.test(fs.readFileSync(path.join(dir, 'logs', 'setup-error.txt'), 'utf8')), 'the reason is written for the installer to show');
    fs.writeFileSync(path.join(dir, 'pairing.txt'), code);
    const good = setup(['--code-file', path.join(dir, 'pairing.txt')]);
    eq(good.status, 0, `setup succeeds: ${good.stderr}`);
    const saved = JSON.parse(fs.readFileSync(cfg, 'utf8'));
    assert(saved.token.startsWith('ssa_') && saved.url === new URL(S.base).origin && saved.name === 'Installed PC', 'config.json holds the address, token and name');
    eq(setup(['--code-file', path.join(dir, 'pairing.txt')]).status, 2, 'running setup again with the same (used) code fails');
    const child = spawn(process.execPath, [path.join(APP, 'agent', 'agent.mjs'), '--config', cfg, '--cache', path.join(dir, 'cache'), '--poll-ms', '400'], { cwd: APP, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, AGENT_ONLY_PLUGGED_IN: '0', AGENT_TEST_FREE_MB_FILE: AMPLE_MEMORY, AGENT_LOG: path.join(dir, 'logs', 'agent.log') } });
    let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    try {
      await until(async () => (await web.get('/api/render-status', AS_SUITE)).data.agents.some((a) => a.name === 'Installed PC' && a.online), { timeoutMs: 90000, what: 'the installed helper to come online' });
      // the helper was connected under the name "Suite", so it renders Suite's videos (a computer never takes someone else's or an unnamed video)
      const suiteApi = new Api(S.base, { ...web.defaultHeaders, 'x-studio-person': 'Suite' });
      const id = await mkJob(suiteApi, shortAsset);
      const job = await until(async () => { const x = (await suiteApi.get(`/api/jobs/${id}`)).data; return ['completed', 'failed', 'cancelled'].includes(x?.state) ? x : null; }, { timeoutMs: 180000, everyMs: 250, what: 'the installed helper to render' }); // polled as the owner: other people's jobs answer "not found"
      eq(job.state, 'completed', `rendered (${job.error?.message})`);
      eq(job.output.agent, 'Installed PC', 'rendered by the installed helper');
      assert(fs.existsSync(path.join(dir, 'logs', 'agent.log')) && /connected to the Studio/.test(fs.readFileSync(path.join(dir, 'logs', 'agent.log'), 'utf8')), 'it wrote its log file');
    } finally {
      if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); else child.kill('SIGKILL');
      await sleep(1500);
    }
    const gone = spawnSync(process.execPath, [path.join(APP, 'agent', 'agent.mjs'), '--disconnect', '--config', cfg], { encoding: 'utf8' });
    eq(gone.status, 0, `disconnect exits cleanly: ${gone.stderr}`);
    assert(!(await web.get('/api/agents', AS_SUITE)).data.some((a) => a.name === 'Installed PC'), 'the Studio no longer lists the computer');
    eq((await raw('POST', '/api/agent/heartbeat', saved.token, { info: {} })).status, 401, 'its token stops working');
    return 'code -> config.json -> online -> rendered -> disconnected';
  });

  await test('PAIR', 'only one copy of the installed helper runs, and a helper older than the Studio requires stops instead of misbehaving', async () => {
    const dir = fs.mkdtempSync(path.join(root, 'single-'));
    const tk = (await web.post('/api/agents', { name: 'Single PC' })).data;
    const env = { ...process.env, AGENT_ONLY_PLUGGED_IN: '0', AGENT_TEST_FREE_MB_FILE: AMPLE_MEMORY, AGENT_SINGLE: '1', USERNAME: `suite${process.pid}` };
    const first = startAgent({ url: S.base, token: tk.token, name: 'Single PC', cache: path.join(dir, 'c1'), extraEnv: env });
    try {
      await until(async () => (await web.get('/api/render-status')).data.agents.some((a) => a.name === 'Single PC' && a.online), { timeoutMs: 90000, what: 'the first copy' });
      const second = startAgent({ url: S.base, token: tk.token, name: 'Single PC', cache: path.join(dir, 'c2'), extraEnv: env });
      await until(() => second.child.exitCode !== null, { timeoutMs: 30000, what: 'the second copy to exit' });
      eq(second.child.exitCode, 0, 'the second copy exits quietly');
      assert(/already running/.test(second.output()), 'and says why');
    } finally { await first.stop(); await web.del(`/api/agents/${tk.id}`); }
    const Old = await startServer({ dir: path.join(root, 'Old'), port: 3190, compPort: 3191, env: { RENDER_MODE: 'agent', AGENT_MIN_VERSION: '99.0.0' } });
    try {
      const oa = new Api(Old.base);
      const t = (await oa.post('/api/agents', { name: 'Old PC' })).data;
      const old = startAgent({ url: Old.base, token: t.token, name: 'Old PC', cache: path.join(dir, 'c3') });
      await until(() => old.child.exitCode !== null, { timeoutMs: 90000, what: 'the old helper to stop' });
      eq(old.child.exitCode, 3, 'exit code 3 = too old');
      assert(/too old for this Studio/.test(old.output()), 'it says to install the newest version');
    } finally { await Old.stop(); }
    return 'one copy only; too-old helper stops';
  });

  await test('MAC', 'the Mac install files are served without a login: a valid bash script naming this Studio, an uninstall script, and a helper bundle that contains what the helper imports', async () => {
    const anon = new Api(S.base);
    const sh = await fetch(`${S.base}/install/mac.sh`);
    eq(sh.status, 200, 'mac.sh needs no login');
    const script = await sh.text();
    assert(script.startsWith('#!/bin/bash') && script.includes(`SITE="${new URL(S.base).origin}"`) && !script.includes('__SITE__'), 'it names this Studio');
    assert(/shasum -a 256 -c/.test(script) && /launchctl bootstrap/.test(script) && /KeepAlive/.test(script), 'it verifies the Node download and installs a LaunchAgent');
    const f = path.join(root, 'mac.sh'); fs.writeFileSync(f, script);
    const syntax = spawnSync('bash', ['-n', f], { encoding: 'utf8' });
    eq(syntax.status, 0, `bash -n: ${syntax.stderr}`);
    const un = await fetch(`${S.base}/install/mac-uninstall.sh`);
    eq(un.status, 200, 'uninstall script is served');
    const uf = path.join(root, 'mac-uninstall.sh'); fs.writeFileSync(uf, await un.text());
    eq(spawnSync('bash', ['-n', uf], { encoding: 'utf8' }).status, 0, 'uninstall script is valid bash');
    const tgz = await fetch(`${S.base}/install/agent.tgz`);
    eq(tgz.status, 200, 'the helper bundle is served');
    const bundle = path.join(root, 'agent.tgz'); fs.writeFileSync(bundle, Buffer.from(await tgz.arrayBuffer()));
    const dir = path.join(root, 'bundle'); fs.mkdirSync(dir, { recursive: true });
    const untar = spawnSync('tar', ['-xzf', path.basename(bundle), '-C', path.basename(dir)], { cwd: path.dirname(bundle), encoding: 'utf8' }); // relative names: GNU tar on Windows mistakes "C:" for a host
    eq(untar.status, 0, `the bundle unpacks: ${untar.stderr}`);
    for (const p of ['agent/launch.mjs', 'agent/setup.mjs', 'agent/agent.mjs', 'src/renderer.js', 'public/connection-code.js', 'composition/runner.html', 'node_modules/playwright-core/cli.js', 'seed']) assert(fs.existsSync(path.join(dir, p)), `bundle contains ${p}`);
    const run = spawnSync(process.execPath, [path.join(dir, 'agent', 'setup.mjs'), '--code', 'ssc1.bad', '--config', path.join(dir, 'c.json')], { encoding: 'utf8' });
    eq(run.status, 2, 'the unpacked helper runs on its own (its imports all resolve)');
    assert(/not a valid connection code/.test(run.stderr), 'and gives the right message');
    assert(!fs.existsSync(path.join(dir, 'data')) && !fs.existsSync(path.join(dir, '.env')), 'no data or secrets are in the bundle');
    void anon;
    return 'scripts valid, bundle complete';
  });

  await test('PAIR', 'guessing connection codes is rate-limited', async () => {
    const redeem = (secret) => fetch(`${S.base}/api/agent/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ secret }) });
    let limited = false;
    for (let i = 0; i < 14 && !limited; i++) limited = (await redeem(`${'B'.repeat(31)}${i % 10}`)).status === 429;
    assert(limited, 'repeated wrong guesses are rate-limited');
    return 'blocked after 10 tries a minute';
  });

  } finally {
    await A1?.stop();
    await S.stop();
  }

  // ------------------------------------------------------------------ auto mode
  await test('AGENT', 'RENDER_MODE=auto: the server renders while no computer is online, a connected computer takes over, and the server resumes when it leaves', async () => {
    const D = await startServer({ dir: path.join(root, 'D'), port: 3184, compPort: 3185, env: { RENDER_MODE: 'auto', AGENT_ONLINE_SECONDS: '6', AGENT_LEASE_SECONDS: '8' } });
    let A = null;
    try {
      const da = new Api(D.base);
      const ds = await up(da, 'short.mp4');
      const finish = async (id) => waitJob(da, id, { timeoutMs: 180000 });
      const j1 = await finish(await mkJob(da, ds));
      assert(j1.state === 'completed' && !j1.output.agent, 'no computer online: the server rendered it');
      const tok = (await da.post('/api/agents', { name: 'Auto PC' })).data;
      A = startAgent({ url: D.base, token: tok.token, name: 'Auto PC', cache });
      await until(async () => (await da.get('/api/render-status')).data.agentsOnline === 1, { timeoutMs: 90000, what: 'the agent to connect' });
      const j2 = await finish(await mkJob(da, ds, { inputs: { ...INPUTS, number: '002' } }));
      assert(j2.state === 'completed' && j2.output.agent === 'Auto PC', `the connected computer rendered it (${j2.output.agent})`);
      await A.stop();
      await until(async () => (await da.get('/api/render-status')).data.agentsOnline === 0, { timeoutMs: 30000, what: 'the agent to count as offline' });
      const j3 = await finish(await mkJob(da, ds, { inputs: { ...INPUTS, number: '003' } }));
      assert(j3.state === 'completed' && !j3.output.agent, 'after it left, the server renders again');
      return 'server -> computer -> server';
    } finally { await A?.stop(); await D.stop(); }
  });

  await test('AGENT', 'RENDER_MODE=server (default): an agent that connects gets no work', async () => {
    const E = await startServer({ dir: path.join(root, 'E'), port: 3186, compPort: 3187 });
    try {
      const ea = new Api(E.base);
      const tok = (await ea.post('/api/agents', { name: 'Ignored PC' })).data;
      const claim = await (await fetch(`${E.base}/api/agent/claim`, { method: 'POST', headers: { authorization: `Bearer ${tok.token}`, 'content-type': 'application/json' }, body: '{}' })).json();
      assert(claim.ok && claim.data.job === null, 'no job is handed out in server mode');
      eq((await ea.get('/api/render-status')).data.mode, 'server', 'status reports the mode');
      return 'ignored';
    } finally { await E.stop(); }
  });


  // ---- using the computer's power: parallel pages, parallel videos in bounded batches, memory safety, GPU encoder
  const F = await startServer({ dir: path.join(root, 'F'), port: 3188, compPort: 3189, env: { RENDER_MODE: 'agent' } });
  try {
    const fa = new Api(F.base);
    const fshort = await up(fa, 'short.mp4');
    const fportrait = await up(fa, 'portrait.mp4');
    const fcache = path.join(root, 'agent-cache-F');
    const fjob = (asset = fshort, extra = {}) => mkJob(fa, asset, extra);
    const finish = (id, ms = 240000) => until(async () => { const x = (await fa.get(`/api/jobs/${id}`)).data; return ['completed', 'failed', 'cancelled'].includes(x.state) ? x : null; }, { timeoutMs: ms, everyMs: 250, what: `job ${id}` });
    const download = async (id, name) => { const f = path.join(root, name); fs.writeFileSync(f, (await fa.get(`/api/jobs/${id}/output`, { raw: true })).buffer); return f; };
    const sameFrames = (a, b) => { const h1 = frameHashes(a); const h2 = frameHashes(b); return h1.length === h2.length && h1.every((x, i) => x === h2[i]); };
    const withAgent = async (name, extraEnv, fn) => {
      const tk = (await fa.post('/api/agents', { name })).data;
      const A = startAgent({ url: F.base, token: tk.token, name, cache: fcache, extraEnv });
      try { await until(async () => (await fa.get('/api/render-status')).data.agents.some((a) => a.name === name && a.online), { timeoutMs: 90000, what: `${name} to come online` }); return await fn(A, tk); }
      finally { await A.stop(); await fa.del(`/api/agents/${tk.id}`); }
    };

    await test('PERF', 'drawing one video on 3 pages at once gives exactly the same frames as drawing it on one page', async () => {
      // the baseline is the same video drawn the normal way on ONE page (the earlier render in this suite came from the fast renderer)
      const baseline = await withAgent('One page', { RENDER_ENGINE: 'universal', AGENT_PAGES: '1', AGENT_SLOTS: '1' }, async () => {
        const b = await finish(await fjob());
        eq(b.state, 'completed', `baseline (${b.error?.message})`);
        return download(b.id, 'one-page.mp4');
      });
      return withAgent('Three pages', { RENDER_ENGINE: 'universal', AGENT_PAGES: '3', AGENT_SLOTS: '1' }, async () => {
        const j = await finish(await fjob());
        eq(j.state, 'completed', `state (${j.error?.message})`);
        assert(j.logs.some((l) => /Drawing frames on 3 pages at once/.test(l.msg)), 'it really used three pages');
        const f = await download(j.id, 'three-pages.mp4');
        assert(sameFrames(baseline, f), 'every frame is identical to the same video drawn on one page');
        const p = ffprobeJson(f);
        assert(Math.abs(Number(p.format.duration) - 3) <= 1 / 30 + 1e-3, `duration ${p.format.duration}`);
        return `${frameHashes(f).length} frames identical`;
      });
    });

    await test('PERF', 'a batch of 6 videos on one computer with 2 video slots: never more than 2 at once, all finish, free memory stays safe', async () => {
      return withAgent('Two slots', { AGENT_PAGES: '1', AGENT_SLOTS: '2' }, async () => {
        const ids = [];
        for (let i = 0; i < 6; i++) ids.push(await fjob());
        let maxAtOnce = 0; let minFree = os.freemem();
        const done = new Set();
        const end = Date.now() + 360000;
        while (done.size < ids.length) {
          if (Date.now() > end) throw new Error('timed out');
          let now = 0;
          for (const id of ids) { const x = (await fa.get(`/api/jobs/${id}`)).data; if (x.state === 'rendering') now++; if (['completed', 'failed', 'cancelled'].includes(x.state)) { done.add(id); eq(x.state, 'completed', `job ${id}: ${x.error?.message}`); } }
          maxAtOnce = Math.max(maxAtOnce, now); minFree = Math.min(minFree, os.freemem());
          await sleep(150);
        }
        assert(maxAtOnce <= 2, `at most 2 at once (saw ${maxAtOnce})`);
        assert(maxAtOnce === 2, 'it really did two at the same time');
        assert(minFree > 250 * 1048576, `free memory stayed above 250 MB (lowest ${Math.round(minFree / 1048576)} MB)`);
        return `6 videos, ${maxAtOnce} at a time, lowest free memory ${Math.round(minFree / 1048576)} MB`;
      });
    });

    await test('PERF', 'default settings, one computer, one batch: several uploaded videos render at the same time (videos first, not pages first)', async () => {
      // no AGENT_SLOTS / AGENT_PAGES: what a normal install does. "fast" = 75% of the threads, one video per thread
      return withAgent('Default plan', { AGENT_PERFORMANCE: 'fast' }, async () => {
        const expected = Math.max(1, Math.min(8, Math.floor(os.cpus().length * 0.75)));
        const ids = [];
        for (let i = 0; i < Math.min(expected + 2, 6); i++) ids.push(await fjob());
        let maxAtOnce = 0;
        const done = new Set();
        const end = Date.now() + 480000;
        while (done.size < ids.length) {
          if (Date.now() > end) throw new Error('timed out');
          let now = 0;
          for (const id of ids) { const x = (await fa.get(`/api/jobs/${id}`)).data; if (x.state === 'rendering') now++; if (['completed', 'failed', 'cancelled'].includes(x.state)) { done.add(id); eq(x.state, 'completed', `job ${id}: ${x.error?.message}`); } }
          maxAtOnce = Math.max(maxAtOnce, now);
          await sleep(150);
        }
        assert(maxAtOnce <= expected, `at most ${expected} at once (saw ${maxAtOnce})`);
        if (expected > 1) assert(maxAtOnce > 1, `several at the same time (saw ${maxAtOnce})`);
        return `${ids.length} videos, up to ${maxAtOnce} at a time (plan: ${expected})`;
      });
    });

    await test('PERF', 'cancelling a video drawn on several pages stops every page and FFmpeg; the agent then renders the next video', async () => {
      return withAgent('Cancel pages', { RENDER_ENGINE: 'universal', AGENT_PAGES: '3', AGENT_SLOTS: '1' }, async (A) => {
        const before = fs.readdirSync(F.outDir).length;
        const id = await fjob(fportrait, { templateId: 'T01', params: {} });
        await until(async () => { const j = (await fa.get(`/api/jobs/${id}`)).data; return j.state === 'rendering' && j.progress?.phase === 'render' && j.progress.frame > 30; }, { timeoutMs: 120000, what: 'rendering on 3 pages' });
        eq((await fa.post(`/api/jobs/${id}/cancel`)).data.state, 'cancelled', 'cancelled');
        await until(() => /stopped: the job was cancelled/.test(A.output()), { timeoutMs: 20000, what: 'the agent to stop' });
        await sleep(1500);
        eq(fs.readdirSync(F.outDir).length, before, 'nothing was stored');
        const next = await finish(await fjob());
        eq(next.state, 'completed', 'the next video renders');
        return 'all pages stopped, then carried on';
      });
    });

    await test('PERF', 'low memory: the computer stops taking videos, hands a running one back to the queue, and finishes everything when memory returns', async () => {
      const memFile = path.join(root, 'fake-free-mb.txt');
      fs.writeFileSync(memFile, '8000');
      return withAgent('Low memory', { RENDER_ENGINE: 'universal', AGENT_PAGES: '1', AGENT_SLOTS: '1', AGENT_TEST_FREE_MB_FILE: memFile }, async (A) => {
        fs.writeFileSync(memFile, '100'); // critically low
        await until(() => /memory is critically low/.test(A.output()), { timeoutMs: 15000, what: 'the memory warning' });
        const id = await fjob();
        await sleep(5000);
        eq((await fa.get(`/api/jobs/${id}`)).data.state, 'queued', 'a video is not taken while memory is low');
        fs.writeFileSync(memFile, '8000');
        await until(async () => { const j = (await fa.get(`/api/jobs/${id}`)).data; return j.state === 'rendering' && j.progress?.phase === 'render' && j.progress.frame > 10; }, { timeoutMs: 120000, what: 'rendering after memory returned' });
        fs.writeFileSync(memFile, '100'); // pressure while it renders
        await until(async () => (await fa.get(`/api/jobs/${id}`)).data.state === 'queued', { timeoutMs: 30000, everyMs: 200, what: 'the video to be handed back' });
        const mid = (await fa.get(`/api/jobs/${id}`)).data;
        assert(mid.logs.some((l) => /handed the job back/.test(l.msg)), 'the job log says it was handed back');
        fs.writeFileSync(memFile, '8000');
        const j = await finish(id);
        eq(j.state, 'completed', `finished after memory returned (${j.error?.message})`);
        return 'paused, handed back, completed';
      });
    });

    const gpu = await detectGpuEncoder();
    if (!gpu) {
      notDone('PERF', 'GPU encoder: video encoded on the GPU passes the same checks and looks the same; a failing GPU encode falls back to the CPU', 'no working GPU H.264 encoder on this computer');
    } else {
      await test('PERF', `GPU encoder (${gpu.label}): the video is encoded on the GPU, passes the same format checks and looks the same as the CPU video`, async () => {
        return withAgent('GPU PC', { AGENT_ENCODER: 'gpu', AGENT_PAGES: '2', AGENT_SLOTS: '1' }, async () => {
          const j = await finish(await fjob());
          eq(j.state, 'completed', `state (${j.error?.message})`);
          assert(j.logs.some((l) => /Encoding on the GPU/.test(l.msg)), 'it really encoded on the GPU');
          const f = await download(j.id, 'gpu.mp4');
          const p = ffprobeJson(f);
          const v = p.streams.find((s) => s.codec_type === 'video'); const a = p.streams.find((s) => s.codec_type === 'audio');
          assert(v.width === 1080 && v.height === 1920 && v.avg_frame_rate === '30/1' && v.codec_name === 'h264' && v.pix_fmt === 'yuv420p' && a.codec_name === 'aac', `format ${v.width}x${v.height} ${v.pix_fmt} ${v.avg_frame_rate}`);
          assert(Math.abs(Number(p.format.duration) - 3) <= 1 / 30 + 1e-3, `duration ${p.format.duration}`);
          const score = await ssim(f, state.agentFile);
          assert(score >= 0.99, `quality score vs the CPU video ${score}`);
          return `quality score ${score.toFixed(4)} vs CPU`;
        });
      });

      await test('PERF', 'if the GPU encode fails, the video is silently redone on the CPU and still completes', async () => {
        return withAgent('Broken GPU', { AGENT_ENCODER: 'gpu', STUDIO_TEST_BREAK_GPU: '1', AGENT_PAGES: '2', AGENT_SLOTS: '1' }, async () => {
          const j = await finish(await fjob());
          eq(j.state, 'completed', `state (${j.error?.message})`);
          assert(j.logs.some((l) => /GPU encoder failed; redoing this video with the CPU encoder/.test(l.msg)), 'the fallback is logged');
          const f = await download(j.id, 'fallback.mp4');
          assert(sameFrames(state.agentFile, f), 'the fallback video equals the normal CPU video');
          return 'fell back to the CPU, identical frames';
        });
      });
    }
  } finally { await F.stop(); }

  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }
}

function crypto_random(n) { return Buffer.alloc(n, 7); }
