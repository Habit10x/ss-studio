// Render-agent acceptance suite: a real agent process renders the website's queued videos on "another computer".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import { APP, SAMPLES, Api, startServer, assert, eq, sleep, waitJob } from './harness.mjs';
import { ffprobeJson, frameHashes, decodeFrames, diffPng } from './lib.mjs';

const PW = 'agent suite password 1';
const INPUTS = { number: '001', hookHtml: '', challengeHtml: 'Rendered on another computer' };

function startAgent({ url, token, name, cache }) {
  const child = spawn(process.execPath, [path.join(APP, 'agent', 'agent.mjs'), '--url', url, '--token', token, '--name', name, '--cache', cache, '--poll-ms', '400'], { cwd: APP, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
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
async function until(fn, { timeoutMs = 60000, everyMs = 300, what = 'condition' } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(everyMs); }
}

export async function agent({ test }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-agent-suite-'));
  const cache = path.join(root, 'agent-cache');
  const S = await startServer({ dir: path.join(root, 'S'), port: 3180, compPort: 3181, env: { RENDER_MODE: 'agent', STUDIO_PASSWORD: PW, AGENT_LEASE_SECONDS: '8', AGENT_ONLINE_SECONDS: '6' } });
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

    await test('AGENT', 'UI: "Render computers" shows connected computers, creates a one-time connection command, and revokes', async () => {
      const browser = await chromium.launch();
      const ctx = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
      await ctx.addCookies([{ name: 'ss_session', value: web.defaultHeaders.cookie.split('=')[1], url: S.base }]);
      const page = await ctx.newPage();
      page.on('dialog', (d) => d.accept());
      const problems = [];
      page.on('console', (m) => { if (m.type() === 'error' && !/401/.test(m.text())) problems.push(m.text()); });
      try {
        await page.goto(S.base);
        await page.waitForSelector('.ws:not(.hidden) #tplList .item', { timeout: 60000 });
        await page.waitForFunction(() => /1 online/.test(document.getElementById('rendBtn').textContent), null, { timeout: 30000 });
        await page.locator('#rendBtn').click();
        await page.waitForSelector('.modal table');
        const row = page.locator('.modal tbody tr', { hasText: 'Test PC' });
        assert(await row.locator('.dot.on').count() === 1, 'Test PC shows online');
        assert(/Mode: agent/.test(await page.locator('.modal .note').first().innerText()), 'mode explained');
        await page.locator('.modal input').fill('Second PC');
        await page.locator('.modal button', { hasText: 'Create connection' }).click();
        await page.waitForSelector('.modal textarea');
        const n = await page.locator('.modal textarea').count();
        const cmds = [];
        for (let i = 0; i < n; i++) cmds.push(await page.locator('.modal textarea').nth(i).inputValue());
        assert(cmds.length === 2 && cmds.every((c) => c.includes('ssa_') && c.includes(S.base) && /npm run agent/.test(c)), 'commands contain the site address and the one-time token');
        await page.locator('.modal button', { hasText: 'Done' }).click();
        await page.waitForSelector('.modal tbody tr:has-text("Second PC")');
        await page.locator('.modal tbody tr', { hasText: 'Second PC' }).locator('button', { hasText: 'Revoke' }).click();
        await page.waitForFunction(() => !document.querySelector('.modal')?.innerText.includes('Second PC'), null, { timeout: 15000 });
        assert(problems.length === 0, `console errors: ${problems.join(' | ')}`);
      } finally { await browser.close(); }
      return 'list, connect, revoke';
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

  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }
}

function crypto_random(n) { return Buffer.alloc(n, 7); }
