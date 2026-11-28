// Loading of the files shipped in seed/: starter templates and the starter library (fonts + icons).
import fs from 'node:fs/promises';
import path from 'node:path';
import { DIRS } from './config.js';
import { mimeFor } from './composition-server.js';

export async function loadSeedTemplate(id) {
  const dir = path.join(DIRS.seed, 'templates', id);
  const read = (f) => fs.readFile(path.join(dir, f), 'utf8');
  const [html, css, js, config] = await Promise.all([read('template.html'), read('template.css'), read('template.js'), read('config.json')]);
  return { html, css, js, config };
}

export async function listSeedTemplateIds() {
  try {
    return (await fs.readdir(path.join(DIRS.seed, 'templates'), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch { return []; }
}

export async function loadSeedLibrary() {
  try { return JSON.parse(await fs.readFile(path.join(DIRS.seed, 'library-seed.json'), 'utf8')).entries; } catch { return []; }
}

/** Seed library as render-ready assets (absolute paths) for the CLI and tests. */
export async function loadSeedAssets() {
  const out = {};
  for (const e of await loadSeedLibrary()) {
    const file = path.join(DIRS.seed, e.file);
    out[e.id] = { ...e, path: file, mime: mimeFor(file) };
  }
  return out;
}
