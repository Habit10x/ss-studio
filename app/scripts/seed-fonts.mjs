// Copies the starter fonts (Inter, Manrope, DM Sans, Anton: SIL OFL 1.1) and four Lucide icons (ISC) from
// their npm packages into seed/, together with their licence texts, and writes seed/library-seed.json.
// The packages are devDependencies only; at runtime the app reads the copies in seed/.
// Nothing here is redistributed standalone: licence text travels with every file.
import fs from 'node:fs';
import path from 'node:path';
import { DIRS } from '../src/config.js';

const nm = path.join(DIRS.root, 'node_modules');
const seed = DIRS.seed;
const FONTS = [
  { slug: 'inter', pkg: '@fontsource/inter', family: 'Inter', weights: [400, 700, 800], url: 'https://fonts.google.com/specimen/Inter' },
  { slug: 'manrope', pkg: '@fontsource/manrope', family: 'Manrope', weights: [400, 700, 800], url: 'https://fonts.google.com/specimen/Manrope' },
  { slug: 'dm-sans', pkg: '@fontsource/dm-sans', family: 'DM Sans', weights: [400, 700], url: 'https://fonts.google.com/specimen/DM+Sans' },
  { slug: 'anton', pkg: '@fontsource/anton', family: 'Anton', weights: [400], url: 'https://fonts.google.com/specimen/Anton' },
];
const ICONS = ['pause', 'rewind', 'link', 'audio-lines', 'play'];

const entries = [];
for (const f of FONTS) {
  const outDir = path.join(seed, 'fonts', f.slug);
  fs.mkdirSync(outDir, { recursive: true });
  const licenseSrc = path.join(nm, f.pkg, 'LICENSE');
  fs.copyFileSync(licenseSrc, path.join(outDir, 'LICENSE.txt'));
  const licenseText = fs.readFileSync(licenseSrc, 'utf8');
  const attribution = licenseText.split('\n').find((l) => /^copyright/i.test(l.trim()))?.trim() || `${f.family} authors`;
  for (const w of f.weights) {
    const file = `${f.slug}-latin-${w}-normal.woff2`;
    fs.copyFileSync(path.join(nm, f.pkg, 'files', file), path.join(outDir, file));
    entries.push({
      id: `font-${f.slug}-${w}`, kind: 'font', name: `${f.family} ${w}`, family: f.family, weight: w, style: 'normal',
      tags: ['font', 'sans', 'latin'], file: `fonts/${f.slug}/${file}`, licenseFile: `fonts/${f.slug}/LICENSE.txt`,
      sourceUrl: f.url, license: 'SIL Open Font License 1.1', attribution,
      allowedUse: 'Free for personal and commercial use, including text rendered into video. Do not sell the font files on their own.',
    });
  }
}

const iconDir = path.join(seed, 'icons');
fs.mkdirSync(iconDir, { recursive: true });
fs.copyFileSync(path.join(nm, 'lucide-static', 'LICENSE'), path.join(iconDir, 'LICENSE.txt'));
for (const name of ICONS) {
  fs.copyFileSync(path.join(nm, 'lucide-static', 'icons', `${name}.svg`), path.join(iconDir, `${name}.svg`));
  entries.push({
    id: `icon-${name}`, kind: 'image', name: `Lucide ${name}`, tags: ['icon', 'lucide', name], file: `icons/${name}.svg`, licenseFile: 'icons/LICENSE.txt',
    sourceUrl: `https://lucide.dev/icons/${name}`, license: 'ISC', attribution: 'Lucide Icons and Contributors',
    allowedUse: 'Free for commercial use. Keep the ISC licence notice with redistributed copies.',
  });
}

fs.writeFileSync(path.join(seed, 'library-seed.json'), JSON.stringify({ schemaVersion: 1, entries }, null, 2));
console.log(`seeded ${entries.filter((e) => e.kind === 'font').length} fonts and ${entries.filter((e) => e.kind === 'image').length} icons into seed/`);
