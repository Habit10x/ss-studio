// Safe remote import: public HTTP(S) addresses only.
// Every hop (including each redirect) is resolved through DNS, every returned address must be a public
// unicast address, and the connection is PINNED to the address that was validated (so DNS rebinding
// between the check and the connect cannot redirect us to a private address). Timeouts and byte caps apply.
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import crypto from 'node:crypto';
import ipaddr from 'ipaddr.js';
import { LIMITS } from './config.js';
import { ApiError } from './errors.js';
import { redactUrl } from './store.js';

export function isPublicAddress(ip) {
  try {
    const a = ipaddr.process(ip); // unwraps IPv4-mapped IPv6 (::ffff:127.0.0.1)
    return a.range() === 'unicast';
  } catch { return false; }
}

/** Resolves a hostname and returns a validated public address, or throws. */
export async function resolvePublic(hostname, seam = {}) {
  const isPublic = seam.isPublic || isPublicAddress;
  const bare = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(bare)) {
    if (!isPublic(bare)) throw new ApiError(400, 'URL_NOT_ALLOWED', 'That address is not a public internet address');
    return { address: bare, family: net.isIP(bare) };
  }
  if (!bare || /^localhost$/i.test(bare) || /\.(?:local|localhost|internal|lan|home)$/i.test(bare)) throw new ApiError(400, 'URL_NOT_ALLOWED', 'That host name is not a public internet host');
  let addrs;
  try { addrs = await (seam.lookup || ((h) => dns.lookup(h, { all: true, verbatim: true })))(bare); } catch { throw new ApiError(400, 'URL_UNRESOLVABLE', `Could not resolve the host "${bare}"`); }
  if (!addrs.length) throw new ApiError(400, 'URL_UNRESOLVABLE', `Could not resolve the host "${bare}"`);
  for (const a of addrs) if (!isPublic(a.address)) throw new ApiError(400, 'URL_NOT_ALLOWED', 'That host resolves to a private or reserved address, which is not allowed');
  return addrs[0];
}

export function parseRemoteUrl(raw, seam = {}) {
  let u;
  try { u = new URL(String(raw).trim()); } catch { throw new ApiError(400, 'URL_INVALID', 'Not a valid URL', { field: 'url' }); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ApiError(400, 'URL_NOT_ALLOWED', 'Only http:// and https:// URLs are allowed', { field: 'url' });
  if (u.username || u.password) throw new ApiError(400, 'URL_NOT_ALLOWED', 'URLs with embedded credentials are not allowed', { field: 'url' });
  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  if (port !== 80 && port !== 443 && !seam.allowAnyPort) throw new ApiError(400, 'URL_NOT_ALLOWED', 'Only the standard ports 80 and 443 are allowed', { field: 'url' });
  return u;
}

function requestPinned(u, addr, timeoutMs) {
  return new Promise((resolve, reject) => {
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      host: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || undefined, path: u.pathname + u.search, method: 'GET',
      headers: { 'user-agent': 'SpeakSharpStudio/1.0', accept: '*/*', 'accept-encoding': 'identity' },
      servername: net.isIP(u.hostname.replace(/^\[|\]$/g, '')) ? undefined : u.hostname,
      lookup: (_host, opts, cb) => (opts && opts.all ? cb(null, [{ address: addr.address, family: addr.family }]) : cb(null, addr.address, addr.family)),
      timeout: timeoutMs, agent: false,
    }, resolve);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Downloads a public URL to destFile. Returns { bytes, contentType, finalUrl, sha256 }.
 * Throws ApiError with a stable code on every refusal.
 *
 * `_test` is a testing seam ({ lookup, isPublic, allowAnyPort }) used only by the unit tests to exercise the
 * redirect and DNS-pinning logic against a local server. Production callers never pass it.
 */
export async function safeDownload(rawUrl, destFile, { maxBytes = LIMITS.maxVideoBytes, timeoutMs = LIMITS.remoteImportTimeoutMs, maxRedirects = LIMITS.remoteImportMaxRedirects, _test = {} } = {}) {
  if (!LIMITS.remoteImport) throw new ApiError(403, 'REMOTE_IMPORT_DISABLED', 'Remote URL import is disabled on this installation (REMOTE_IMPORT=off). Upload the file instead.');
  let u = parseRemoteUrl(rawUrl, _test);
  const deadline = Date.now() + 10 * 60 * 1000;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const addr = await resolvePublic(u.hostname, _test);
    let res;
    try { res = await requestPinned(u, addr, timeoutMs); } catch (e) { throw new ApiError(502, 'URL_FETCH_FAILED', `Could not download ${redactUrl(u.href)}: ${e.message}`); }
    if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
      res.resume();
      const loc = res.headers.location;
      if (!loc) throw new ApiError(502, 'URL_FETCH_FAILED', 'Redirect without a location');
      if (hop === maxRedirects) throw new ApiError(502, 'URL_TOO_MANY_REDIRECTS', 'Too many redirects');
      u = parseRemoteUrl(new URL(loc, u).href, _test); // re-validated (scheme, port, credentials) and re-resolved on the next loop
      continue;
    }
    if (res.statusCode !== 200) { res.resume(); throw new ApiError(502, 'URL_FETCH_FAILED', `The server answered ${res.statusCode} for ${redactUrl(u.href)}`); }
    const len = Number(res.headers['content-length']);
    if (Number.isFinite(len) && len > maxBytes) { res.destroy(); throw new ApiError(413, 'FILE_TOO_LARGE', `The file is ${(len / 1048576).toFixed(0)} MB; the limit is ${Math.round(maxBytes / 1048576)} MB`); }
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const out = fs.createWriteStream(destFile);
    try {
      await new Promise((resolve, reject) => {
        // Our own refusal reason must win over the generic "aborted" that destroying the response triggers.
        let reason = null;
        const bail = (e) => { reason ||= e; res.destroy(); reject(reason); };
        res.on('data', (c) => {
          bytes += c.length;
          hash.update(c);
          if (bytes > maxBytes) bail(new ApiError(413, 'FILE_TOO_LARGE', `The download exceeded the ${Math.round(maxBytes / 1048576)} MB limit`));
          else if (Date.now() > deadline) bail(new ApiError(504, 'URL_TIMEOUT', 'The download took too long'));
        });
        res.on('error', (e) => reject(reason || e));
        res.on('aborted', () => reject(reason || new ApiError(502, 'URL_FETCH_FAILED', 'The connection was interrupted')));
        out.on('error', reject);
        out.on('finish', resolve);
        res.pipe(out);
      });
    } catch (e) {
      out.destroy();
      await fs.promises.rm(destFile, { force: true });
      throw e instanceof ApiError ? e : new ApiError(502, 'URL_FETCH_FAILED', `Download failed: ${e.message}`);
    }
    if (bytes === 0) { await fs.promises.rm(destFile, { force: true }); throw new ApiError(502, 'URL_FETCH_FAILED', 'The server returned an empty file'); }
    return { bytes, contentType: String(res.headers['content-type'] || ''), finalUrl: redactUrl(u.href), sha256: hash.digest('hex') };
  }
  throw new ApiError(502, 'URL_TOO_MANY_REDIRECTS', 'Too many redirects');
}

const TYPE_EXT = { 'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm', 'video/x-matroska': '.mkv', 'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/mp4': '.m4a', 'audio/aac': '.aac', 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'font/woff2': '.woff2', 'font/woff': '.woff', 'font/ttf': '.ttf', 'font/otf': '.otf' };
/** Best file extension for a download: from the URL path, else from the content type. */
export function extensionFor(url, contentType) {
  const fromPath = /\.([A-Za-z0-9]{2,5})$/.exec(new URL(url).pathname)?.[1];
  if (fromPath) return `.${fromPath.toLowerCase()}`;
  return TYPE_EXT[String(contentType).split(';')[0].trim().toLowerCase()] || '';
}
