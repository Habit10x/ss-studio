// Builds dist/SpeakSharp-Render-Setup.exe (Windows).   node installer/build.mjs
// Stages everything the helper needs (Node, FFmpeg, the pinned Chromium, only the app files the agent imports), then
// compiles installer/speaksharp-render.iss with Inno Setup. Needs: Inno Setup (installer/.tools or ISCC_PATH), FFmpeg
// (FFMPEG_PATH / PATH) and the Chromium headless shell Playwright pins (`npx playwright install chromium-headless-shell`).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { traceAgentFiles, stageAgentApp, readAgentVersion } from '../src/agent-bundle.js';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// --test builds a SEPARATE test installer: its own installer identity, program name, start-up entry, Start menu folder and lock, so
// running it (or its tests) can never touch a real installation of SpeakSharp Render on the same computer.
const TEST = process.argv.includes('--test');
const NAMES = TEST
  ? { exe: 'speaksharp-render-test.exe', title: 'SpeakSharp Render (test)', guid: '0B7D3A55-9C41-4C1E-8A62-3F5E6D7A8B90', setup: 'SpeakSharp-Render-Test-Setup', stage: 'stage-test' }
  : { exe: 'speaksharp-render.exe', title: 'SpeakSharp Render', guid: '6F2A7C1E-5B3D-4E8A-9C21-7D4B0E9A1F35', setup: 'SpeakSharp-Render-Setup', stage: 'stage' };
const STAGE = path.join(APP, 'installer', NAMES.stage);
const DIST = path.join(APP, 'dist');
const say = (m) => console.log(`[installer] ${m}`);
const die = (m) => { console.error(`[installer] ${m}`); process.exit(1); };
if (process.platform !== 'win32') die('This builds the Windows installer; run it on Windows.');

// ------------------------------------------------------------------ find the tools
const which = (name) => { const r = spawnSync('where', [name], { encoding: 'utf8' }); return r.status === 0 ? r.stdout.split(/\r?\n/)[0].trim() : ''; };
const ISCC = [process.env.ISCC_PATH, path.join(APP, 'installer', '.tools', 'InnoSetup', 'ISCC.exe'), 'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe', path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Inno Setup 6', 'ISCC.exe'), which('iscc')].find((p) => p && fs.existsSync(p));
if (!ISCC) die('Inno Setup 6 was not found. Install it (winget install JRSoftware.InnoSetup) or set ISCC_PATH.');
const ffmpeg = process.env.FFMPEG_PATH || which('ffmpeg');
const ffprobe = process.env.FFPROBE_PATH || which('ffprobe');
if (!ffmpeg || !ffprobe || !fs.existsSync(ffmpeg) || !fs.existsSync(ffprobe)) die('ffmpeg.exe / ffprobe.exe were not found (set FFMPEG_PATH and FFPROBE_PATH).');
const browsersRoot = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(process.env.LOCALAPPDATA || '', 'ms-playwright');
const pinned = JSON.parse(fs.readFileSync(path.join(APP, 'node_modules', 'playwright-core', 'browsers.json'), 'utf8')).browsers.find((b) => b.name === 'chromium-headless-shell');
const shellDir = path.join(browsersRoot, `chromium_headless_shell-${pinned.revision}`);
if (!fs.existsSync(shellDir)) die(`Chromium headless shell ${pinned.revision} not found in ${browsersRoot}. Run: npx playwright install chromium-headless-shell`);
const version = readAgentVersion(APP);

const { files } = traceAgentFiles(APP);

// ------------------------------------------------------------------ stage
const copyDir = (from, to) => fs.cpSync(from, to, { recursive: true });
fs.rmSync(STAGE, { recursive: true, force: true });
for (const d of ['bin', 'browsers', 'app']) fs.mkdirSync(path.join(STAGE, d), { recursive: true });
say(`staging into ${path.relative(APP, STAGE)}`);
fs.copyFileSync(process.execPath, path.join(STAGE, 'bin', NAMES.exe));
fs.copyFileSync(ffmpeg, path.join(STAGE, 'bin', 'ffmpeg.exe'));
fs.copyFileSync(ffprobe, path.join(STAGE, 'bin', 'ffprobe.exe'));
copyDir(shellDir, path.join(STAGE, 'browsers', path.basename(shellDir)));
stageAgentApp(path.join(STAGE, 'app'), APP);
for (const f of fs.readdirSync(path.join(APP, 'installer', 'files'))) fs.writeFileSync(path.join(STAGE, f), fs.readFileSync(path.join(APP, 'installer', 'files', f), 'utf8').replaceAll('speaksharp-render.exe', NAMES.exe));

// licences: FFmpeg here is a GPL build, so the notice and where to get its source travel with the installer
const ffmpegLicence = ['LICENSE', 'LICENSE.txt'].map((n) => path.join(path.dirname(path.dirname(ffmpeg)), n)).find((p) => fs.existsSync(p));
const ffVersion = (spawnSync(ffmpeg, ['-version'], { encoding: 'utf8' }).stdout || '').split(/\r?\n/)[0];
fs.writeFileSync(path.join(STAGE, 'NOTICES.txt'), [
  'SpeakSharp Render bundles these programs. Each keeps its own licence.', '',
  `FFmpeg (${ffVersion}) - GNU GPL v3 build. Source code: https://ffmpeg.org/download.html  and the build's own page https://www.gyan.dev/ffmpeg/builds/`,
  'Node.js - MIT licence, https://nodejs.org/', 'Chromium (headless shell) - BSD-style licences, https://www.chromium.org/', 'Playwright - Apache 2.0, https://playwright.dev/', '',
  ffmpegLicence ? `----- FFmpeg licence text -----\n\n${fs.readFileSync(ffmpegLicence, 'utf8')}` : '(the FFmpeg licence file was not found next to the build; see the links above)', '',
].join('\n'));

const bytes = (dir) => { let n = 0; for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) if (e.isFile()) n += fs.statSync(path.join(e.parentPath, e.name)).size; return n; };
say(`staged ${(bytes(STAGE) / 1e6).toFixed(0)} MB (${files.length} app files + playwright)`);

// ------------------------------------------------------------------ compile
fs.mkdirSync(DIST, { recursive: true });
say('compiling the installer (the compression step takes a few minutes)...');
// the installer script is used as it is for the product; a test build compiles a copy with the names swapped
let script = path.join(APP, 'installer', 'speaksharp-render.iss');
if (TEST) {
  const text = fs.readFileSync(script, 'utf8')
    .replaceAll('6F2A7C1E-5B3D-4E8A-9C21-7D4B0E9A1F35', NAMES.guid).replaceAll('speaksharp-render.exe', NAMES.exe)
    .replaceAll('SpeakSharp-Render-Setup', NAMES.setup).replaceAll('SpeakSharp Render', NAMES.title);
  script = path.join(APP, 'installer', 'speaksharp-render.test.iss');
  fs.writeFileSync(script, text);
}
const r = spawnSync(ISCC, [`/DStage=${STAGE}`, `/DAppVersion=${version}`, `/DOutDir=${DIST}`, script], { stdio: 'inherit' });
if (r.status !== 0) die(`Inno Setup failed (exit ${r.status})`);
const exe = path.join(DIST, `${NAMES.setup}.exe`);
const sha = crypto.createHash('sha256').update(fs.readFileSync(exe)).digest('hex');
fs.writeFileSync(`${exe}.sha256`, `${sha}  ${NAMES.setup}.exe\n`);
say(`built ${path.relative(APP, exe)}  ${(fs.statSync(exe).size / 1e6).toFixed(0)} MB  version ${version}`);
say(`sha256 ${sha}`);
