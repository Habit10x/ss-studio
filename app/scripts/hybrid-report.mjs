// Which templates does the fast renderer build, and how much of each? Planning only: no frames are drawn and nothing is encoded
// (about a second per template). Use it to decide which kinds of template are worth teaching the fast renderer next.
//   node scripts/hybrid-report.mjs [--source samples/portrait.mp4] [--template T01,T03] [--param shrinkPercent=15 ...]
import { analyzeWithSeed, parseArgs } from './render-cli.mjs';
import { createCompositionServer } from '../src/composition-server.js';
import { closeBrowser } from '../src/renderer.js';
import { listSeedTemplateIds } from '../src/seed.js';

const a = parseArgs(process.argv.slice(2));
const source = a.source || 'samples/portrait.mp4';
const ids = a.template ? a.template.split(',') : await listSeedTemplateIds();
const params = Object.fromEntries(a.param.map((p) => { const i = p.indexOf('='); return [p.slice(0, i), p.slice(i + 1)]; }));
const comp = createCompositionServer({ port: 0 });
await comp.listen();
const rows = [];
try {
  for (const id of ids) {
    try {
      const r = await analyzeWithSeed({ template: id, source, params, number: '001', hook: 'Watch carefully', challenge: 'Sell me this pen.', comp, log: () => {} });
      rows.push({ template: id, fast: r.eligible ? 'yes' : 'no', steady: `${Math.round(r.coverage * 100)}%`, 'browser frames': r.eligible ? `${r.browserFrames}/${r.totalFrames}` : `-/${r.totalFrames}`,
        stretches: r.eligible ? Object.entries(r.kinds).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ') : '', why: r.eligible ? '' : r.reason });
    } catch (e) { rows.push({ template: id, fast: 'error', steady: '', 'browser frames': '', stretches: '', why: String(e.message).split('\n')[0] }); }
  }
} finally { await closeBrowser(); await comp.close(); }
console.table(rows);
