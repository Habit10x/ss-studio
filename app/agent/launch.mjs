// Entry point of the INSTALLED helper (the installer, the Start menu and the Mac LaunchAgent run this one). It finds everything
// relative to its own location, so the helper works from wherever it was installed, and it supervises the agent:
//   <install folder>\bin\speaksharp-render.exe <install folder>\app\agent\launch.mjs [--tune]
// The agent runs as a child process. When it has an update staged it exits with code 75; this supervisor then replaces the app
// folder with the new copy and starts it again, and puts the old copy back if the new one does not stay up (see updater.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RESTART_FOR_UPDATE, SETTLE_MS, updateReady, swapIn, pendingUpdate, settle, rollback } from './updater.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const exe = process.platform === 'win32' ? '.exe' : '';
const setDefault = (k, v) => { if (!process.env[k]) process.env[k] = v; };
fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
const logFile = path.join(root, 'logs', 'agent.log');
const say = (m) => { try { fs.appendFileSync(logFile, `${new Date().toISOString()}  ${m}\n`); } catch { /* the log is a convenience */ } console.log(m); };

if (!fs.existsSync(path.join(root, 'config.json'))) {
  const msg = 'This computer is not connected to a Studio yet. Use "Change connection code" in the Start menu (or run the installer again) and paste the code from the website.';
  say(msg);
  process.exit(2);
}
setDefault('PLAYWRIGHT_BROWSERS_PATH', path.join(root, 'browsers'));
setDefault('FFMPEG_PATH', path.join(root, 'bin', `ffmpeg${exe}`));
setDefault('FFPROBE_PATH', path.join(root, 'bin', `ffprobe${exe}`));
setDefault('AGENT_CONFIG', path.join(root, 'config.json'));
setDefault('AGENT_CACHE', path.join(root, 'cache'));
setDefault('AGENT_LOG', logFile);
setDefault('AGENT_SINGLE', '1');   // a second copy exits at once
setDefault('AGENT_AUTOTUNE', '1'); // measure this computer once, on first start
process.env.AGENT_SUPERVISED = '1'; // the agent may update itself: this process swaps the new copy in
process.env.AGENT_ROOT = root;
try { process.chdir(root); } catch { /* keep the current folder */ } // never stand inside the folder that gets replaced

// a copy that was updated long ago (this supervisor was restarted before it could confirm) is simply kept
const stale = pendingUpdate(root);
if (stale && Date.now() - stale.startedAt > 10 * 60_000) { try { settle(root); } catch { /* cleaned up next time */ } }

let child = null;
let stopping = false;
let settleTimer = null;
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { stopping = true; if (child) child.kill(sig); else process.exit(0); });

function start() {
  if (updateReady(root)) {
    const r = swapIn(root, say);
    if (!r.ok) say(`continuing with the installed version (${r.error})`);
  }
  const entry = process.env.AGENT_ENTRY || path.join(root, 'app', 'agent', 'agent.mjs'); // AGENT_ENTRY: tests only
  const startedAt = Date.now();
  child = spawn(process.execPath, [entry, ...process.argv.slice(2)], { stdio: 'inherit', env: process.env, windowsHide: true, cwd: root });
  clearTimeout(settleTimer);
  if (pendingUpdate(root)) settleTimer = setTimeout(() => { try { settle(root); say('the updated helper is running well; the old copy was removed'); } catch (e) { say(`could not clean up the old copy: ${e.message}`); } }, SETTLE_MS).unref();
  child.on('exit', (code, signal) => {
    child = null;
    clearTimeout(settleTimer);
    if (stopping) process.exit(code ?? 0);
    if (code === RESTART_FOR_UPDATE) { setTimeout(start, 1000); return; }
    const pending = pendingUpdate(root);
    if (pending && code !== 0 && Date.now() - startedAt < SETTLE_MS) {
      // the new copy did not stay up: back to the old one
      try { if (rollback(root, say)) { setTimeout(start, 1000); return; } } catch (e) { say(`could not go back to the previous version: ${e.message}`); }
    }
    process.exit(code ?? (signal ? 1 : 0));
  });
}
start();
