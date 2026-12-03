// Acceptance runner: node scripts/acceptance/run.mjs [--only=A01,A07] [--suites=core,media,batch,misc] [--report]
// Starts an isolated server, runs the suites, writes TEST_REPORT.md. Unimplemented / manual items are
// reported as such and are never counted as passed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APP, Api, startServer, makeRunner } from './harness.mjs';

const suites = (process.argv.find((a) => a.startsWith('--suites='))?.slice(9) || 'core,media,batch,misc,auth,agent,people,hybrid,accounts,update,cancel').split(',');
const { test, results, notDone } = makeRunner();
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-accept-'));
console.log(`isolated data dir: ${root}`);
const server = await startServer({ dir: root });
const api = new Api(server.base);
const state = {};
const ctx = { api, server, test, notDone, state, root };
let crashed = null;
try {
  for (const s of suites) {
    console.log(`\n== suite: ${s}`);
    const mod = await import(`./suite-${s}.mjs`);
    await mod[s](ctx);
  }
} catch (e) {
  crashed = e;
  console.error(`suite crashed: ${e.stack || e.message}`);
} finally {
  await server.stop();
}

const pass = results.filter((r) => r.status === 'pass').length;
const fail = results.filter((r) => r.status === 'fail').length;
const manual = results.filter((r) => r.status === 'manual').length;
console.log(`\n${pass} passed, ${fail} failed, ${manual} manual/not automated${crashed ? ', SUITE CRASHED' : ''}`);
fs.mkdirSync(path.join(APP, 'scripts', 'acceptance', 'results'), { recursive: true });
const only = process.argv.find((a) => a.startsWith('--only='));
fs.writeFileSync(path.join(APP, 'scripts', 'acceptance', 'results', `http-${suites.join('+')}${only ? '.partial' : ''}.json`), JSON.stringify({ at: new Date().toISOString(), suites, only: only || null, crashed: crashed ? String(crashed.message) : null, results }, null, 2));
if (!fail && !crashed) { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp dir */ } } else console.log(`kept ${root} for inspection (server log: ${server.log})`);
process.exit(fail || crashed ? 1 : 0);
