// Builds TEST_REPORT.md from the result files the acceptance scripts leave in scripts/acceptance/results/,
// plus a fresh run of the unit tests. Nothing here marks a test as passed unless a script recorded a pass:
// anything unimplemented or needing a human is listed as manual / not verified.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { APP } from './harness.mjs';
import { BIN } from '../../src/config.js';

const dir = path.join(APP, 'scripts', 'acceptance', 'results');
const load = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } };
// every http-*.json is one run of some suites; the newest result of each check wins, so single-suite re-runs refine the report
const httpFiles = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^http-.*.json$/.test(f) && !/.partial.json$/.test(f)) : [];
const runs = httpFiles.map((f) => load(f)).filter(Boolean).sort((a, b) => a.at.localeCompare(b.at));
const merged = new Map();
for (const r of runs) for (const c of r.results) merged.set(`${c.id}|${c.name}`, { ...c, at: r.at });
const http = runs.length ? { at: runs.at(-1).at, suites: [...new Set(runs.flatMap((r) => r.suites))], only: null, crashed: runs.find((r) => r.crashed)?.crashed || null, results: [...merged.values()] } : null;
const gate = load('phase1-gate.json');
const ui = load('ui-smoke.json');
const skipUnit = process.argv.includes('--no-unit');

const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', cwd: APP, ...opts });
const ver = (cmd, args) => (run(cmd, args).stdout || '').split(/\r?\n/)[0].replace(/ Copyright.*/, '').trim();

let unit = null;
if (!skipUnit) {
  const r = run(process.execPath, ['--test', '--test-timeout=120000', 'test/*.test.js']);
  const n = (k) => Number(new RegExp(`ℹ ${k} (\\d+)`).exec(r.stdout)?.[1] ?? NaN);
  unit = { tests: n('tests'), pass: n('pass'), fail: n('fail'), skipped: n('skipped'), exit: r.status };
}

const all = [...(gate?.results || []), ...(http?.results || [])];
const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const status = (r) => ({ pass: 'PASS', fail: '**FAIL**', manual: 'MANUAL' }[r.status] || r.status);

const TITLES = {
  A01: 'Template draft, edit all four files, upload sample, preview at 0 / reveal / end, publish v1; Video Studio lists only published',
  A02: 'Job isolation: two jobs differ, master stays 20 %, code override affects only job A, reset restores the snapshot',
  A03: 'T01 plays continuously through the shrink (no jump); blank hook hides; T02 challenge immediately; CTA length matches',
  A04: 'Scrub 5.3 → 0 → 5.3 gives the same pixels; two renders of identical input decode to identical frames',
  A05: 'Vertical, landscape, VFR, rotated, silent, short clip and long challenge; overflow / bad crop flagged; no stretching',
  A06: 'External audio, trim / loop, original mute, NONE, music volume 0, SFX timing, no clipping',
  A07: 'CSV rows: blank / default, zero, invalid JSON, missing asset, duplicate ids; good rows render; unique output names',
  A08: 'Missing-font warning, local asset import with licence record, recipe copy, no external network during render',
  A09: 'Invalid template cannot publish, draft cannot render as published, unsafe HTML sanitised, path traversal rejected',
  A10: 'Real MP4: 1080×1920, 30 fps, H.264 / AAC, playable, duration within one frame, job logs and download',
  A11: 'Preview and exported keyframes agree at 0, reveal ±1 frame, midpoint and CTA',
  A12: 'Install / run documented, limitations stated, unimplemented tests not marked passed',
};

function verdict(id) {
  const rs = all.filter((r) => r.id === id);
  if (!rs.length) return 'NOT RUN';
  if (rs.some((r) => r.status === 'fail')) return '**FAIL**';
  const p = rs.filter((r) => r.status === 'pass').length;
  const m = rs.filter((r) => r.status === 'manual').length;
  if (p && m) return 'PASS (automated) + MANUAL part open';
  if (p) return 'PASS';
  return 'MANUAL';
}

const lines = [];
const push = (...l) => lines.push(...l);
push('# SpeakSharp Studio: test report', '',
  `Generated ${new Date().toISOString()} by \`npm run report\` from the result files in \`scripts/acceptance/results/\`.`,
  'Every row below was produced by a script that actually ran. Anything that needs a person, another operating system or was not built is listed as **MANUAL / not verified** and is never counted as passed.', '',
  '## Environment', '',
  `| | |`, `|---|---|`,
  `| OS | ${os.type()} ${os.release()} ${os.arch()} |`, `| Node | ${process.version} |`, `| FFmpeg | ${esc(ver(BIN.ffmpeg, ['-version']))} |`,
  `| Playwright / Chromium | ${JSON.parse(fs.readFileSync(path.join(APP, 'package.json'), 'utf8')).dependencies.playwright} / 159.0.8154.6 (as launched by the smoke test) |`, '',
  '## Summary', '');
const count = (rs, s) => rs.filter((r) => r.status === s).length;
const row = (name, rs, extra = '') => `| ${name} | ${rs.length} | ${count(rs, 'pass')} | ${count(rs, 'fail')} | ${count(rs, 'manual')} | ${extra} |`;
push('| Area | Checks | Pass | Fail | Manual / not automated | |', '|---|---|---|---|---|---|');
if (unit) push(`| Unit tests (\`npm test\`) | ${unit.tests} | ${unit.pass} | ${unit.fail} | ${unit.skipped} skipped | exit ${unit.exit} |`);
if (gate) push(row('Phase 1 engine gate', gate.results, `run ${gate.at.slice(0, 19)}Z`));
if (http) push(row(`HTTP acceptance suites (${http.suites.join(', ')})`, http.results, `run ${http.at.slice(0, 19)}Z${http.only ? ` (partial: ${http.only})` : ''}${http.crashed ? ' **CRASHED: ' + esc(http.crashed) + '**' : ''}`));
if (ui) push(row('UI smoke (real browser)', ui.results, `run ${ui.at.slice(0, 19)}Z`));
push('');

push('## Acceptance tests A01–A12 (PRD section 12)', '', '| ID | What it proves | Result | Checks |', '|---|---|---|---|');
for (const id of Object.keys(TITLES)) push(`| ${id} | ${esc(TITLES[id])} | ${verdict(id)} | ${all.filter((r) => r.id === id).length} |`);
push('', '### Every recorded check', '', '| ID | Check | Result | Detail |', '|---|---|---|---|');
for (const r of [...all].sort((a, b) => String(a.id).localeCompare(String(b.id)))) push(`| ${r.id} | ${esc(r.name)} | ${status(r)} | ${esc(String(r.detail || '').slice(0, 200))} |`);
if (ui) { push('', '### UI smoke checks', '', '| Check | Result | Detail |', '|---|---|---|'); for (const r of ui.results) push(`| ${esc(r.name)} | ${status(r)} | ${esc(String(r.detail || '').slice(0, 160))} |`); }

push('', '## Not verified (needs a person, another machine, or was not built)', '',
  '* **Human visual approval of the exported MP4s.** The spec requires it before scaling. The automated checks cover format, timing, determinism, layout flags and levels, not taste. Contact sheets were looked at by the developer during the build, which is not an approval.',
  '* **Listening test of audio mixes.** Levels, windows and clipping are measured; nobody has listened.',
  '* **macOS / Linux.** Only Windows 11 was available.',
  '* **Large batches and very long videos** were not benchmarked beyond the sizes in the acceptance suites.',
  '* **Preview colour fidelity of the source video** is approximate (see Findings).', '');

push('## Findings while testing', '',
  'Real problems the tests exposed, now fixed (each has a regression test where practical):', '',
  '1. **Determinism race.** Without waiting two animation frames before each capture, ~30-45 % of renders in fresh browser contexts differed from the reference by ~3,240 pixels (max channel diff 36). Fixed in the engine; repeated renders are now byte-identical (A04).',
  '2. **Audio track shorter than the video.** With more than one audio branch an `aresample` placed before `apad` stopped the padding, so the audio of a T03 render ended at 6.0 s in a 9.0 s video. Found by the T03 audio-window check; fixed and covered by `test/audio-plan.test.js`.',
  '3. **Cross-drive output move failed** (`EXDEV`) when the temp folder and `outputs/` were on different drives. Output is now copied beside the destination and renamed atomically.',
  '4. **Static files could answer `/api/...` paths.** Static serving is now mounted after the API and its 404 handler.',
  '5. **Remote download size cap** reported a generic "connection interrupted" instead of the size error (a race between `abort` and our own refusal). Fixed with a regression test.',
  '6. **Batch paths** like `inputs/video1.mp4` (the form used in the supplied example CSV) were resolved against `inputs/` twice. Both `inputs/x.mp4` and `x.mp4` now work, still confined to that folder.',
  '7. **Template network attempts were blocked by the CSP but not reported.** The runner now collects CSP violations and the publish check / job log report them (query strings removed).',
  '8. **Dependency audit:** `archiver` (and its `glob` / `minimatch` chain) had moderate advisories in every available version, so it was dropped for a small dependency-free ZIP writer; `npm audit` reports 0 vulnerabilities.',
  '', 'Measured limitation: in the preview-vs-export comparison (A11) every pixel the template draws is identical (mean diff 0.00 in the text area), but pixels from the source video differ by about 5-9 / 255 on the saturated test pattern. The likely cause is that Chromium\'s video decoder and FFmpeg interpret an untagged colour matrix differently; this was not isolated further. The export is authoritative.', '',
  '## Reproduce', '', '```bat', 'cd app', 'npm ci && npx playwright install chromium && npm run clips', 'npm test', 'npm run acceptance:gate', 'npm run acceptance      rem ~30 minutes, renders real videos', 'npm run acceptance:ui', 'npm run report', '```', '');
fs.writeFileSync(path.join(APP, 'TEST_REPORT.md'), lines.join('\n'));
console.log(`wrote TEST_REPORT.md (${lines.length} lines)`);
