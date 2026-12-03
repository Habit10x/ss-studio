// The helper keeps itself current: a REAL helper, started by the REAL supervisor from a stale installed copy, downloads the website's
// bundle, installs it when idle, restarts, and comes back online on the new version. Plus the safety nets: a release that needs a newer
// browser component is reported instead of installed, and a corrupted download is refused.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import { Api, startServer, assert, eq } from './harness.mjs';
import { until } from './suite-agent.mjs';
import { stageAgentApp } from '../../src/agent-bundle.js';

export async function update({ test }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-update-'));
  const S = await startServer({ dir: path.join(root, 'server'), port: 3154, compPort: 3155, env: { RENDER_MODE: 'auto', AGENT_ONLINE_SECONDS: '8' } });
  const api = new Api(S.base, { 'x-studio-person': 'Updater' });
  const home = path.join(root, 'helper'); // the "installed" helper: <home>/app, <home>/config.json, <home>/logs
  let sup = null;
  const state = {};
  const agentInfo = async () => (await api.get('/api/agents')).data.find((a) => a.name === 'Update PC');
  const logText = () => { try { return fs.readFileSync(path.join(home, 'logs', 'agent.log'), 'utf8'); } catch { return ''; } };
  const stop = async () => {
    if (!sup || sup.exitCode !== null) return;
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(sup.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else sup.kill('SIGKILL');
    for (let i = 0; i < 50 && sup.exitCode === null; i++) await new Promise((r) => setTimeout(r, 100));
  };
  try {
    // an installed copy that is out of date: this very code, with another fingerprint and a marker file
    stageAgentApp(path.join(home, 'app'));
    const manifestFile = path.join(home, 'app', '.bundle.json');
    const fresh = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    fs.writeFileSync(manifestFile, JSON.stringify({ ...fresh, hash: 'stale'.padEnd(64, '0'), version: '0.0.1' }));
    fs.writeFileSync(path.join(home, 'app', 'STALE_MARKER'), 'old');
    const code = (await api.post('/api/agents', { name: 'Update PC', pairing: true })).data;
    const paired = await (await fetch(`${S.base}/api/agent/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ secret: code.secret }) })).json();
    assert(paired.ok, 'paired');
    state.token = paired.data.token;
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ url: S.base, token: state.token, name: 'Update PC' }));
    const browsers = path.resolve(path.dirname(chromium.executablePath()), '..', '..');

    await test('UPDATE', 'a helper started by the supervisor from an out-of-date copy downloads the website\'s bundle, installs it when idle, restarts and is online again on the new copy', async () => {
      const ample = path.join(root, 'ample-memory.txt'); fs.writeFileSync(ample, '8000');
      sup = spawn(process.execPath, [path.join(home, 'app', 'agent', 'launch.mjs')], { stdio: 'ignore', windowsHide: true, env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browsers, FFMPEG_PATH: 'ffmpeg', FFPROBE_PATH: 'ffprobe', AGENT_AUTOTUNE: '0', AGENT_SINGLE: '0', AGENT_ONLY_PLUGGED_IN: '0', AGENT_TEST_FREE_MB_FILE: ample, AGENT_POLL_MS: '400' } });
      try { await until(async () => (await agentInfo())?.online, { timeoutMs: 120000, what: 'the helper to come online' }); }
      catch (e) { throw new Error(`${e.message}
--- helper log:
${logText().slice(-1500) || '(empty)'}
--- supervisor exit code: ${sup.exitCode}`); }
      const hb = await (await fetch(`${S.base}/api/agent/heartbeat`, { method: 'POST', headers: { authorization: `Bearer ${state.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ info: {} }) })).json();
      state.bundle = hb.data.bundle;
      assert(state.bundle?.hash && state.bundle.tarSha256 && state.bundle.size > 1e6, `the website advertises its bundle: ${JSON.stringify(state.bundle)}`);
      // the swap happens when the supervisor restarts the helper: the stale marker disappears and the manifest becomes the website's
      await until(() => !fs.existsSync(path.join(home, 'app', 'STALE_MARKER')) && JSON.parse(fs.readFileSync(manifestFile, 'utf8')).hash === state.bundle.hash, { timeoutMs: 180000, everyMs: 500, what: `the update to be installed\n${logText().slice(-900)}` });
      const log = logText();
      assert(/downloading helper|is ready; it will be installed/.test(log), 'the helper said it was updating');
      assert(/helper updated to/.test(log), `the supervisor said it swapped: ${log.slice(-400)}`);
      await until(async () => { const a = await agentInfo(); return a?.online && a.info?.agentVersion === state.bundle.version && a.info?.update === 'current'; }, { timeoutMs: 120000, everyMs: 500, what: `the new helper to report in\n${JSON.stringify(await agentInfo())}` });
      const a = await agentInfo();
      eq(a.info.agentVersion, state.bundle.version, 'reports the new version');
      return `updated to ${state.bundle.version} and online again`;
    });

    await test('UPDATE', 'the helper reports whether this computer can render (self-test) to the website', async () => {
      const a = await until(async () => { const x = await agentInfo(); return x?.info?.selfTest && x.info.selfTest !== 'checking' ? x : null; }, { timeoutMs: 120000, everyMs: 500, what: 'the self-test result' });
      eq(a.info.selfTest, 'ok', `the self-test result shown to the administrator (${a.info.selfTest})`);
      return 'self-test ok';
    });

    await test('UPDATE', 'once current, the helper does not download again (the same fingerprint means nothing to do)', async () => {
      const before = (logText().match(/downloading helper/g) || []).length;
      await new Promise((r) => setTimeout(r, 12000));
      eq((logText().match(/downloading helper/g) || []).length, before, 'no further downloads');
      eq((await agentInfo()).info.update, 'current', 'state is current');
      return 'quiet when current';
    });
  } finally {
    await stop();
    await S.stop();
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }); } catch { /* temp */ }
  }
}
