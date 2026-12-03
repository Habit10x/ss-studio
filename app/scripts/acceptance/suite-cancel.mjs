// Cancelling always cancels, and a video never waits in silence for a computer that is online but not taking work.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SAMPLES, Api, startServer, assert, eq, sleep } from './harness.mjs';
import { until } from './suite-agent.mjs';

const INPUTS = { number: '001', hookHtml: '', challengeHtml: 'Cancel me' };

export async function cancel({ test }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-cancel-'));
  const S = await startServer({ dir: root, port: 3156, compPort: 3157, env: { RENDER_MODE: 'auto', AGENT_ONLINE_SECONDS: '8', AGENT_HOLD_SECONDS: '3' } });
  const api = new Api(S.base, { 'x-studio-person': 'Cleo' });
  const bearer = (token, p, body = {}) => fetch(`${S.base}${p}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  try {
    const up = await api.upload('/api/assets', path.join(SAMPLES, 'short.mp4'), { kind: 'video', name: 'short.mp4', dedupe: 'true', license: 'generated' });
    assert(up.ok, 'upload');
    const make = async () => { const c = await api.post('/api/jobs', { templateId: 'T02', sourceAssetId: up.data.meta.id, inputs: INPUTS, params: { ctaDuration: 1 } }); assert(c.ok, `create: ${c.error?.message}`); assert((await api.post(`/api/jobs/${c.data.id}/render`)).ok, 'render'); return c.data.id; };
    const job = async (id) => (await api.get(`/api/jobs/${id}`)).data;

    await test('CANCEL', 'cancelling a video the server is rendering marks it cancelled in the same answer, and the render stops without leaving a video', async () => {
      const id = await make();
      await until(async () => { const j = await job(id); return j.state === 'rendering' && j.progress?.phase === 'render' && j.progress.frame > 3; }, { timeoutMs: 120000, everyMs: 300, what: 'the render to be under way' });
      const r = await api.post(`/api/jobs/${id}/cancel`);
      eq(r.data.state, 'cancelled', 'the cancel answer already says cancelled (it used to say rendering until the loop noticed)');
      await sleep(2500);
      const j = await job(id);
      eq(j.state, 'cancelled', 'and it stays cancelled');
      assert(!j.output, 'no output was recorded');
      assert(!fs.readdirSync(path.join(S.root, 'out')).some((f) => f.includes(id.slice(0, 8))), 'no video file was left behind');
      return 'cancelled at once, nothing left';
    });

    await test('CANCEL', 'a video the server has lost track of (marked rendering or queued on disk, known to nothing in memory) can still be cancelled', async () => {
      const id = await make();
      const c = await api.post(`/api/jobs/${id}/cancel`); assert(c.ok, 'cancel the real one first so the file is quiet'); // frees the queue
      for (const state of ['rendering', 'queued']) {
        const file = path.join(S.dataDir, 'jobs', id, 'job.json');
        const j = JSON.parse(fs.readFileSync(file, 'utf8')); j.state = state; j.finishedAt = null; j.cancelRequested = false;
        fs.writeFileSync(file, JSON.stringify(j));
        const r = await api.post(`/api/jobs/${id}/cancel`);
        assert(r.ok, `cancel an orphaned ${state} job: ${r.error?.message}`);
        eq(r.data.state, 'cancelled', `an orphaned ${state} job is cancelled`);
      }
      return 'orphans are cancelled';
    });

    await test('CANCEL', 'a computer that is online but not asking for work is reported as holding (with its reason), and in auto mode the server renders the waiting video instead; one that keeps asking is not holding', async () => {
      const code = (await api.post('/api/agents', { name: 'Cleo laptop', pairing: true })).data;
      const paired = await (await fetch(`${S.base}/api/agent/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ secret: code.secret }) })).json();
      const token = paired.data.token;
      await bearer(token, '/api/agent/heartbeat', { info: { busy: 0, perf: 'paused: on battery power (set onlyWhenPluggedIn to false to render anyway)' } });
      const state = async () => (await api.get('/api/render-status')).data.agents.find((a) => a.name === 'Cleo laptop');
      eq((await state()).holding, false, 'just connected: not holding yet');
      const id = await make();
      // online, idle, and not asking for work: after the hold time it is holding, with the reason it gave
      await until(async () => (await state()).holding, { timeoutMs: 20000, everyMs: 500, what: 'the computer to count as holding' });
      eq((await state()).holdReason, 'on battery power (set onlyWhenPluggedIn to false to render anyway)', 'the reason it gave is passed on');
      // auto mode: the server takes the video instead of leaving it waiting for a computer that is not taking it
      await until(async () => (await job(id)).state !== 'queued', { timeoutMs: 30000, everyMs: 500, what: 'the server to take over the waiting video' });
      await api.post(`/api/jobs/${id}/cancel`);
      // asking for work (a claim) clears it
      await bearer(token, '/api/agent/claim');
      eq((await state()).holding, false, 'a computer that asks for work is not holding');
      return 'holding is detected, explained and does not block the video';
    });
  } finally {
    await S.stop();
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }); } catch { /* temp */ }
  }
}
