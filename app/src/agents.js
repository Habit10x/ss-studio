// Render agents: other computers that claim queued jobs, render them with their own CPU and send the MP4 back.
// An agent proves who it is with a long random token. Only a SHA-256 hash of each token is stored, and the token
// itself is shown once, when it is created.
import crypto from 'node:crypto';
import path from 'node:path';
import { DIRS, RENDER } from './config.js';
import { ApiError } from './errors.js';
import { readJson, updateJson } from './store.js';

const file = () => path.join(DIRS.data, 'agents.json');
const sha = (s) => crypto.createHash('sha256').update(s).digest();
const seen = new Map(); // agentId -> { at, info }  (in memory: which agents are online right now)

const clean = (a) => ({ id: a.id, name: a.name, createdAt: a.createdAt });

export async function createAgent(name) {
  const label = String(name || '').trim().slice(0, 60);
  if (!label) throw new ApiError(400, 'NAME_REQUIRED', 'Give this computer a name', { field: 'name' });
  const token = `ssa_${crypto.randomBytes(32).toString('base64url')}`;
  const agent = { id: crypto.randomUUID(), name: label, tokenHash: sha(token).toString('hex'), createdAt: new Date().toISOString() };
  await updateJson(file(), (d) => { d.agents.push(agent); return d; }, { agents: [] });
  return { ...clean(agent), token }; // the only time the token is ever visible
}

export async function listAgents() {
  const d = await readJson(file(), { agents: [] });
  const now = Date.now();
  return d.agents.map((a) => {
    const s = seen.get(a.id);
    return { ...clean(a), online: !!s && now - s.at < RENDER.onlineSeconds * 1000, lastSeen: s ? new Date(s.at).toISOString() : null, info: s?.info || null };
  });
}

export async function revokeAgent(id) {
  let found = false;
  await updateJson(file(), (d) => { const n = d.agents.length; d.agents = d.agents.filter((a) => a.id !== id); found = d.agents.length < n; return d; }, { agents: [] });
  if (!found) throw new ApiError(404, 'AGENT_NOT_FOUND', 'No such computer');
  seen.delete(id);
}

/** Returns the agent for a bearer token, or null. Compares hashes in constant time. */
export async function authenticate(token) {
  if (typeof token !== 'string' || !token.startsWith('ssa_') || token.length > 100) return null;
  const want = sha(token);
  const d = await readJson(file(), { agents: [] });
  for (const a of d.agents) {
    const have = Buffer.from(a.tokenHash, 'hex');
    if (have.length === want.length && crypto.timingSafeEqual(have, want)) return clean(a);
  }
  return null;
}

export function touch(agentId, info) {
  const prev = seen.get(agentId);
  seen.set(agentId, { at: Date.now(), info: info || prev?.info || null });
}

export const onlineCount = () => { const now = Date.now(); let n = 0; for (const s of seen.values()) if (now - s.at < RENDER.onlineSeconds * 1000) n++; return n; };
