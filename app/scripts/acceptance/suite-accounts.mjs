// Employee accounts: a username and password each, sessions that belong to one person, administrators who manage people and their
// computers, and videos that wait for the owner's own computer. Starts its own server with an administrator named by the environment.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SAMPLES, Api, startServer, assert, eq, sleep } from './harness.mjs';

const ADMIN = { username: 'boss', password: 'boss-pass-123' };
const INPUTS = { number: '001', hookHtml: '', challengeHtml: 'My own video' };

export async function accounts({ test }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-accounts-'));
  const S = await startServer({ dir: root, port: 3150, compPort: 3151, env: { RENDER_MODE: 'agent', STUDIO_ADMIN_USER: ADMIN.username, STUDIO_ADMIN_PASSWORD: ADMIN.password, AGENT_ONLINE_SECONDS: '6' } });
  const anon = new Api(S.base);
  const signIn = async (username, password) => {
    const r = await anon.post('/api/auth/login', { username, password });
    const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
    return { r, cookie, api: new Api(S.base, cookie ? { cookie } : {}) };
  };
  const bearer = (token, p, body = {}) => fetch(`${S.base}${p}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const redeem = async (api, name) => {
    const c = (await api.post('/api/agents', { name, pairing: true })).data;
    const r = await (await fetch(`${S.base}/api/agent/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ secret: c.secret }) })).json();
    assert(r.ok, `pair: ${JSON.stringify(r)}`);
    return { token: r.data.token, id: r.data.agentId };
  };
  const S_ = {};
  try {
    await test('ACCOUNTS', 'with accounts on, nothing opens without a login; a wrong password and an unknown username give the same answer; the right login sets an HttpOnly cookie and says who you are', async () => {
      eq((await anon.get('/api/templates')).status, 401, 'the API is closed');
      const st = (await anon.get('/api/auth/status')).data;
      assert(st.enabled && st.mode === 'users' && !st.authenticated && !st.user, `status: ${JSON.stringify(st)}`);
      const wrong = await signIn(ADMIN.username, 'not the password');
      const unknown = await signIn('nobody-here', 'whatever123');
      assert(wrong.r.status === 401 && unknown.r.status === 401 && wrong.r.error.code === 'BAD_LOGIN' && wrong.r.error.message === unknown.r.error.message, 'same refusal for both');
      assert(!wrong.cookie && !unknown.cookie, 'no cookie on failure');
      const ok = await signIn('  BOSS ', ADMIN.password);
      assert(ok.r.ok && ok.cookie.startsWith('ss_session=') && /HttpOnly/i.test(ok.r.headers.get('set-cookie')), 'cookie');
      assert(!ok.r.json.data.user.passHash && ok.r.data.user.username === 'boss' && ok.r.data.user.role === 'admin', 'who you are, without any secret');
      S_.admin = ok.api;
      assert(!JSON.stringify(fs.readFileSync(path.join(S.dataDir, 'users.json'), 'utf8')).includes(ADMIN.password), 'the password is not stored in plain text');
      return 'closed, uniform refusal, cookie, hash only';
    });

    await test('ACCOUNTS', 'the administrator adds employees; an employee cannot manage anyone; short passwords and duplicate usernames are refused', async () => {
      const a = await S_.admin.post('/api/users', { username: 'Anna', displayName: 'Anna Lee', password: 'anna-pass-1', role: 'employee' });
      assert(a.status === 201 && a.data.username === 'anna' && a.data.displayName === 'Anna Lee', `create anna: ${JSON.stringify(a.error)}`);
      assert((await S_.admin.post('/api/users', { username: 'ben', displayName: 'Ben', password: 'ben-pass-12' })).ok, 'create ben');
      eq((await S_.admin.post('/api/users', { username: 'anna', password: 'another-pass' })).error?.code, 'USERNAME_TAKEN', 'duplicate');
      eq((await S_.admin.post('/api/users', { username: 'cy', password: 'short' })).error?.code, 'WEAK_PASSWORD', 'short password');
      eq((await S_.admin.post('/api/users', { username: 'Bad Name!', password: 'long-enough-1' })).error?.code, 'BAD_USERNAME', 'bad username');
      S_.anna = await signIn('anna', 'anna-pass-1'); S_.ben = await signIn('ben', 'ben-pass-12');
      assert(S_.anna.r.ok && S_.ben.r.ok, 'employees can log in');
      assert(S_.anna.r.data.user.mustChangePassword === true, 'a first password must be replaced');
      assert((await S_.admin.get('/api/auth/status')).data.user.mustChangePassword === false, 'the administrator from the environment is not forced');
      // until they choose their own password nothing but the password change works
      const blocked = await S_.anna.api.get('/api/jobs');
      assert(blocked.status === 403 && blocked.error.code === 'PASSWORD_CHANGE_REQUIRED', `the first password only opens the password change: ${blocked.status} ${blocked.error?.code}`);
      eq((await S_.anna.api.get('/api/auth/status')).data.user.mustChangePassword, true, 'status still answers and says so');
      eq((await S_.anna.api.post('/api/auth/password', { current: 'anna-pass-1', next: 'anna-pass-1' })).error?.code, 'SAME_PASSWORD', 'the new password must differ');
      for (const [who, first, own] of [['anna', 'anna-pass-1', 'anna-own-pass'], ['ben', 'ben-pass-12', 'ben-own-pass']]) {
        const r = await S_[who].api.post('/api/auth/password', { current: first, next: own });
        assert(r.ok, `${who} chooses a password: ${r.error?.message}`);
        S_[who].api = new Api(S.base, { cookie: (r.headers.get('set-cookie') || '').split(';')[0] });
        eq((await S_[who].api.get('/api/jobs')).status, 200, `${who} can use the Studio now`);
      }
      assert((await S_.admin.get('/api/users')).data.find((u) => u.username === 'anna').lastLoginAt, 'the administrator sees when they last logged in');
      eq((await S_.anna.api.get('/api/users')).error?.code, 'ADMIN_ONLY', 'an employee cannot list the team');
      eq((await S_.anna.api.post('/api/users', { username: 'evil', password: 'evil-pass-123' })).status, 403, 'an employee cannot add people');
      eq((await S_.anna.api.put('/api/users/ben', { disabled: true })).status, 403, 'an employee cannot disable anyone');
      const list = (await S_.admin.get('/api/users')).data;
      assert(['anna', 'ben', 'boss'].every((n) => list.some((u) => u.username === n)) && list.every((u) => !('passHash' in u)), 'the team list');
      return 'admin-only management';
    });

    await test('ACCOUNTS', 'who you are comes only from the login: another employee\'s name in a header or in the address changes nothing, and their videos, uploads and outputs stay hidden', async () => {
      const up = await S_.anna.api.upload('/api/assets', path.join(SAMPLES, 'short.mp4'), { kind: 'video', name: 'short.mp4', dedupe: 'true', license: 'generated' });
      assert(up.ok, `upload: ${up.error?.message}`);
      S_.annaSrc = up.data.meta;
      eq(S_.annaSrc.owner, 'anna', 'the upload belongs to anna');
      const c = await S_.anna.api.post('/api/jobs', { templateId: 'T02', sourceAssetId: S_.annaSrc.id, inputs: INPUTS, params: { ctaDuration: 1 }, owner: 'ben' });
      assert(c.ok, `job: ${c.error?.message}`);
      eq(c.data.owner, 'anna', 'an owner named in the request body is ignored');
      S_.job = c.data;
      assert((await S_.anna.api.post(`/api/jobs/${S_.job.id}/render`)).ok, 'queued for rendering');
      const spoofs = [{ headers: { 'x-studio-person': 'anna' } }, {}];
      for (const o of spoofs) {
        const j = await S_.ben.api.get(`/api/jobs/${S_.job.id}`, o);
        eq(j.status, 404, 'ben cannot open anna\'s job');
        eq((await S_.ben.api.get(`/api/jobs/${S_.job.id}/output?person=anna`, o)).status, 404, 'nor its output, even with her name in the address');
      }
      assert(!(await S_.ben.api.get('/api/jobs', { headers: { 'x-studio-person': 'anna' } })).data.some((x) => x.id === S_.job.id), 'not in ben\'s list');
      assert(!(await S_.ben.api.get('/api/assets?kind=video', { headers: { 'x-studio-person': 'anna' } })).data.some((a) => a.id === S_.annaSrc.id), 'anna\'s source video is not in ben\'s library');
      eq((await S_.ben.api.post('/api/jobs', { templateId: 'T02', sourceAssetId: S_.annaSrc.id, inputs: INPUTS })).status, 404, 'ben cannot use anna\'s source video');
      return 'header, query and body cannot impersonate';
    });

    await test('ACCOUNTS', 'a video waits for its owner\'s own computer (the server does not render it); a computer connected while logged in belongs to that person with no name typed, and only it takes the video', async () => {
      await sleep(2500);
      const waiting = (await S_.anna.api.get(`/api/jobs/${S_.job.id}`)).data;
      eq(waiting.state, 'queued', 'still queued: nobody of hers is online, and the server is not allowed to render it');
      const rs = (await S_.anna.api.get('/api/render-status')).data;
      assert(rs.mode === 'agent' && rs.mine === 0 && rs.person === 'anna', `render status: ${JSON.stringify({ mode: rs.mode, mine: rs.mine, person: rs.person })}`);
      const b = await redeem(S_.ben.api, 'Ben laptop'); const a = await redeem(S_.anna.api, 'Anna laptop');
      const mine = async (api, id) => (await api.get('/api/agents')).data.find((x) => x.id === id);
      eq((await mine(S_.anna.api, a.id))?.owner, 'anna', 'anna\'s computer is anna\'s, with no name typed');
      eq((await mine(S_.ben.api, b.id))?.owner, 'ben', 'ben\'s computer is ben\'s');
      assert(!(await mine(S_.ben.api, a.id)) && !(await mine(S_.anna.api, b.id)), 'neither sees the other\'s computer');
      S_.aToken = a.token; S_.bToken = b.token;
      await bearer(b.token, '/api/agent/heartbeat', { info: {} }); await bearer(a.token, '/api/agent/heartbeat', { info: {} });
      const bc = await (await bearer(b.token, '/api/agent/claim')).json();
      assert(!bc.data?.job, 'ben\'s computer is offered nothing');
      const ac = await (await bearer(a.token, '/api/agent/claim')).json();
      eq(ac.data?.job?.jobId, S_.job.id, 'anna\'s computer takes anna\'s video');
      assert((await S_.admin.get('/api/users')).data.find((u) => u.username === 'anna').computers === 1, 'the administrator sees one computer for anna');
      const verdict = async (n) => (await S_.admin.get('/api/users')).data.find((u) => u.username === n).readiness;
      eq((await verdict('anna')).level, 'ok', 'a connected, online computer is ready');
      await bearer(a.token, '/api/agent/heartbeat', { info: { agentVersion: '1.5.0', selfTest: 'failed: browser draws a frame' } });
      const broken = await verdict('anna');
      assert(broken.level === 'bad' && /cannot render: browser draws a frame/.test(broken.text), `a broken computer is flagged: ${JSON.stringify(broken)}`);
      await bearer(a.token, '/api/agent/heartbeat', { info: { agentVersion: '1.5.0', selfTest: 'ok', update: 'blocked: needs a newer browser component' } });
      assert((await verdict('anna')).level === 'warn' && /reinstalled/.test((await verdict('anna')).text), 'a helper that cannot update is flagged');
      await bearer(a.token, '/api/agent/heartbeat', { info: { agentVersion: '1.5.0', selfTest: 'ok', update: 'current' } });
      eq((await verdict('anna')).level, 'ok', 'and ready again once it is fine');
      return 'waits, then only the owner\'s computer takes it';
    });

    await test('ACCOUNTS', 'changing your password signs out your other sessions and keeps this one; the old password stops working; an administrator\'s reset signs the person out everywhere', async () => {
      const second = await signIn('anna', 'anna-own-pass');
      eq((await second.api.get('/api/jobs')).status, 200, 'second session works');
      eq((await S_.anna.api.post('/api/auth/password', { current: 'wrong-current', next: 'new-pass-1234' })).error?.code, 'BAD_PASSWORD', 'the current password is checked');
      const ch = await S_.anna.api.post('/api/auth/password', { current: 'anna-own-pass', next: 'anna-pass-2' });
      assert(ch.ok, `change: ${ch.error?.message}`);
      const fresh = (ch.headers.get('set-cookie') || '').split(';')[0];
      assert(fresh.startsWith('ss_session='), 'a fresh cookie for this session');
      S_.anna.api = new Api(S.base, { cookie: fresh });
      eq((await second.api.get('/api/jobs')).status, 401, 'the other session was signed out');
      eq((await S_.anna.api.get('/api/jobs')).status, 200, 'this session continues');
      eq((await signIn('anna', 'anna-own-pass')).r.status, 401, 'the old password no longer works');
      assert((await signIn('anna', 'anna-pass-2')).r.ok, 'the new one does');
      const reset = await S_.admin.put('/api/users/anna', { password: 'reset-by-boss-1' });
      assert(reset.ok, 'admin reset');
      eq((await S_.anna.api.get('/api/jobs')).status, 401, 'signed out everywhere after a reset');
      S_.anna = await signIn('anna', 'reset-by-boss-1'); assert(S_.anna.r.ok, 'logs in with the reset password');
      eq((await S_.anna.api.get('/api/jobs')).error?.code, 'PASSWORD_CHANGE_REQUIRED', "a reset by the administrator is only a first password again");
      return 'epochs end old sessions';
    });

    await test('ACCOUNTS', 'disabling an employee signs them out at once, removes their connected computers and refuses their login; enabling restores the login; an administrator cannot lock themselves or the last administrator out', async () => {
      eq((await S_.admin.put('/api/users/boss', { disabled: true })).error?.code, 'NOT_YOURSELF', 'not yourself');
      eq((await S_.admin.put('/api/users/boss', { role: 'employee' })).error?.code, 'NOT_YOURSELF', 'no self-demotion');
      const d = await S_.admin.put('/api/users/anna', { disabled: true });
      assert(d.ok && d.data.disabled === true, 'disabled');
      eq((await S_.anna.api.get('/api/jobs')).status, 401, 'her session stopped working at once');
      eq((await signIn('anna', 'reset-by-boss-1')).r.status, 401, 'login refused');
      eq((await bearer(S_.aToken, '/api/agent/claim')).status, 401, 'her computer was removed with her account');
      assert((await S_.admin.get('/api/users')).data.find((u) => u.username === 'anna').computers === 0, 'no computers left');
      assert((await S_.admin.put('/api/users/anna', { disabled: false })).ok, 'enabled again');
      assert((await signIn('anna', 'reset-by-boss-1')).r.ok, 'can log in again');
      assert((await S_.admin.put('/api/users/ben', { role: 'admin' })).ok, 'ben made an administrator');
      const second = (await signIn('ben', 'ben-own-pass'));
      eq((await second.api.put('/api/users/boss', { disabled: true })).data?.disabled, true, 'another administrator can disable boss');
      eq((await second.api.put('/api/users/ben', { role: 'employee' })).error?.code, 'NOT_YOURSELF', 'ben cannot demote himself');
      return 'disable, enable, guards';
    });

    await test('ACCOUNTS', 'repeated wrong passwords lock logins for a while, even with the right password, and say how long', async () => {
      for (let i = 0; i < 6; i++) await signIn('ben', `wrong-guess-${i}`);
      const locked = await signIn('ben', 'ben-own-pass');
      eq(locked.r.status, 429, 'locked after repeated failures');
      assert(Number(locked.r.headers.get('retry-after')) > 0, 'Retry-After tells how long');
      return 'lockout';
    });
  } finally {
    await S.stop();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }
  }
}
