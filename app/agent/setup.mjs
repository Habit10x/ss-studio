// Connects this computer to a Studio: exchanges a one-time connection code for the permanent agent token and saves it in config.json.
//   node agent/setup.mjs --code-file pairing.txt --config config.json     (or --code ssc1....)
// Exit 0 = connected. Otherwise exit 2 and the reason is in logs/setup-error.txt next to the config (shown by the installer).
import fs from 'node:fs';
import path from 'node:path';
import { decodeCode } from '../public/connection-code.js';

const argv = process.argv.slice(2);
const arg = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const CONFIG = arg('config');
if (!CONFIG) { console.error('usage: node agent/setup.mjs --code-file <file> | --code <ssc1...> --config <config.json>'); process.exit(2); }
const errFile = path.join(path.dirname(CONFIG), 'logs', 'setup-error.txt');
const fail = (message) => {
  console.error(message);
  try { fs.mkdirSync(path.dirname(errFile), { recursive: true }); fs.writeFileSync(errFile, message); } catch { /* nowhere to write it */ }
  process.exit(2);
};

let code = arg('code');
if (!code && arg('code-file')) { try { code = fs.readFileSync(arg('code-file'), 'utf8'); } catch (e) { fail(`Could not read the connection code file: ${e.message}`); } }
let decoded;
try { decoded = decodeCode(code); } catch (e) { fail(e.message); }

let res;
try {
  res = await fetch(`${decoded.url}/api/agent/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ secret: decoded.secret, id: decoded.id }), signal: AbortSignal.timeout(25_000) });
} catch (e) { fail(`Could not reach ${decoded.url} (${e.cause?.code || e.message}). Check the internet connection and that the website is running.`); }
const j = await res.json().catch(() => null);
if (!res.ok || !j?.ok) {
  fail(res.status === 400 || res.status === 404 || res.status === 410
    ? 'The Studio did not accept this code. It may already have been used, cancelled or expired. Create a new connection on the website and copy the new code.'
    : res.status === 429 ? 'Too many attempts. Wait a minute and try again.'
    : `The Studio answered with an error (HTTP ${res.status}): ${j?.error?.message || 'unknown'}`);
}

let previous = {};
try { previous = JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch { /* first connection */ }
// keep the performance settings and speed-test result; replace the connection
const next = { ...previous, url: decoded.url, token: j.data.token, name: j.data.name || decoded.name, agentId: j.data.agentId, connectedAt: new Date().toISOString() };
fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
const tmp = `${CONFIG}.${process.pid}.tmp`;
fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
fs.renameSync(tmp, CONFIG);
fs.rmSync(errFile, { force: true });
console.log(`Connected to ${decoded.url} as "${next.name}".`);
