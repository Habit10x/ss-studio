// Entry point of the INSTALLED helper (the installer and the Start menu run this one). It finds everything relative to its
// own location, so the helper works from wherever it was installed, then starts the agent.
//   <install folder>\bin\speaksharp-render.exe <install folder>\app\agent\launch.mjs [--tune]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const exe = process.platform === 'win32' ? '.exe' : '';
const setDefault = (k, v) => { if (!process.env[k]) process.env[k] = v; };
fs.mkdirSync(path.join(root, 'logs'), { recursive: true });

if (!fs.existsSync(path.join(root, 'config.json'))) {
  const msg = 'This computer is not connected to a Studio yet. Use "Change connection code" in the Start menu (or run the installer again) and paste the code from the website.';
  fs.appendFileSync(path.join(root, 'logs', 'agent.log'), `${new Date().toISOString()}  ${msg}\n`);
  console.error(msg);
  process.exit(2);
}
setDefault('PLAYWRIGHT_BROWSERS_PATH', path.join(root, 'browsers'));
setDefault('FFMPEG_PATH', path.join(root, 'bin', `ffmpeg${exe}`));
setDefault('FFPROBE_PATH', path.join(root, 'bin', `ffprobe${exe}`));
setDefault('AGENT_CONFIG', path.join(root, 'config.json'));
setDefault('AGENT_CACHE', path.join(root, 'cache'));
setDefault('AGENT_LOG', path.join(root, 'logs', 'agent.log'));
setDefault('AGENT_SINGLE', '1');   // a second copy exits at once
setDefault('AGENT_AUTOTUNE', '1'); // measure this computer once, on first start
await import('./agent.mjs');
