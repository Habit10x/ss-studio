// Assembles everything one render needs: the validated template + params, the source asset and every
// referenced library asset. Used by publish checks, previews, jobs and batch rows so they all behave alike.
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DIRS, BIN } from './config.js';
import { ApiError } from './errors.js';
import { requireAsset, assetFile, resolveAssets, fontAssetsForRender, fontFamilies, getAsset } from './library.js';
import { prepareRender } from './validation.js';
import { usedFontAssets, fontUseMatcher } from './font-use.js';
import { overridableSpecs } from '../shared/params.js';

/** Render-ready source object from a video asset. */
export async function loadSource(assetId) {
  const asset = await requireAsset(assetId, ['video']);
  const p = asset.preview || {};
  const file = assetFile(asset);
  return {
    asset,
    source: {
      path: file,
      meta: { hasVideo: true, width: p.width, height: p.height, rotation: p.rotation || 0, sar: p.sar || 1, duration: p.duration, fps: p.fps, hasAudio: !!p.hasAudio },
      normFrames: p.normFrames,
    },
    previewFile: p.proxy ? path.join(path.dirname(file), p.proxy) : file,
  };
}

const PLACEHOLDER = { number: '001', hookHtml: '', challengeHtml: 'Sample challenge text' };

/**
 * @param o.template  { html, css, js, config }
 * @param o.inputs    { number, hookHtml, challengeHtml }
 * @param o.layers    [{ name, values }] lowest precedence first
 * @param o.sourceAssetId
 * @param o.lenient   preview mode: a blank challenge is replaced by placeholder text instead of an error
 */
export async function assemble(o) {
  const { asset, source, previewFile } = await loadSource(o.sourceAssetId);
  const inputs = o.lenient && !String(o.inputs?.challengeHtml ?? '').trim() ? { ...o.inputs, challengeHtml: PLACEHOLDER.challengeHtml } : o.inputs;
  const knownFonts = await fontFamilies();
  const prep = await prepareRender({ template: o.template, inputs, layers: o.layers || [], sourceMeta: source.meta, knownFonts });
  const extra = [];
  const errors = [...prep.errors];
  let assets = await fontAssetsForRender(fontUseMatcher(o.template, prep.config, prep.params)); // only the families this render uses, not the whole library
  if (prep.config) {
    const specs = overridableSpecs(prep.config);
    for (const [k, v] of Object.entries(prep.params || {})) {
      if (specs[k]?.type === 'font' && typeof v === 'string') {
        if (!knownFonts.some((f) => f.toLowerCase() === v.toLowerCase())) errors.push({ code: 'MISSING_FONT', field: `params.${k}`, message: `${specs[k].label || k}: the font "${v}" is not in the shared library. Ask an administrator to import it (Shared library → Fonts).` });
      } else if (specs[k]?.type === 'asset' && typeof v === 'string') {
        const a = await getAsset(v);
        if (!a) errors.push({ code: 'MISSING_ASSET', field: `params.${k}`, message: `${specs[k].label || k}: the asset "${v}" does not exist in the library` });
        else if (specs[k].assetKind && !(specs[k].assetKind === 'music' ? ['music', 'sfx'] : [specs[k].assetKind]).includes(a.kind)) errors.push({ code: 'WRONG_ASSET_KIND', field: `params.${k}`, message: `${specs[k].label || k}: "${v}" is a ${a.kind}, expected ${specs[k].assetKind}` });
        else extra.push(v);
      }
    }
    extra.push(...(prep.config.requiredAssets || []), ...(prep.config.optionalAssets || []));
    for (const id of prep.config.requiredAssets || []) if (!(await getAsset(id))) errors.push({ code: 'MISSING_ASSET', field: 'config.requiredAssets', message: `The template needs the library asset "${id}", which is missing. Import it in the Shared Library.` });
  }
  assets = { ...assets, ...(await resolveAssets(extra)) };
  return { ...prep, ok: errors.length === 0, errors, template: o.template, inputs: prep.inputs || inputs, source, sourceAsset: asset, previewFile, assets };
}

/** sha256 of every asset that influences the render, for the immutable job / version snapshot. */
export function assetHashes(assembled) {
  const out = { [assembled.sourceAsset.id]: assembled.sourceAsset.sha256 };
  const cfg = assembled.config;
  const ids = new Set([...(cfg?.requiredAssets || []), ...(cfg?.optionalAssets || [])]);
  for (const v of Object.values(assembled.params || {})) if (typeof v === 'string' && assembled.assets[v]) ids.add(v);
  for (const a of usedFontAssets(assembled.assets, assembled.template, cfg || {}, assembled.params)) ids.add(a.id);
  for (const id of ids) if (assembled.assets[id]) out[id] = assembled.assets[id].sha256;
  return out;
}

let infoPromise;
/** Versions of the things a render depends on, stamped into every published template version. */
export function engineInfo() {
  infoPromise ||= (async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(DIRS.root, 'package.json'), 'utf8'));
    const ff = spawnSync(BIN.ffmpeg, ['-version'], { encoding: 'utf8' }).stdout?.split(/\r?\n/)[0] || 'unknown';
    return { dependencies: { animejs: pkg.dependencies.animejs, playwright: pkg.dependencies.playwright, express: pkg.dependencies.express }, ffmpeg: ff.replace(/ Copyright.*/, ''), node: process.version };
  })();
  return infoPromise;
}

export { PLACEHOLDER };
