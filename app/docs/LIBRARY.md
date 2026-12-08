# Shared Library: fonts, sounds, animations, images

The library holds everything a template can use besides the source video. Every asset has a stable id, a licence record
(licence, source, credit line, allowed use) and a sha256, and is never changed after import. This page explains how it is
filled, how a template and a CSV use it, and how to add a new source.

## What is in it, and how it gets there

| Kind | Source | Way in |
|---|---|---|
| Fonts | Google Fonts, through the Fontsource catalogue (about 2,000 families) | Pack **fonts-starter** (59 popular families, regular and bold), or pick any family in *Fonts → Find more fonts* |
| Animations | Animate.css (97 presets) | Pack **animate-css**. Anime.js itself is installed once with the app (`composition/vendor`) |
| Sound effects | Kenney (CC0), OpenGameArt (CC0), Wyzowl | Packs `kenney-*`, `oga-sfx-*`, `wyzowl-sfx-kit` |
| Music | OpenGameArt CC0, Kenney Music Jingles, your own CC0 / CC BY collections | Packs `oga-music-*`, `kenney-music-jingles`, `custom-music` |
| Icons | Lucide (about 2,450) | Pack **lucide-all**, or pick icons in *Images → Find icons* |
| Illustrations | Open-source SVG / PNG collections you download | Pack **custom-illustrations** (you choose the licence) |
| Photos, drawings | Wikimedia Commons | Search and select in *Images → Find photos and drawings* |
| Your own files | Uploads | *Import one external file* in each tab (unchanged) |

Importing is for administrators (anyone, when employee accounts are off). Imports run on the server in the background and
the drawer shows progress. Running an import again only adds what is missing.

```
npm run library -- list                                   all packs and how much of each is imported
npm run library -- import fonts-starter
npm run library -- import oga-sfx-100-v2
npm run library -- import animate-css --accept-license    Hippocratic License 2.1: read it once, then confirm
npm run library -- import kenney-ui-audio --from ~/Downloads/kenney_ui-audio.zip
npm run library -- import custom-illustrations --from ./svgs.zip --license CC0-1.0
npm run library -- import custom-music --from ./tracks --license CC-BY-4.0 --credit "Jane Doe"
npm run library -- fonts --search "bebas"      /   npm run library -- fonts "Bebas Neue" Oswald
npm run library -- icons --search arrow        /   npm run library -- icons rocket zap
npm run library -- commons --search "red panda"   /   npm run library -- commons "File:Red Panda.jpg"
npm run library -- credits commons-18531440 ...
```

Add `--dry-run` to see what would be imported and `--limit 5` to try a few files first. The command uses the same data
folder as the server (`STUDIO_DATA_DIR`) and can run while it is up. Every import writes a report to `data/library/reports/`.

## Rules every import follows

* **Licences.** A pack names its licence. Approved without asking: CC0, public domain, CC BY 2.0 to 4.0, OFL, Apache-2.0,
  UFL, MIT, ISC, Unlicense. Anything else (Wyzowl's own terms, Animate.css' Hippocratic License) needs an explicit
  confirmation (`--accept-license`, or the checkbox in the Packs tab). Share-alike (CC BY-SA) and non-commercial files are
  never imported in bulk.
* **Licence re-check.** Packs downloaded from a page that states the licence (OpenGameArt, Kenney) read that page again at
  import time and stop if it no longer says CC0. `--skip-license-check` exists for the command line only.
* **Credit lines.** CC BY assets carry `attributionRequired` and a credit line. The asset card has *Copy credit line*;
  `POST /api/library/credits { assetIds }` or `npm run library -- credits <ids>` returns the lines for a video description.
* **Safety.** SVGs with scripts, event handlers or external links are rejected one by one; motion presets are checked to
  contain animation data only; remote downloads go through the same public-address-only fetcher as URL import.
* **Duplicates.** The same bytes are stored once, whatever the file is called or which pack it came in.
* **Ids.** `font-<family>-<weight>`, `icon-<name>`, `anim-<name>`, `commons-<page id>`, and `<pack prefix>-<file name>` for
  sound packs (for example `sfx-oga100v2-door-01`). Readable, so a CSV can name them, and stable, so a re-run adds nothing.
* **Sound levelling.** Pack audio is measured once. Music is matched to -14 LUFS, a short effect to a -3 dBFS peak, never
  past -1 dBFS and never more than 12 dB up. The file is untouched; the gain (`gainDb`) is applied when the audio is mixed,
  on top of the template's volume. Files you upload yourself are not levelled.

## Using assets in a template

Fonts: write the family in CSS, or let editors choose it with a `font` parameter.

```json
{ "key": "headlineFont", "label": "Headline font", "type": "font", "default": "Anton" }
```
```css
#headline { font-family: var(--p-headlineFont), sans-serif; }
```

Only the families a template really uses are loaded and sent to render helpers (whole-word match, so "Inter" is not
triggered by "international"). Choosing a family that is not imported is refused with an error that names it.

Animations: offer a choice with an asset parameter of kind `motion`, then play it paused and seek it in `renderAt`.

```json
{ "key": "hookMotion", "label": "Hook entrance", "type": "asset", "assetKind": "motion", "default": "anim-fade-in-down" }
```
```js
let hookAnim;
export function setup(ctx) { hookAnim = ctx.animate(hook, ctx.params.hookMotion); }          // paused at time 0
export function renderAt(t, ctx) { hookAnim.currentTime = Math.max(0, (t - revealAt) * 1000); }
```

Sounds: `musicId` and `sfxId` already exist on every template. Any `asset` parameter with `assetKind: "sfx"` works the same way.

## In a CSV

| Column | Meaning |
|---|---|
| `music_id` | A music (or sound) asset id, or `NONE` |
| `sfx_id` | A sound-effect id, or `NONE` |
| `params.headlineFont` | A font family, for a template with a `font` parameter |
| `params.hookMotion` | A motion preset id, for a template with a motion parameter |

Ids are shown on every asset card (*Copy asset id*) and are searchable in the library.

## Adding a source

A pack is one JSON file in `seed/packs/`, checked when the server starts. For a ZIP:

```json
{
  "schemaVersion": 1, "id": "oga-sfx-example", "name": "Example SFX", "group": "sfx", "kind": "sfx",
  "pageUrl": "https://opengameart.org/content/example",
  "source": { "type": "url-zip", "url": "https://opengameart.org/sites/default/files/example.zip" },
  "license": { "id": "CC0-1.0", "attribution": "OpenGameArt.org contributors (CC0)" },
  "licenseCheck": { "url": "https://opengameart.org/content/example", "pattern": "field-name-field-art-licenses[\\s\\S]{0,400}CC0" },
  "idPrefix": "sfx-example", "tags": ["cc0"], "select": { "include": ["**/*.ogg"], "maxFiles": 500 }
}
```

`source.type` is `url-zip`, `manual-zip` (the administrator downloads the ZIP, for sites that block scripts or hand out
short-lived links: Kenney, Wyzowl), `fontsource`, `lucide` or `animate-css`. `license.ask: true` lets the administrator choose
the licence from the approved list (collections you bring yourself). A licence outside the approved list needs
`license.name` and `license.url` and is confirmed by hand on every import. The code is in `src/packs.js`.

## Notes

* **Render helpers** pick up the new runner (`ctx.animate`) and the sound gain through the normal helper self-update. A
  helper that has not updated yet renders a pack sound at its unlevelled volume and fails a template that calls
  `ctx.animate` with a clear "not a function" error.
* **Where the files live.** Imported files go to `data/assets` (not into git, not into the Docker image). On a hosted server
  keep `data/` on a persistent volume, then import once. Helpers download only the assets a video needs, by hash.
* **Not verified at the time of writing.** Wyzowl's terms (its site blocks scripted access): an administrator reads them
  before confirming. Kenney's zips are manual because its download links are short-lived. Animate.css' Hippocratic License 2.1
  allows free use with conditions (human-rights clause, attribution): have someone read it once.
