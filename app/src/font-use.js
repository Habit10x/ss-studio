// Which library fonts does a template actually use? One rule for the renderer, the helper job spec and the job's
// asset hashes, so they can never disagree.
//
// A font family counts as used when the template lists it in config.fonts, when a parameter (a "font" parameter,
// for example) has exactly that family as its value, or when its name appears as a whole word in the template's
// HTML, CSS or JS. Whole word matters once the library holds hundreds of families: "Inter" must not match the word
// "international", nor "Lora" the word "explorations".

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** @returns {(family: string) => boolean} */
export function fontUseMatcher(template, config, params) {
  const hay = `${template?.css || ''}\n${template?.html || ''}\n${template?.js || ''}`.toLowerCase();
  const wanted = new Set((config?.fonts || []).map((f) => String(f).toLowerCase()));
  for (const v of Object.values(params || {})) if (typeof v === 'string') wanted.add(v.trim().toLowerCase());
  const memo = new Map();
  return (family) => {
    if (!family) return false;
    const f = String(family).toLowerCase();
    if (wanted.has(f)) return true;
    if (memo.has(f)) return memo.get(f);
    let hit = false;
    if (hay.includes(f)) hit = new RegExp(`(?<![\\w-])${esc(f).replace(/\s+/g, '\\s+')}(?![\\w-])`, 'i').test(hay);
    memo.set(f, hit);
    return hit;
  };
}

/** Ids of the font assets (in an id -> asset map) that the template uses. */
export function usedFontAssets(assets, template, config, params) {
  const used = fontUseMatcher(template, config, params);
  return Object.values(assets).filter((a) => a.kind === 'font' && a.family && used(a.family));
}
