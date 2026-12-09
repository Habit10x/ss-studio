// "Each person's videos render only on that person's own computers": two simulated people, Anna and Ben, each with a
// real render agent on their own computer, one shared Studio.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { SAMPLES, Api, startServer, assert, eq, sleep } from './harness.mjs';
import { startAgent, until } from './suite-agent.mjs';
import { encodeCode } from '../../public/connection-code.js';

const INPUTS = { number: '001', hookHtml: '', challengeHtml: 'A person\'s own video' };
const as = (base, name) => new Api(base, name ? { 'x-studio-person': name } : {});

export async function people({ test }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-people-'));
  const G = await startServer({ dir: path.join(root, 'G'), port: 3192, compPort: 3193, env: { RENDER_MODE: 'auto', AGENT_ONLINE_SECONDS: '6', AGENT_LEASE_SECONDS: '8' } });
  const anna = as(G.base, 'Anna'); const ben = as(G.base, 'Ben'); const nobody = as(G.base, '');
  const up = async (api, file) => (await api.upload('/api/assets', path.join(SAMPLES, file), { kind: 'video', name: file, dedupe: 'true', license: 'generated' })).data.meta;
  const annaSrc = await up(anna, 'short.mp4');
  const benSrc = await up(ben, 'silent.mp4');
  const sharedSrc = await up(nobody, 'short.mp4'); // uploaded with no name: nobody owns it, so everyone may use it
  const make = async (api, asset, extra = {}) => { const c = await api.post('/api/jobs', { templateId: 'T02', sourceAssetId: asset.id, inputs: INPUTS, params: { ctaDuration: 1 }, ...extra }); assert(c.ok, `create: ${c.error?.message}`); const r = await api.post(`/api/jobs/${c.data.id}/render`); assert(r.ok, `queue: ${r.error?.message}`); return c.data; };
  const finish = (id, api = nobody, ms = 240000) => until(async () => { const x = (await api.get(`/api/jobs/${id}`)).data; return ['completed', 'failed', 'cancelled'].includes(x.state) ? x : null; }, { timeoutMs: ms, everyMs: 300, what: `job ${id}` });
  const redeem = async (api, name) => { const c = (await api.post('/api/agents', { name, pairing: true })).data; const r = await (await fetch(`${G.base}/api/agent/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ secret: c.secret }) })).json(); assert(r.ok, `redeem ${name}`); return { token: r.data.token, id: r.data.agentId }; };
  const bearer = (token, p, body = {}) => fetch(`${G.base}${p}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  const claim = async (token) => (await bearer(token, '/api/agent/claim')).data.job;
  const beat = (token) => bearer(token, '/api/agent/heartbeat', { info: {} });
  const cancel = (api, id) => api.post(`/api/jobs/${id}/cancel`);
  let agentA = null; let agentB = null;
  const caches = { A: path.join(root, 'cache-anna'), B: path.join(root, 'cache-ben') };
  const state = {};
  try {
    await test('PEOPLE', 'routing: a computer claims only its own person\'s videos; names match without regard to case; an owner cannot be faked from the request body; unnamed videos go to the server', async () => {
      const a = await redeem(anna, 'Anna synthetic'); const b = await redeem(ben, 'Ben synthetic');
      await beat(a.token); await beat(b.token);
      const ja = await make(anna, annaSrc);
      eq(ja.owner, 'Anna', 'the video belongs to Anna');
      const jb = await make(ben, benSrc);
      eq(jb.owner, 'Ben', 'the video belongs to Ben');
      await sleep(2500);
      eq((await anna.get(`/api/jobs/${ja.id}`)).data.state, 'queued', 'with Anna\'s computer online the server leaves Anna\'s video alone');
      const gotB = await claim(b.token);
      eq(gotB?.jobId, jb.id, 'Ben\'s computer gets Ben\'s video (and not Anna\'s, which was queued first)');
      assert(await claim(b.token) === null, 'Ben\'s computer is offered nothing else: Anna\'s video is not for it');
      const gotA = await claim(a.token);
      eq(gotA?.jobId, ja.id, 'Anna\'s computer gets Anna\'s video');
      await bearer(a.token, `/api/agent/jobs/${ja.id}/release`, { reason: 'test' }); await bearer(b.token, `/api/agent/jobs/${jb.id}/release`, { reason: 'test' });
      await cancel(anna, ja.id); await cancel(ben, jb.id);

      const upper = await make(as(G.base, '  ANNA '), annaSrc);
      eq(upper.owner, 'ANNA', 'the name is kept as typed (trimmed)');
      await beat(a.token);
      eq((await claim(a.token))?.jobId, upper.id, '"ANNA" and "Anna" are the same person');
      await bearer(a.token, `/api/agent/jobs/${upper.id}/release`, {}); await cancel(anna, upper.id);

      const spoof = await make(anna, annaSrc, { owner: 'Ben' });
      eq(spoof.owner, 'Anna', 'a client cannot name another owner in the request body');
      await cancel(anna, spoof.id);
      const dirty = await make(as(G.base, encodeURIComponent('<b>Zed</b>\n')), sharedSrc);
      assert(!/[<>\n]/.test(dirty.owner), `markup and line breaks are removed from names (${JSON.stringify(dirty.owner)})`);
      await cancel(anna, dirty.id);

      await beat(a.token); await beat(b.token);
      const unnamed = await make(nobody, sharedSrc);
      eq(unnamed.owner, '', 'a video made without a name has no owner');
      assert(await claim(a.token) === null && await claim(b.token) === null, 'named computers never take an unnamed video');
      const done = await finish(unnamed.id);
      eq(done.state, 'completed', `the server renders it (${done.error?.message})`);
      assert(!done.output?.agent, 'rendered by the server, not by anyone\'s computer');
      await anna.del(`/api/agents/${a.id}`); await ben.del(`/api/agents/${b.id}`);
      return 'own videos only, case-insensitive, no spoofing, unnamed -> server';
    });

    await test('PEOPLE', 'two real computers: Anna\'s video renders on Anna\'s, Ben\'s on Ben\'s, and neither computer ever downloads the other person\'s source video', async () => {
      const a = await redeem(anna, 'Anna PC'); const b = await redeem(ben, 'Ben PC');
      state.annaPc = a; state.benPc = b;
      agentA = startAgent({ url: G.base, token: a.token, name: 'Anna PC', cache: caches.A });
      agentB = startAgent({ url: G.base, token: b.token, name: 'Ben PC', cache: caches.B });
      await until(async () => { const la = (await anna.get('/api/agents')).data; const lb = (await ben.get('/api/agents')).data; return la.some((x) => x.name === 'Anna PC' && x.online) && lb.some((x) => x.name === 'Ben PC' && x.online); }, { timeoutMs: 120000, what: 'both computers online' });
      const ja = await make(anna, annaSrc); const jb = await make(ben, benSrc);
      const [ra, rb] = await Promise.all([finish(ja.id, anna), finish(jb.id, ben)]);
      eq(ra.state, 'completed', `Anna's video (${ra.error?.message})`);
      eq(rb.state, 'completed', `Ben's video (${rb.error?.message})`);
      eq(ra.output.agent, 'Anna PC', 'Anna\'s video was rendered on Anna\'s computer');
      eq(rb.output.agent, 'Ben PC', 'Ben\'s video was rendered on Ben\'s computer');
      const cacheHas = (dir, id) => fs.existsSync(dir) && fs.readdirSync(dir).includes(id);
      assert(cacheHas(caches.A, annaSrc.id) && !cacheHas(caches.A, benSrc.id), 'Anna\'s computer holds Anna\'s source video and not Ben\'s');
      assert(cacheHas(caches.B, benSrc.id) && !cacheHas(caches.B, annaSrc.id), 'Ben\'s computer holds Ben\'s source video and not Anna\'s');
      assert(!agentB.output().includes(ja.id.slice(0, 8)) && !agentA.output().includes(jb.id.slice(0, 8)), 'neither computer\'s log mentions the other person\'s video');
      return 'Anna -> Anna PC, Ben -> Ben PC, nothing crossed';
    });

    await test('PEOPLE', 'computers belong to their owner: the list shows the owner, only the owner can remove one, "my computers online" counts yours only, and a connection code needs a name', async () => {
      const list = (await ben.get('/api/agents')).data;
      assert(!list.some((x) => x.name === 'Anna PC'), 'Ben does not even see Anna\'s computer in his list');
      eq((await anna.get('/api/agents')).data.find((x) => x.name === 'Anna PC')?.owner, 'Anna', 'Anna sees hers, owned by her');
      const refused = await ben.del(`/api/agents/${state.annaPc.id}`);
      eq(refused.status, 403, 'Ben cannot remove Anna\'s computer');
      eq(refused.error?.code, 'NOT_YOUR_COMPUTER', 'with a clear reason');
      const pending = (await anna.post('/api/agents', { name: 'Anna later', pairing: true })).data;
      eq((await ben.del(`/api/agents/${pending.id}`)).status, 403, 'nor cancel her connection code');
      eq((await anna.del(`/api/agents/${pending.id}`)).status, 200, 'but Anna can');
      const sa = (await anna.get('/api/render-status')).data; const sb = (await ben.get('/api/render-status')).data; const sn = (await nobody.get('/api/render-status')).data;
      assert(sa.person === 'Anna' && sa.mine === 1 && sb.person === 'Ben' && sb.mine === 1 && sn.mine === 0, `mine: Anna ${sa.mine}, Ben ${sb.mine}, unnamed ${sn.mine}`);
      eq(sa.agentsOnline, 1, 'only your own computers are counted, not the whole team\'s');
      const noName = await nobody.post('/api/agents', { name: 'Anonymous PC', pairing: true });
      eq(noName.status, 400, 'a connection code needs a name');
      eq(noName.error?.code, 'PERSON_REQUIRED', 'with a clear reason');
      return 'owner shown, owner-only removal, counts per person, name required';
    });

    await test('PEOPLE', 'a CSV batch belongs to the person who started it: every row\'s video carries that name', async () => {
      const HEAD = 'template_id,template_version,challenge_number,video_url,hook_html,challenge_html,music_id,params.revealTime,params.shrinkPercent,params.challengeTop,overrides_json';
      const csv = `${HEAD}\nT02,1,P1,asset:${annaSrc.id},,First row,NONE,,,,\nT02,1,P2,asset:${annaSrc.id},,Second row,NONE,,,,\n`;
      const v = await anna.uploadBuffer('/api/batches/validate', Buffer.from(csv), 'rows.csv', {});
      assert(v.ok && v.data.rows.every((r) => r.ok), `batch validates: ${JSON.stringify(v.error || v.data?.rows?.map((r) => r.errors))}`);
      await anna.post('/api/batches/render', { batchId: v.data.id });
      const jobs = (await anna.get(`/api/jobs?batchId=${v.data.id}`)).data;
      eq(jobs.length, 2, 'both rows became videos');
      assert(jobs.every((j) => j.owner === 'Anna'), `every row belongs to Anna: ${jobs.map((j) => j.owner)}`);
      await anna.post(`/api/batches/${v.data.id}/cancel`);
      state.batchId = v.data.id;
      return '2 rows, both Anna\'s';
    });

    await test('PEOPLE', 'privacy: nobody else sees or uses your computers, videos, batches or source videos, on any route', async () => {
      const mine = await make(anna, annaSrc); // queued on Anna's computer
      await sleep(1000);
      // jobs
      eq((await ben.get(`/api/jobs/${mine.id}`)).status, 404, 'Ben cannot open Anna\'s video');
      eq((await nobody.get(`/api/jobs/${mine.id}`)).status, 404, 'nor can someone with no name');
      assert(!(await ben.get('/api/jobs?limit=500')).data.some((j) => j.id === mine.id), 'it is not in Ben\'s list');
      assert((await anna.get('/api/jobs?limit=500')).data.some((j) => j.id === mine.id), 'it is in Anna\'s list');
      for (const [m, p] of [['post', 'render'], ['post', 'cancel'], ['post', 'duplicate'], ['get', 'output']]) eq((await ben[m](`/api/jobs/${mine.id}/${p}`)).status, 404, `Ben cannot ${p} it`);
      // the queue figures only count your own work
      const count = (q) => q.waiting + q.running + q.remoteRunning;
      const qa = (await anna.get('/api/render-status')).data.queue; const qb = (await ben.get('/api/render-status')).data.queue;
      assert(count(qa) >= 1 && count(qb) === 0, `queue shows only your own work: Anna ${count(qa)}, Ben ${count(qb)}`);
      // source videos
      eq((await ben.get(`/api/assets/${annaSrc.id}`)).status, 404, 'Ben cannot open Anna\'s source video');
      eq((await ben.get(`/api/assets/${annaSrc.id}/content`, { raw: true })).status, 404, 'nor download it');
      eq((await ben.get(`/api/assets/${annaSrc.id}/proxy`, { raw: true })).status, 404, 'nor stream its preview');
      assert(!(await ben.get('/api/assets?kind=video')).data.some((a) => a.id === annaSrc.id), 'it is not in his video list');
      assert(!(await ben.get('/api/library/assets?limit=500')).data.items.some((a) => a.id === annaSrc.id), 'nor on the shared library page');
      eq((await ben.post('/api/jobs', { templateId: 'T02', sourceAssetId: annaSrc.id, inputs: INPUTS, params: { ctaDuration: 1 } })).status, 404, 'Ben cannot make a video from it');
      const again = await ben.upload('/api/assets', path.join(SAMPLES, 'short.mp4'), { kind: 'video', name: 'short.mp4', dedupe: 'true', license: 'generated' });
      assert(again.ok && again.data.meta.id !== annaSrc.id, 'uploading the same file gives Ben his own copy, not Anna\'s');
      // batches
      assert(!(await ben.get('/api/batches')).data.some((b) => b.id === state.batchId), 'Anna\'s batch is not in Ben\'s list');
      eq((await ben.get(`/api/batches/${state.batchId}`)).status, 404, 'Ben cannot open it');
      eq((await ben.post(`/api/batches/${state.batchId}/cancel`)).status, 404, 'nor cancel it');
      eq((await ben.post('/api/batches/render', { batchId: state.batchId })).status, 404, 'nor render it');
      assert((await anna.get('/api/batches')).data.some((b) => b.id === state.batchId), 'Anna still sees her own batch');
      assert((await anna.get(`/api/jobs/${mine.id}`)).ok, 'Anna can open her own video');
      await cancel(anna, mine.id);
      return 'jobs, queue, source videos and batches are all private to their owner';
    });

    await test('PEOPLE', 'if the owner\'s computer is off, the server renders their video (and the colleague\'s computer does not take it)', async () => {
      await agentA.stop();
      await until(async () => !(await anna.get('/api/agents')).data.find((x) => x.name === 'Anna PC')?.online, { timeoutMs: 30000, what: 'Anna\'s computer to count as offline' });
      const j = await make(anna, annaSrc);
      const done = await finish(j.id, anna);
      eq(done.state, 'completed', `rendered (${done.error?.message})`);
      assert(!done.output.agent, `rendered by the server, not by a computer (${done.output.agent})`);
      assert(!agentB.output().includes(j.id.slice(0, 8)), 'Ben\'s computer did not touch it');
      return 'server rendered it; Ben\'s computer left it alone';
    });

    await test('PEOPLE', 'in the browser: the first visit asks for your name before anything else, the name is shown and sent, and a colleague does not see your computer at all', async () => {
      const browser = await chromium.launch();
      try {
        const open = async (name) => {
          const ctx = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
          if (name) await ctx.addInitScript((n) => { try { localStorage.setItem('ss_person', n); } catch { /* sandboxed */ } }, name);
          const page = await ctx.newPage();
          await page.goto(G.base);
          return page;
        };
        const first = await open(null);
        await first.waitForSelector('#personModal', { timeout: 30000 });
        eq(await first.locator('#tplList .item').count(), 0, 'nothing loads before a name is given');
        await first.locator('#personModal button', { hasText: 'Continue' }).click();
        assert(await first.locator('#personModal').count() === 1, 'an empty name is refused');
        await first.locator('#personModal input').fill('Zoe');
        await first.locator('#personModal input').press('Enter');
        await first.waitForSelector('.ws:not(.hidden) #tplList .item', { timeout: 60000 });
        eq(await first.locator('#whoBtn').innerText(), 'You: Zoe', 'the header shows who you are');
        eq(await first.evaluate(() => localStorage.getItem('ss_person')), 'Zoe', 'the name is remembered in this browser');
        await first.locator('#rendBtn').click();
        await first.waitForSelector('#connectBtn');
        assert(/renders only videos made by "Zoe"/.test(await first.locator('.modal').innerText()), 'the panel says whose videos it renders');
        await first.locator('.modal summary').click();
        await first.locator('#nameIn').fill('Zoe laptop');
        await first.locator('#nameIn').press('Enter');
        await first.waitForSelector('.modal .tabs', { timeout: 15000 });
        const mine = (await new Api(G.base, { 'x-studio-person': 'Zoe' }).get('/api/agents')).data.find((x) => x.name === 'Zoe laptop');
        eq(mine?.owner, 'Zoe', 'the new computer belongs to Zoe');
        await first.locator('.modal button', { hasText: 'Done' }).click();
        const row = first.locator('.modal .card', { hasText: 'Zoe laptop' });
        await row.waitFor({ timeout: 15000 });
        assert(await row.locator('button', { hasText: 'Cancel' }).count() === 1, 'Zoe sees it as hers, with a Cancel button');
        const other = await open('Ben');
        await other.waitForSelector('.ws:not(.hidden) #tplList .item', { timeout: 60000 });
        await other.locator('#rendBtn').click();
        await other.waitForSelector('.modal h1', { timeout: 15000 });
        await sleep(1500);
        eq(await other.locator('.modal', { hasText: 'Zoe laptop' }).count(), 0, 'Ben does not see Zoe\'s computer at all');
        await nobody.del(`/api/agents/${mine.id}`, { headers: { 'x-studio-person': 'Zoe' } });
        return 'name asked first, shown, remembered; others cannot remove your computer';
      } finally { await browser.close(); }
    });
  } finally {
    await agentA?.stop(); await agentB?.stop();
    await G.stop();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }
  }
}
