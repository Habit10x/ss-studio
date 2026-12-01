// Short-lived secret download links for the files a cloud (Rendi) encode needs. Rendi fetches its inputs by public URL, so while
// a video is being encoded the server publishes each input at /rendi-in/<random token>/<name> and removes the link afterwards.
// The token is 192 random bits and the link only lives for the run (hard limit: RENDI_LINK_MINUTES, default 60).
import crypto from 'node:crypto';
import path from 'node:path';
import { PUBLIC } from './config.js';

const links = new Map(); // token -> { file, expires }
let hosting = false;     // set once the web server has mounted the route (the CLI and the helper never do)
const ttlMs = () => Math.max(5, Number(process.env.RENDI_LINK_MINUTES) || 60) * 60_000;

export const markHosting = () => { hosting = true; };
/** True when this process serves the links on a public https address that Rendi can reach. */
export const canPublish = () => hosting && PUBLIC.admin?.protocol === 'https:';

export function publishFile(file, { base = PUBLIC.admin?.origin } = {}) {
  if (!base) throw new Error('no public address to publish a file on');
  const token = crypto.randomBytes(24).toString('hex');
  links.set(token, { file, expires: Date.now() + ttlMs() });
  return { token, url: `${base}/rendi-in/${token}/${encodeURIComponent(path.basename(file))}` };
}
export const unpublish = (token) => { links.delete(token); };
export const publishedCount = () => links.size;

/** Express handler for GET /rendi-in/:token/:name (no login: the token is the secret). */
export function serveLink(req, res) {
  for (const [t, l] of links) if (l.expires < Date.now()) links.delete(t);
  const l = links.get(String(req.params.token));
  if (!l) return res.status(404).type('text').send('not found');
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
  res.sendFile(path.resolve(l.file), { dotfiles: 'allow', acceptRanges: true }, (err) => { if (err && !res.headersSent) res.status(404).type('text').send('not found'); });
}
