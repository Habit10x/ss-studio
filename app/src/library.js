// Shared Library: immutable, ID-addressed assets (video sources, music, SFX, images/icons, fonts).
// Every asset has a licence record, a sha256 and lives in data/assets/<id>/. Assets are never deleted or
// overwritten: jobs reference them by id and by hash.
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DIRS, LIMITS, BIN, VIDEO } from './config.js';
import { ApiError, RenderError } from './errors.js';
import { uuid, safeJoin, assertId, writeJsonAtomic, readJson, listDirs, sha256File, moveFileAtomic, exists } from './store.js';
import { probeMedia, assertUsableVideo, assertUsableAudio, countNormalizedFrames, normalizeFilter, runProcess } from './ffmpeg.js';
import { mimeFor } from './composition-server.js';
import { loadSeedLibrary } from './seed.js';

export const KINDS = ['video', 'music', 'sfx', 'image', 'font'];
const EXT = {
  video: ['.mp4', '.mov', '.m4v', '.webm', '.mkv'],
  music: ['.mp3', '.wav', '.m4a', '.aac'],
  sfx: ['.mp3', '.wav', '.m4a', '.aac'],
  image: ['.png', '.jpg', '.jpeg', '.webp', '.svg'],
  font: ['.woff2', '.woff', '.ttf', '.otf'],
};
const CAP = { video: () => LIMITS.maxVideoBytes, music: () => LIMITS.maxAudioBytes, sfx: () => LIMITS.maxAudioBytes, image: () => LIMITS.maxImageBytes, font: () => LIMITS.maxFontBytes };

const assetDir = (id) => safeJoin(DIRS.assets, assertId(id, 'assetId'));

export async function getAsset(id) {
  if (typeof id !== 'string') return null;
  const meta = await readJson(path.join(assetDir(id), 'meta.json'), null);
  return meta;
}
export const assetFile = (meta) => path.join(assetDir(meta.id), meta.file);

export async function requireAsset(id, kinds) {
  const a = await getAsset(id);
  if (!a) throw new ApiError(404, 'ASSET_NOT_FOUND', `Asset "${id}" does not exist`, { field: 'assetId' });
  if (kinds && !kinds.includes(a.kind)) throw new ApiError(400, 'WRONG_ASSET_KIND', `Asset "${id}" is a ${a.kind}, expected ${kinds.join(' or ')}`);
  return a;
}

import { canSee, cleanPerson } from './people.js';

/** `forPerson` hides other people's source videos (fonts, music, images and the like are shared); omit it for internal use. */
export async function listAssets({ kind, q, forPerson } = {}) {
  const out = [];
  for (const id of await listDirs(DIRS.assets)) {
    const m = await readJson(path.join(DIRS.assets, id, 'meta.json'), null).catch(() => null);
    if (!m) continue;
    if (kind && m.kind !== kind) continue;
    if (forPerson !== undefined && m.kind === 'video' && !canSee(m.owner, forPerson)) continue;
    if (q) {
      const hay = `${m.name} ${m.family || ''} ${(m.tags || []).join(' ')} ${m.license || ''}`.toLowerCase();
      if (!q.toLowerCase().split(/\s+/).every((w) => hay.includes(w))) continue;
    }
    out.push(m);
  }
  return out.sort((a, b) => (b.builtin ? 0 : 1) - (a.builtin ? 0 : 1) || a.name.localeCompare(b.name));
}

export async function fontFamilies() {
  return [...new Set((await listAssets({ kind: 'font' })).map((f) => f.family).filter(Boolean))];
}

/** Resolves asset ids to render-ready objects (absolute paths) for the renderer. */
export async function resolveAssets(ids) {
  const out = {};
  for (const id of new Set(ids.filter(Boolean))) {
    const m = await getAsset(id);
    if (m) out[id] = { ...m, path: assetFile(m), mime: m.mime };
  }
  return out;
}

export async function fontAssetsForRender() {
  const out = {};
  for (const m of await listAssets({ kind: 'font' })) out[m.id] = { ...m, path: assetFile(m), mime: m.mime };
  return out;
}

// ---------------------------------------------------------------- validation of file content
function sniff(buf, ext) {
  const hex = buf.subarray(0, 12).toString('hex');
  const ascii = buf.subarray(0, 12).toString('latin1');
  switch (ext) {
    case '.png': return hex.startsWith('89504e47');
    case '.jpg': case '.jpeg': return hex.startsWith('ffd8ff');
    case '.webp': return ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP';
    case '.woff2': return ascii.startsWith('wOF2');
    case '.woff': return ascii.startsWith('wOFF');
    case '.ttf': return hex.startsWith('00010000') || ascii.startsWith('true');
    case '.otf': return ascii.startsWith('OTTO');
    default: return true;
  }
}

/** SVG is rejected, not "cleaned", when it contains anything active. Served with a sandbox CSP as well. */
export function validateSvg(text) {
  if (!/<svg[\s>]/i.test(text)) return 'not an SVG document';
  const bad = [
    [/<\s*script/i, 'contains <script>'], [/\son[a-z]+\s*=/i, 'contains event handlers'], [/javascript\s*:/i, 'contains javascript: URLs'],
    [/<\s*foreignObject/i, 'contains <foreignObject>'], [/<!ENTITY/i, 'contains entity declarations'], [/<\s*iframe|<\s*embed|<\s*object/i, 'embeds external content'],
    [/(?:href|src)\s*=\s*["']\s*(?:https?:)?\/\//i, 'references external URLs'], [/@import|url\(\s*["']?\s*(?:https?:)?\/\//i, 'references external resources'],
  ];
  for (const [re, msg] of bad) if (re.test(text)) return msg;
  return null;
}

async function makeProxy(src, meta, dest) {
  const short = Math.min(meta.width, meta.height);
  let vf = normalizeFilter(meta);
  if (short > 540) {
    const k = 540 / short;
    const even = (n) => Math.max(2, Math.round(n / 2) * 2);
    vf += `,scale=${even(meta.width * k)}:${even(meta.height * k)}:flags=bicubic`;
  }
  const r = await runProcess(BIN.ffmpeg, ['-v', 'error', '-nostdin', '-y', '-i', src, '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', vf, '-fps_mode', 'cfr', '-r', String(VIDEO.fps), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p', '-g', '30', '-movflags', '+faststart', dest]);
  return r.code === 0;
}

/**
 * Validates and stores a file as a new asset.
 * @param tmpFile  path of the uploaded/downloaded file (moved into the store)
 * @param o { originalName, kind, name, tags, license, sourceUrl, attribution, allowedUse, family, weight, style, id, builtin, dedupe }
 */
export async function createAsset(tmpFile, o) {
  const kind = o.kind === 'audio' ? 'music' : o.kind;
  if (!KINDS.includes(kind)) throw new ApiError(400, 'INVALID_KIND', `kind must be one of ${KINDS.join(', ')}`, { field: 'kind' });
  const ext = path.extname(o.originalName || '').toLowerCase();
  if (!EXT[kind].includes(ext)) throw new ApiError(400, 'UNSUPPORTED_TYPE', `A ${kind} file must be ${EXT[kind].join(', ')} (got "${ext || 'no extension'}")`, { field: 'file' });
  const st = await fs.stat(tmpFile);
  if (st.size === 0) throw new ApiError(400, 'EMPTY_FILE', 'The file is empty', { field: 'file' });
  if (st.size > CAP[kind]()) throw new ApiError(413, 'FILE_TOO_LARGE', `A ${kind} file may be at most ${Math.round(CAP[kind]() / 1024 / 1024)} MB`, { field: 'file' });

  const fh = await fs.open(tmpFile, 'r');
  const head = Buffer.alloc(16);
  await fh.read(head, 0, 16, 0);
  await fh.close();
  if (['image', 'font'].includes(kind) && ext !== '.svg' && !sniff(head, ext)) throw new ApiError(400, 'CONTENT_MISMATCH', `The file content is not a valid ${ext} file`, { field: 'file' });

  const meta = {
    id: o.id || uuid(), kind, name: String(o.name || path.basename(o.originalName, ext)).slice(0, 120), tags: (o.tags || []).map(String).slice(0, 12),
    ext, mime: mimeFor(`x${ext}`), size: st.size, file: `content${ext}`,
    license: String(o.license || '').slice(0, 300), sourceUrl: String(o.sourceUrl || '').slice(0, 500), attribution: String(o.attribution || '').slice(0, 300), allowedUse: String(o.allowedUse || '').slice(0, 300),
    createdAt: new Date().toISOString(), builtin: !!o.builtin, preview: {},
    ...(kind === 'video' ? { owner: cleanPerson(o.owner) } : {}),
  };
  if (!o.builtin && (kind === 'music' || kind === 'sfx' || kind === 'font' || kind === 'image') && !meta.license) {
    throw new ApiError(400, 'LICENSE_REQUIRED', 'Enter the licence (and source URL if any) for this asset so its allowed use is recorded', { field: 'license' });
  }
  meta.sha256 = await sha256File(tmpFile);

  if (o.dedupe) {
    // a source video is only reused for its own owner (or when nobody owns it), never handed to someone else
    for (const a of await listAssets({ kind, forPerson: cleanPerson(o.owner) })) if (a.sha256 === meta.sha256 && !a.builtin) { await fs.rm(tmpFile, { force: true }); return { meta: a, reused: true }; }
  }

  if (kind === 'image' && ext === '.svg') {
    const text = await fs.readFile(tmpFile, 'utf8');
    const why = validateSvg(text);
    if (why) throw new ApiError(400, 'UNSAFE_SVG', `This SVG was rejected: ${why}. Export a plain SVG without scripts or external links, or upload a PNG instead.`, { field: 'file' });
  }
  if (kind === 'font') {
    meta.family = String(o.family || path.basename(o.originalName, ext).replace(/[-_]+/g, ' ')).slice(0, 80);
    meta.weight = Number(o.weight) >= 100 && Number(o.weight) <= 900 ? Number(o.weight) : 400;
    meta.style = o.style === 'italic' ? 'italic' : 'normal';
  }
  try {
    if (kind === 'music' || kind === 'sfx') {
      const pm = assertUsableAudio(await probeMedia(tmpFile));
      meta.preview = { duration: pm.audioDuration, codec: pm.audioCodec };
    } else if (kind === 'video') {
      const pm = assertUsableVideo(await probeMedia(tmpFile));
      meta.preview = { duration: pm.duration, width: pm.width, height: pm.height, rotation: pm.rotation, sar: pm.sar, fps: pm.fps, hasAudio: pm.hasAudio, videoCodec: pm.videoCodec, audioCodec: pm.audioCodec };
      meta.preview.normFrames = await countNormalizedFrames(tmpFile, pm);
      meta._probe = pm;
    }
  } catch (e) {
    if (e instanceof RenderError) throw new ApiError(400, e.code, e.message, { field: 'file' });
    throw e;
  }

  const dir = assetDir(meta.id);
  if (await exists(dir)) throw new ApiError(409, 'ASSET_EXISTS', `Asset "${meta.id}" already exists and assets are immutable`);
  await fs.mkdir(dir, { recursive: true });
  await moveFileAtomic(tmpFile, path.join(dir, meta.file));
  if (kind === 'video') {
    const ok = await makeProxy(path.join(dir, meta.file), meta._probe, path.join(dir, 'proxy.mp4')).catch(() => false);
    meta.preview.proxy = ok ? 'proxy.mp4' : null;
    delete meta._probe;
  }
  if (o.licenseText) await fs.writeFile(path.join(dir, 'LICENSE.txt'), String(o.licenseText).slice(0, 50000));
  await writeJsonAtomic(path.join(dir, 'meta.json'), meta);
  return { meta, reused: false };
}

// ---------------------------------------------------------------- built-in library
/** Copies the starter fonts/icons into the store once (stable ids). Idempotent. */
export async function seedLibrary() {
  let added = 0;
  for (const e of await loadSeedLibrary()) {
    if (await exists(path.join(assetDir(e.id), 'meta.json'))) continue;
    const src = path.join(DIRS.seed, e.file);
    const tmp = path.join(DIRS.data, `.seed-${e.id}${path.extname(src)}`);
    await fs.mkdir(DIRS.data, { recursive: true });
    await fs.copyFile(src, tmp);
    const licenseText = await fs.readFile(path.join(DIRS.seed, e.licenseFile), 'utf8').catch(() => '');
    await createAsset(tmp, { ...e, originalName: path.basename(src), id: e.id, builtin: true, licenseText });
    added++;
  }
  return added;
}

/** A synthetic sample clip so a fresh install can preview and publish without uploading anything. */
export async function ensureDefaultSample() {
  const id = 'sample-default';
  if (await getAsset(id)) return id;
  await fs.mkdir(DIRS.data, { recursive: true });
  const tmp = path.join(DIRS.data, '.sample-default.mp4');
  const r = spawnSync(BIN.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=size=1080x1920:rate=30:duration=12`, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '12', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '22', '-c:a', 'aac', '-b:a', '96k', '-shortest', tmp], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`Could not generate the built-in sample clip: ${r.stderr}`);
  await createAsset(tmp, { id, originalName: 'sample.mp4', kind: 'video', name: 'Built-in sample clip (generated test pattern, 12 s)', tags: ['sample'], license: 'Generated by FFmpeg testsrc2 (no third-party content)', allowedUse: 'Free to use', builtin: true });
  return id;
}
