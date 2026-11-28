// Copies the pinned Anime.js bundle (and its licence) out of node_modules into composition/vendor so the
// renderer never needs a CDN or network at render time. Runs automatically after `npm ci` / `npm install`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'node_modules', 'animejs');
const dest = path.join(root, 'composition', 'vendor');
if (!fs.existsSync(src)) { console.log('vendor: animejs is not installed yet, skipping'); process.exit(0); }
fs.mkdirSync(dest, { recursive: true });
fs.copyFileSync(path.join(src, 'dist', 'bundles', 'anime.esm.min.js'), path.join(dest, 'anime.esm.min.js'));
fs.copyFileSync(path.join(src, 'LICENSE.md'), path.join(dest, 'LICENSE-animejs.md'));
const v = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8')).version;
console.log(`vendor: animejs ${v} -> composition/vendor/anime.esm.min.js`);
