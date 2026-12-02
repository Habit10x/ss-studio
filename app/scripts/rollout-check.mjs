// Who is ready to render on their own computer? Logs in as an administrator and prints one line per employee: what is missing.
//   STUDIO_URL=https://your-studio.up.railway.app ADMIN_USER=habit10x ADMIN_PASSWORD=... node scripts/rollout-check.mjs [--watch]
// (credentials come from the environment so they never end up in a shell history or a script). Exit code 1 when anyone is not ready,
// so it can gate a rollout step.   --watch  repeats every 15 seconds until everyone is ready (Ctrl+C to stop).
const base = String(process.env.STUDIO_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const user = process.env.ADMIN_USER; const password = process.env.ADMIN_PASSWORD;
if (!user || !password) { console.error('Set ADMIN_USER and ADMIN_PASSWORD (and STUDIO_URL) in the environment.'); process.exit(2); }

async function login() {
  const res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: user, password }) });
  const j = await res.json().catch(() => null);
  if (!res.ok || !j?.ok) throw new Error(`login failed (${res.status}): ${j?.error?.message || 'no answer'}`);
  return (res.headers.get('set-cookie') || '').split(';')[0];
}
const ICON = { ok: 'READY    ', info: 'TO DO    ', warn: 'ATTENTION', bad: 'BROKEN   ', gray: 'disabled ' };

async function once(cookie) {
  const res = await fetch(`${base}/api/users`, { headers: { cookie } });
  const j = await res.json();
  if (!res.ok || !j.ok) throw new Error(`could not read the team (${res.status}): ${j?.error?.message}`);
  const rows = j.data.filter((u) => u.role !== 'admin' || j.data.length === 1);
  for (const u of rows) {
    const pcs = u.machines.map((m) => `${m.name} (${m.online ? 'online' : 'offline'}${m.agentVersion ? `, helper ${m.agentVersion}` : ''})`).join('; ') || '-';
    console.log(`${ICON[u.readiness.level] || u.readiness.level}  ${u.username.padEnd(16)} ${u.readiness.text}   [computers: ${pcs}]`);
  }
  const notReady = rows.filter((u) => !u.disabled && u.readiness.level !== 'ok');
  console.log(`\n${rows.filter((u) => u.readiness.level === 'ok').length} of ${rows.filter((u) => !u.disabled).length} active employees are ready${notReady.length ? '' : '.'}`);
  return notReady.length === 0;
}

try {
  const cookie = await login();
  if (process.argv.includes('--watch')) {
    for (;;) { console.clear?.(); console.log(new Date().toLocaleTimeString(), base, '\n'); if (await once(cookie)) break; await new Promise((r) => setTimeout(r, 15000)); }
  } else process.exit((await once(cookie)) ? 0 : 1);
} catch (e) { console.error(e.message); process.exit(2); }
