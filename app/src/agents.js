// Render agents: other computers that claim queued jobs, render them with their own CPU and send the MP4 back.
// An agent proves who it is with a long random token. Only a SHA-256 hash of each token is stored, and the token
// itself is shown once, when it is created.
//
// Every computer belongs to one person ("owner", the name typed in the browser) and only renders THAT person's
// videos. A computer without an owner (made through the API, or from before this existed) only renders videos that
// have no owner either. This is a trusted-team arrangement, not a security wall: see docs/AGENT.md.
import crypto from 'node:crypto';
import path from 'node:path';
import { DIRS, RENDER } from './config.js';
import { ApiError } from './errors.js';
import { readJson, updateJson } from './store.js';

const file = () => path.join(DIRS.data, 'agents.json');
const sha = (s) => crypto.createHash('sha256').update(s).digest();
const seen = new Map(); // agentId -> { at, info, owner }  (in memory: which agents are online right now)

import { ownerKey, sameOwner, cleanPerson, canSee } from './people.js';
export { ownerKey, sameOwner, cleanPerson, canSee };

const clean = (a) => ({ id: a.id, name: a.name, createdAt: a.createdAt, owner: a.owner || '' });
const EMPTY = { agents: [], pending: [] };

export async function createAgent(name, owner = '') {
  const label = String(name || '').trim().slice(0, 60);
  if (!label) throw new ApiError(400, 'NAME_REQUIRED', 'Give this computer a name', { field: 'name' });
  const token = `ssa_${crypto.randomBytes(32).toString('base64url')}`;
  const agent = { id: crypto.randomUUID(), name: label, owner: cleanPerson(owner), tokenHash: sha(token).toString('hex'), createdAt: new Date().toISOString() };
  await updateJson(file(), (d) => { d.agents.push(agent); return d; }, EMPTY);
  return { ...clean(agent), token }; // the only time the token is ever visible
}

// A connection code made on the website: works once, for RENDER.pairDays. Redeeming it creates the computer and its permanent token.
export async function createPairing(name, owner = '') {
  const label = String(name || '').trim().slice(0, 60);
  if (!label) throw new ApiError(400, 'NAME_REQUIRED', 'Give this computer a name', { field: 'name' });
  const secret = crypto.randomBytes(24).toString('base64url');
  const p = { id: crypto.randomUUID(), name: label, owner: cleanPerson(owner), secretHash: sha(secret).toString('hex'), createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + RENDER.pairDays * 86400_000).toISOString() };
  await updateJson(file(), (d) => { d.pending = (d.pending || []).filter((x) => Date.parse(x.expiresAt) > Date.now()); d.pending.push(p); return d; }, EMPTY);
  return { id: p.id, name: label, owner: p.owner, secret, expiresAt: p.expiresAt };
}

/** Exchanges a pairing secret for an agent token. Returns null when the code is unknown, used or expired. */
export async function redeemPairing(secret) {
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(secret)) return null;
  const want = sha(secret);
  let out = null;
  await updateJson(file(), (d) => {
    const now = Date.now();
    d.pending = (d.pending || []).filter((x) => Date.parse(x.expiresAt) > now);
    let hit = -1;
    d.pending.forEach((x, i) => { const have = Buffer.from(x.secretHash, 'hex'); if (have.length === want.length && crypto.timingSafeEqual(have, want)) hit = i; });
    if (hit >= 0) {
      const [p] = d.pending.splice(hit, 1);
      const token = `ssa_${crypto.randomBytes(32).toString('base64url')}`;
      const agent = { id: crypto.randomUUID(), name: p.name, owner: p.owner || '', tokenHash: sha(token).toString('hex'), createdAt: new Date().toISOString() };
      d.agents.push(agent);
      out = { agentId: agent.id, name: agent.name, owner: agent.owner, token };
    }
    return d;
  }, EMPTY);
  return out;
}

/** The computers (and waiting connection codes) `forPerson` may see: their own, plus any nobody owns. Without a person: all (internal use). */
export async function listAgents(forPerson) {
  const d = await readJson(file(), EMPTY);
  const now = Date.now();
  const waiting = (d.pending || []).filter((x) => Date.parse(x.expiresAt) > now).map((x) => ({ id: x.id, name: x.name, owner: x.owner || '', createdAt: x.createdAt, pending: true, expiresAt: x.expiresAt, online: false, lastSeen: null, info: null }));
  const all = [...d.agents.map((a) => {
    const s = seen.get(a.id);
    return { ...clean(a), online: !!s && now - s.at < RENDER.onlineSeconds * 1000, lastSeen: s ? new Date(s.at).toISOString() : null, info: s?.info || null };
  }), ...waiting];
  return forPerson === undefined ? all : all.filter((a) => canSee(a.owner, forPerson));
}

/**
 * Removes a computer (or cancels a connection code). `by` is the person asking: a computer that has an owner can only be
 * removed by that person; pass undefined for internal use.
 */
export async function revokeAgent(id, by) {
  let found = false;
  let denied = null;
  await updateJson(file(), (d) => {
    const all = [...d.agents, ...(d.pending || [])];
    const target = all.find((a) => a.id === id);
    if (target && by !== undefined && target.owner && !sameOwner(target.owner, by)) { denied = target.owner; return d; }
    const n = all.length;
    d.agents = d.agents.filter((a) => a.id !== id);
    d.pending = (d.pending || []).filter((a) => a.id !== id);
    found = d.agents.length + d.pending.length < n;
    return d;
  }, EMPTY);
  if (denied) throw new ApiError(403, 'NOT_YOUR_COMPUTER', `This computer belongs to ${denied}. Only ${denied} can remove it.`);
  if (!found) throw new ApiError(404, 'AGENT_NOT_FOUND', 'No such computer');
  seen.delete(id);
}

/** Removes every computer and waiting connection code of one person (their account was disabled). */
export async function revokeOwner(owner) {
  let gone = [];
  await updateJson(file(), (d) => {
    gone = d.agents.filter((a) => sameOwner(a.owner, owner)).map((a) => a.id);
    d.agents = d.agents.filter((a) => !sameOwner(a.owner, owner));
    d.pending = (d.pending || []).filter((a) => !sameOwner(a.owner, owner));
    return d;
  }, EMPTY);
  for (const id of gone) seen.delete(id);
  return gone.length;
}

/** Returns the agent for a bearer token, or null. Compares hashes in constant time. */
export async function authenticate(token) {
  if (typeof token !== 'string' || !token.startsWith('ssa_') || token.length > 100) return null;
  const want = sha(token);
  const d = await readJson(file(), EMPTY);
  for (const a of d.agents) {
    const have = Buffer.from(a.tokenHash, 'hex');
    if (have.length === want.length && crypto.timingSafeEqual(have, want)) return clean(a);
  }
  return null;
}

/** What the agent last said about its computer (heartbeat), or null. */
export const infoOf = (agentId) => seen.get(agentId)?.info || null;

// A helper that is online but does not ask for work (it is on battery, short of memory or disk, or still setting up) must not leave a
// queued video waiting in silence. claimAt = when it last asked (or when it first appeared); HOLD_MS without asking while idle = holding.
const claimAt = new Map();
const HOLD_MS = Number(process.env.AGENT_HOLD_SECONDS || 45) * 1000;
export const noteClaim = (agentId) => { claimAt.set(agentId, Date.now()); };
const holding = (id, s) => isOnline(s) && !(Number(s.info?.busy) > 0) && Date.now() - (claimAt.get(id) ?? s.at) > HOLD_MS;
/** Online computers of `owner` that are idle but not taking videos: id -> the reason they gave ('' when they did not say). */
export function holdingIds(owner) {
  const out = new Map();
  for (const [id, s] of seen) if (sameOwner(s.owner, owner) && holding(id, s)) out.set(id, /^paused:/.test(s.info?.perf || '') ? s.info.perf.replace(/^paused:\s*/, '') : '');
  return out;
}
/** Does this person have a computer that is online AND asking for work? (Decides whether the server may render their video itself.) */
export const hasReadyFor = (owner) => { for (const [id, s] of seen) if (isOnline(s) && sameOwner(s.owner, owner) && !holding(id, s)) return true; return false; };

export function touch(agentId, info, owner) {
  if (!claimAt.has(agentId)) claimAt.set(agentId, Date.now());
  const prev = seen.get(agentId);
  seen.set(agentId, { at: Date.now(), info: info || prev?.info || null, owner: owner ?? prev?.owner ?? '' });
}

const isOnline = (s) => Date.now() - s.at < RENDER.onlineSeconds * 1000;
/** How many computers are online; with `owner`, only that person's. */
export const onlineCount = (owner) => { let n = 0; for (const s of seen.values()) if (isOnline(s) && (owner === undefined || sameOwner(s.owner, owner))) n++; return n; };
/** Does this person have a computer online right now? (Decides whether the server may render their video itself.) */
export const hasOnlineFor = (owner) => onlineCount(owner) > 0;
