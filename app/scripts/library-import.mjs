// Fills the shared library from approved sources. Run on the computer that holds the Studio's data folder
// (STUDIO_DATA_DIR is honoured); the web server does not need to be stopped.
//
//   npm run library -- list
//   npm run library -- import <pack-id> [--from <zip-or-folder>] [--limit N] [--dry-run] [--accept-license]
//                      [--skip-license-check] [--license CC0-1.0 --credit "Author"]    (custom collections)
//   npm run library -- fonts <family> [<family> ...]        pick Google/Fontsource families by name or id
//   npm run library -- fonts --search <text>                search the font catalogue
//   npm run library -- icons <name> [<name> ...]            Lucide icons by name (or: icons --search <text>)
//   npm run library -- commons --search <text> [--drawing]  search Wikimedia Commons
//   npm run library -- commons <File:Title.jpg> [...]       import chosen Commons files
//   npm run library -- credits <asset-id> [...]             credit lines for assets that need one
import { listPacks, importPack, importFontFamilies, importIcons, searchFontCatalog, searchIconCatalog, searchCommons, importCommons, creditsFor } from '../src/packs.js';

const args = process.argv.slice(2);
const cmd = args.shift();
const flags = {};
const rest = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('--')) {
    const k = args[i].slice(2);
    const takesValue = ['from', 'limit', 'license', 'credit', 'search', 'source-url'].includes(k);
    flags[k] = takesValue ? args[++i] : true;
  } else rest.push(args[i]);
}

let last = '';
const onProgress = (p) => {
  const line = p.message || (p.total ? `${p.done || 0}/${p.total}  added ${p.added || 0}, already there ${p.existing || 0}, rejected ${p.rejected || 0}` : '');
  if (line && line !== last) { last = line; process.stdout.write(`\r${line.padEnd(90)}`); }
};

function show(rep) {
  process.stdout.write('\r'.padEnd(95) + '\r');
  console.log(`${rep.name}${rep.dryRun ? ' (dry run)' : ''}`);
  if (rep.license) console.log(`  licence: ${rep.license.name}${rep.license.verified ? ' (checked on the source page)' : ''}`);
  console.log(`  added ${rep.added}, already in the library ${rep.existing}, duplicates of other files ${rep.duplicates}, rejected ${rep.rejected.length}${rep.wouldImport != null ? `, would import ${rep.wouldImport}` : ''}`);
  if (rep.note) console.log(`  note: ${rep.note}`);
  if (rep.samples?.length) console.log(`  e.g. ${rep.samples.slice(0, 6).join(', ')}`);
  for (const r of rep.rejected.slice(0, 15)) console.log(`  rejected ${r.name}: ${r.reason}`);
  if (rep.rejected.length > 15) console.log(`  ... and ${rep.rejected.length - 15} more (see data/library/reports/)`);
}

try {
  if (cmd === 'list') {
    for (const p of await listPacks()) console.log(`${p.id.padEnd(30)} ${p.group.padEnd(13)} ${String(p.installed).padStart(5)} in library  ${p.license.id}${p.needsFile ? '  (needs --from <zip>)' : ''}${p.license.approved ? '' : '  (needs --accept-license or a licence choice)'}\n${' '.repeat(31)}${p.name}`);
  } else if (cmd === 'import') {
    if (!rest[0]) throw new Error('Which pack? See: npm run library -- list');
    show(await importPack(rest[0], { from: flags.from, limit: flags.limit, dryRun: !!flags['dry-run'], acknowledge: !!flags['accept-license'], skipLicenseCheck: !!flags['skip-license-check'], licenseId: flags.license, attribution: flags.credit, sourceUrl: flags['source-url'], onProgress }));
  } else if (cmd === 'fonts') {
    if (flags.search) {
      const r = await searchFontCatalog({ q: flags.search, limit: 30 });
      for (const f of r.items) console.log(`${f.id.padEnd(28)} ${f.family.padEnd(28)} ${f.category.padEnd(12)} ${f.licenseId}${f.installed ? '  [installed]' : ''}`);
      console.log(`${r.total} match`);
    } else show(await importFontFamilies(rest, { onProgress, dryRun: !!flags['dry-run'] }));
  } else if (cmd === 'icons') {
    if (flags.search) {
      const r = await searchIconCatalog({ q: flags.search, limit: 60 });
      console.log(r.items.map((i) => `${i.name}${i.installed ? '*' : ''}`).join('  '), `\n${r.total} match (* = installed)`);
    } else show(await importIcons(rest, { onProgress, dryRun: !!flags['dry-run'] }));
  } else if (cmd === 'commons') {
    if (flags.search) {
      const r = await searchCommons({ q: flags.search, type: flags.drawing ? 'drawing' : 'photo', limit: 20 });
      for (const i of r.items) console.log(`${i.usable ? 'OK ' : 'NO '} ${i.title}\n     ${i.license || 'no licence'}${i.usable ? '' : `  (${i.reason})`}  ${i.width}x${i.height}  ${i.pageUrl}`);
    } else show(await importCommons(rest, {}));
  } else if (cmd === 'credits') {
    console.log((await creditsFor(rest)).join('\n') || 'None of these assets asks for a credit.');
  } else {
    console.log('Usage: npm run library -- list | import <pack> | fonts | icons | commons | credits   (see the header of scripts/library-import.mjs)');
    process.exitCode = cmd ? 1 : 0;
  }
} catch (e) {
  process.stdout.write('\r'.padEnd(95) + '\r');
  console.error(`${e.code ? `[${e.code}] ` : ''}${e.message}`);
  process.exitCode = 1;
}
