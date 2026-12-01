// Windows installer end-to-end (opt-in: needs dist/SpeakSharp-Render-Setup.exe, built with `npm run installer`).
//   node scripts/acceptance/run.mjs --suites=installer
// Runs the REAL installer silently into a temp folder against a throwaway Studio, then checks that the helper comes online,
// renders a real video, survives an upgrade, stops cleanly, and that uninstalling leaves nothing behind.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { APP, SAMPLES, Api, startServer, assert, eq, sleep } from './harness.mjs';
import { ffprobeJson } from './lib.mjs';
import { encodeCode } from '../../public/connection-code.js';

// the TEST installer: its own identity and names, so this suite can never touch a real installation (`npm run installer:test`)
const EXE = path.join(APP, 'dist', 'SpeakSharp-Render-Test-Setup.exe');
const PROC = 'speaksharp-render-test.exe';
const RUN_VALUE = 'SpeakSharp Render (test)';
const until = async (fn, { timeoutMs = 60000, everyMs = 300, what = 'condition' } = {}) => { const end = Date.now() + timeoutMs; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(everyMs); } };
const procs = () => (spawnSync('tasklist', ['/FI', `IMAGENAME eq ${PROC}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' }).stdout || '').split('\n').filter((l) => l.includes(PROC)).length;
const ps = (cmd) => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8' }).stdout || '';
// every process (helper, browser, FFmpeg) whose command line mentions the install folder
const leftovers = (dir) => Number(ps(`@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like '*${dir.replaceAll("'", "''")}*' }).Count`).trim()) || 0;
const helperCopies = (dir) => Number(ps(`@(Get-CimInstance Win32_Process -Filter "Name='${PROC}'" | Where-Object { $_.CommandLine -like '*launch.mjs*' -and $_.ExecutablePath -like '*${dir.replaceAll("'", "''")}*' }).Count`).trim()) || 0;
const runKey = () => spawnSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', RUN_VALUE], { encoding: 'utf8' }).status === 0;

// waits for the uninstaller (it hands over to a copy of itself and returns at once) to delete the folder; says what is left if it does not
const gone = async (dir, what) => {
  try { await until(() => !fs.existsSync(dir), { timeoutMs: 240000, everyMs: 1000, what }); } catch (e) {
    const left = fs.existsSync(dir) ? fs.readdirSync(dir).slice(0, 12).join(', ') : '';
    throw new Error(`${e.message}; still there: ${left}; helper processes: ${procs()}; processes from the folder: ${leftovers(dir)}`);
  }
};
export async function installer({ test, notDone }) {
  if (process.platform !== 'win32') return notDone('INSTALL', 'Windows installer end-to-end', 'Windows only');
  if (!fs.existsSync(EXE)) return notDone('INSTALL', 'Windows installer end-to-end', 'dist/SpeakSharp-Render-Test-Setup.exe is not built (npm run installer:test)');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-installer-'));
  const target = path.join(root, 'SpeakSharp Render');
  const S = await startServer({ dir: path.join(root, 'S'), port: 3196, compPort: 3197, env: { RENDER_MODE: 'agent', AGENT_LEASE_SECONDS: '15', AGENT_ONLINE_SECONDS: '12' } });
  const web = new Api(S.base);
  const owner = new Api(S.base, { 'x-studio-person': 'Installer test' }); // the helper is connected under this name, so it renders this person's videos
  const newCode = async (name) => { const c = (await web.post('/api/agents', { name, pairing: true }, { headers: { 'x-studio-person': 'Installer test' } })).data; return encodeCode({ url: S.base, secret: c.secret, name: c.name, id: c.id }); };
  // the helper inherits this environment: ample memory, and render even when this laptop is on battery
  const memFile = path.join(root, 'free-mb.txt');
  fs.writeFileSync(memFile, '8000');
  const ENV = { ...process.env, AGENT_ONLY_PLUGGED_IN: '0', AGENT_TEST_FREE_MB_FILE: memFile };
  const install = (code, extra = []) => spawnSync(EXE, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', `/DIR=${target}`, '/MERGETASKS=!startup', ...(code ? [`/CODE=${code}`] : []), ...extra], { encoding: 'utf8', env: ENV });
  const online = async (name) => (await owner.get('/api/render-status')).data.agents.some((a) => a.name === name && a.online);
  const sh = (await web.upload('/api/assets', path.join(SAMPLES, 'short.mp4'), { kind: 'video', name: 'short.mp4', dedupe: 'true', license: 'generated' })).data.meta;
  const mkJob = async () => { const c = await owner.post('/api/jobs', { templateId: 'T02', sourceAssetId: sh.id, inputs: { number: '001', hookHtml: '', challengeHtml: 'Rendered by the installed helper' }, params: { ctaDuration: 1 } }); const r = await owner.post(`/api/jobs/${c.data.id}/render`); assert(r.ok, 'queue'); return c.data.id; };
  try {
    await test('INSTALL', 'silent install: files are placed, no administrator rights, the helper starts and connects with the code', async () => {
      const r = install(await newCode('Installed Windows PC'));
      eq(r.status, 0, `installer exit code (${r.stderr})`);
      for (const p of ['bin/speaksharp-render-test.exe', 'bin/ffmpeg.exe', 'bin/ffprobe.exe', 'app/agent/launch.mjs', 'app/node_modules/playwright-core', 'config.json', 'start-helper.vbs', 'stop-helper.cmd', 'NOTICES.txt', 'unins000.exe']) assert(fs.existsSync(path.join(target, p)), `installed ${p}`);
      assert(fs.readdirSync(path.join(target, 'browsers')).some((d) => /chromium_headless_shell/.test(d)), 'the browser is installed');
      assert(!fs.existsSync(path.join(target, 'pairing.txt')), 'the code file was deleted');
      const cfg = JSON.parse(fs.readFileSync(path.join(target, 'config.json'), 'utf8'));
      assert(cfg.token?.startsWith('ssa_') && cfg.name === 'Installed Windows PC', 'config.json holds the permanent connection');
      assert(!runKey(), 'start-up entry not created when the task is declined');
      const size = (function walk(d) { let n = 0; for (const e of fs.readdirSync(d, { withFileTypes: true })) n += e.isDirectory() ? walk(path.join(d, e.name)) : fs.statSync(path.join(d, e.name)).size; return n; })(target);
      await until(() => online('Installed Windows PC'), { timeoutMs: 120000, what: 'the installed helper to appear online' });
      assert(procs() >= 1, 'the helper process is running (speaksharp-render.exe)');
      return `online; ${(size / 1e6).toFixed(0)} MB on disk`;
    });

    await test('INSTALL', 'the installed helper renders a real video (1080x1920, 30 fps, H.264/AAC) and reports it to the Studio', async () => {
      const id = await mkJob();
      const j = await until(async () => { const x = (await web.get(`/api/jobs/${id}`)).data; return ['completed', 'failed', 'cancelled'].includes(x.state) ? x : null; }, { timeoutMs: 300000, everyMs: 500, what: 'the installed helper to render' });
      eq(j.state, 'completed', `state (${j.error?.message})`);
      eq(j.output.agent, 'Installed Windows PC', 'rendered by the installed helper');
      const f = path.join(root, 'out.mp4');
      fs.writeFileSync(f, (await web.get(`/api/jobs/${id}/output`, { raw: true })).buffer);
      const p = ffprobeJson(f);
      const v = p.streams.find((s) => s.codec_type === 'video'); const a = p.streams.find((s) => s.codec_type === 'audio');
      assert(v.width === 1080 && v.height === 1920 && v.avg_frame_rate === '30/1' && v.codec_name === 'h264' && v.pix_fmt === 'yuv420p' && a.codec_name === 'aac', 'format');
      assert(Math.abs(Number(p.format.duration) - 3) <= 1 / 30 + 1e-3, `duration ${p.format.duration}`);
      assert(fs.existsSync(path.join(target, 'logs', 'agent.log')), 'the helper wrote its log');
      return `${j.output.filename}, ${(j.output.renderMs / 1000).toFixed(1)}s`;
    });

    await test('INSTALL', 'Stop ends the helper and everything it started (browser, FFmpeg); starting it again twice runs only one copy', async () => {
      spawnSync(`"${path.join(target, 'stop-helper.cmd')}"`, { shell: true, encoding: 'utf8' }); // the folder name has a space
      await until(() => procs() === 0, { timeoutMs: 20000, what: 'all speaksharp-render.exe to end' });
      eq(leftovers(target), 0, 'no browser, FFmpeg or helper process of this install is left');
      for (let i = 0; i < 2; i++) spawn('wscript.exe', [path.join(target, 'start-helper.vbs')], { stdio: 'ignore', windowsHide: true, detached: true, env: ENV }).unref();
      await until(() => online('Installed Windows PC'), { timeoutMs: 120000, what: 'the helper to come back' });
      await sleep(4000);
      eq(helperCopies(target), 1, 'exactly one helper process after starting it twice');
      return 'stopped, restarted, one copy';
    });

    await test('INSTALL', 'upgrade: installing over the top keeps the connection and settings, replaces the program, and the helper comes back', async () => {
      const before = JSON.parse(fs.readFileSync(path.join(target, 'config.json'), 'utf8'));
      fs.writeFileSync(path.join(target, 'app', 'STALE_FILE.txt'), 'left over from an old version');
      const r = install('');
      eq(r.status, 0, `installer exit code (${r.stderr})`);
      const after = JSON.parse(fs.readFileSync(path.join(target, 'config.json'), 'utf8'));
      eq(after.token, before.token, 'the same connection is kept');
      assert(!fs.existsSync(path.join(target, 'app', 'STALE_FILE.txt')), 'old program files were replaced');
      await until(() => online('Installed Windows PC'), { timeoutMs: 120000, what: 'the helper after the upgrade' });
      return 'connection kept, files replaced, online again';
    });

    await test('INSTALL', 'a bad connection code does not install a broken helper silently: the installer reports it and the message tells how to fix it', async () => {
      const other = path.join(root, 'Other');
      const r = spawnSync(EXE, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', `/DIR=${other}`, '/MERGETASKS=!startup', '/CODE=ssc1.this-is-not-a-real-code-at-all-0000000000', `/LOG=${path.join(root, 'bad.log')}`], { encoding: 'utf8', env: ENV });
      assert(!fs.existsSync(path.join(other, 'config.json')), 'no connection was saved');
      assert(/could not connect/i.test(fs.readFileSync(path.join(root, 'bad.log'), 'utf8')), 'the installer log explains why');
      spawnSync(path.join(other, 'unins000.exe'), ['/VERYSILENT', '/SUPPRESSMSGBOXES'], { encoding: 'utf8' });
      await sleep(1500);
      void r;
      return 'reported, nothing saved';
    });

    await test('INSTALL', 'uninstall: the helper stops, the computer disappears from the Studio, and no file, process or start-up entry is left', async () => {
      const listedBefore = (await web.get('/api/agents')).data.some((a) => a.name === 'Installed Windows PC');
      assert(listedBefore, 'listed before');
      const r = spawnSync(path.join(target, 'unins000.exe'), ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'], { encoding: 'utf8' });
      eq(r.status, 0, 'uninstaller exit code');
      await gone(target, 'the folder to be removed');
      eq(procs(), 0, 'no helper process is left');
      eq(leftovers(target), 0, 'no browser or FFmpeg process is left');
      assert(!runKey(), 'no start-up entry');
      assert(!(await web.get('/api/agents')).data.some((a) => a.name === 'Installed Windows PC'), 'the Studio no longer lists the computer');
      return 'folder, processes, start-up entry and Studio entry all gone';
    });

    await test('INSTALL', 'installing with the start-up task creates the sign-in entry, and uninstalling removes it', async () => {
      const r = spawnSync(EXE, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', `/DIR=${target}`, `/CODE=${await newCode('Startup PC')}`], { encoding: 'utf8', env: ENV });
      eq(r.status, 0, 'installs with the default tasks');
      assert(runKey(), 'start-up entry present');
      await until(() => online('Startup PC'), { timeoutMs: 120000, what: 'Startup PC online' });
      spawnSync(path.join(target, 'unins000.exe'), ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'], { encoding: 'utf8' });
      await gone(target, 'folder removed');
      assert(!runKey(), 'start-up entry removed');
      eq(procs(), 0, 'no process left');
      return 'entry created and removed';
    });
  } finally {
    spawnSync('taskkill', ['/F', '/T', '/IM', PROC], { stdio: 'ignore' });
    await S.stop();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }
  }
}
