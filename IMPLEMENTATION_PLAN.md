# SpeakSharp Studio: Implementation Plan

Status: draft for owner review · Date: 2026-11-28 · Based on: everything in `res/` (PRD, agent instructions, Studio.html, templates T01/T02, batch CSV, library manifest, 4 reference images)

---

## Implementation status (added after the build)

Phases 0–6 were implemented in [`app/`](app/README.md). What ran and what did not is recorded in [`app/TEST_REPORT.md`](app/TEST_REPORT.md); the plan below is kept as written so you can compare.

**Decisions taken (the defaults in section 9, since no other answer was given):**

| # | Decision | What happened |
|---|---|---|
| D1 | Ship T01/T02 first, T03 in Phase 6 | `getSourceSegments` was reserved in Phase 1; **T03 "Freeze & rewind"** (reference creative, image 1) was built in Phase 6 and verified frame-exact |
| D2 | Build in `app/`, leave the Python scaffold | Done. `pyproject.toml`, `src/`, `.python-version` and the root `.gitignore` are untouched; nothing was deleted |
| D3 | `color` + nullable `asset` param types, `highlightColor` | Done (T01, T02, T03 use `highlightColor`; T01 also has a `transitionStyle` select) |
| D4 | Relative paths from `inputs/` | Done, and both `inputs/x.mp4` (as in the example CSV) and `x.mp4` work. Remote URLs are on, with full SSRF controls |
| D5 | Node v26.1.0 accepted | It ran everything. Whether it is an LTS line was not independently confirmed |
| D6 | No git commit | Nothing was committed |

**Where the build differs from the plan above:**

* Output frames are **piped** into FFmpeg (no second PNG spool on disk); only the decoded source frames are spooled. Capture uses CDP `captureScreenshot` with `optimizeForSpeed`, and the runner waits **two animation frames** before every capture (found in the Phase 0 spike: without it ~30–45 % of fresh renders differed).
* `archiver` was dropped (every version carried advisories) for a small dependency-free ZIP writer; ZIPs are split into ~3.5 GB parts.
* The publish flow is **check, review three frames, confirm, publish** (extra endpoints `publish-check`, `checks/<name>.png`), and Template Studio also has *Render sample clip* (preview quality, never a deliverable).
* Starter fonts and icons come from `@fontsource/*` and `lucide-static` (copied into `seed/` with their licence texts).
* Bugs found by the acceptance tests and fixed are listed in `TEST_REPORT.md` (audio shorter than video, cancel leaving a temp file, cross-drive move, and others).

**Still open:** human visual approval of the MP4s, a listening test, cross-platform runs and large-batch benchmarks (see the README "Not done" list).

---

## 0. TL;DR

1. **What we build:** a local-first "creative compiler". HTML/CSS/JS templates are rendered frame by frame by Playwright + Chromium, and FFmpeg encodes the frames and mixes the audio into a 1080×1920, 30 fps H.264/AAC MP4. Node.js + Express, plain HTML/JS UI, no database, no AI inside the app.
2. **Two workspaces:** Template Studio (author, preview, publish immutable versions) and Video Studio (single job and CSV batch, per-job overrides that never touch the master). The Shared Library is a drawer.
3. **Build order:** prove the render pipeline with a CLI and a generated test clip *before* any UI. The first real MP4 comes before the first screen.
4. **The reference creative (image 1) is not what the PRD's T01 does.** It has freeze, rewind and replay, which the PRD's engine contract cannot express. This needs an owner decision (D1, section 3). The plan reserves the contract hook now so it is not a rewrite later.
5. **Environment is mostly ready:** Node, FFmpeg 9.0.1 (libx264 + aac) and ffprobe are installed. Playwright Chromium is not. The repo scaffold is Python/uv, which contradicts the Node stack (D2).

The PRD calls four hours a target for a vertical slice, not a guarantee. Phases 0 and 1 (determinism, audio mix) carry the schedule risk, so budget generously there.

---

## 1. What we are building

### 1.1 Three levels of customization (image 4, "most important architectural decision")

| Level | What it is | Changes when | Lives in |
|---|---|---|---|
| 1. Rendering engine | Understands elements, positioning, animation, video, audio, timing, rendering | Built once | `app/` code, stamped as `engineVersion` |
| 2. Creative template | Default sequence, design, animation, music, text positions, CTA | A new creative format is made | Template versions (`html/css/js/config`) |
| 3. Individual video overrides | Text, shrink %, position, music, colour, timing per video | Video to video | Job params (+ optional job-only code copies) |

All three levels resolve into one frozen **job snapshot**. Masters never change from job edits.

### 1.2 Pipeline (image 2, matches PRD section 8)

```
SpeakSharp Studio UI   (visual settings, templates, live preview)
        |
HTML + CSS  /  JavaScript     (look and layout / timeline, animation, logic)
        |
Playwright + Chromium         (renders the composition frame by frame -> PNG)
        |
FFmpeg                        (normalize source, composite, music, SFX, encode)
        |
Final MP4  1080x1920 · 30 fps · H.264 + AAC
```

Technology responsibilities follow image 3: HTML = elements, CSS = positioning/typography/colour, JS = timeline and animation logic, JSON = template and per-video settings, Node = local app, Playwright = frames, FFmpeg = MP4 and all audio. "No PHP, no Python, no React, no database initially, no paid APIs."

---

## 2. Material reviewed

| File | What it gave us |
|---|---|
| `res/PRD.md` | Scope, screens, data model, authoring contract, param/batch semantics, library rules, render pipeline, API, security, schedule, acceptance tests A01–A12 |
| `res/AGENT_INSTRUCTIONS.md` | Build rules: read PRD first, Studio.html is UX reference only, fix T01/T02 against the contract, smoke test with `testsrc2` + sine before UI, no AI APIs, never run spreadsheet code, document pass/fail honestly |
| `res/Studio.html` | Clickable prototype: 3-column layout (list / editor / preview), code tabs, config-generated controls, library drawer, CSV table, sandboxed `srcdoc` preview. **No** real render, versioning, jobs or progress |
| `res/templates/T01, T02` | Four-file starter templates (Web Animations API, not Anime.js) |
| `res/batch_example.csv` | Standard batch columns and a `params.*` / `overrides_json` example |
| `res/library_manifest.json` | Link-only catalogue (Anime.js, Google Fonts, Lucide, Freesound, Mixkit, Pixabay, Pexels, Unsplash); no bundled assets |
| 4 WhatsApp images | (1) the target creative sequence, (2) the architecture stack, (3) the tech/responsibility table, (4) the three customization levels |

Environment found on this machine (2026-11-28):

| Item | Status |
|---|---|
| Node / npm | v26.1.0 / 11.13.0. Confirm it is an LTS line (PRD says LTS) and record it in `engines` |
| FFmpeg / ffprobe | 9.0.1 (gyan full build, via WinGet). `libx264`, `aac`, `amix`, `alimiter`, `adelay`, `aresample`, `testsrc2`, `sine` all present |
| Playwright Chromium | **not installed** (no `ms-playwright` cache) |
| Disk | D: has about 53 GB free |
| Repo | Untracked only, no commits. Branch is `master`, main branch is `main` |

Candidate pins (registry check 2026-11-28, re-verify at install): `animejs 4.5.0` (MIT), `playwright 1.65.1`, `express 5.3.0`, `csv-parse 7.0.3`, `busboy 1.6.0` (uploads), `ipaddr.js 2.5.0` (SSRF checks), `sanitize-html 2.18.2` (optional). SheetJS CE must come from the official SheetJS distribution, **not** the stale npm `xlsx` package. XLSX is deferred anyway.

---

## 3. Analysis: findings that change the plan

These are conflicts or gaps between the resources. Each has a recommended resolution so work is not blocked. Items marked **Decision** need the owner's confirmation.

### D1 (High) The reference creative needs freeze / rewind, and the contract cannot express it

Image 1 is the creative the team actually wants. Compared with the PRD's T01:

| # | Time | Image 1 | Supported by PRD T01 / engine contract? |
|---|---|---|---|
| 1 | 0:00–0:02 | Original clip, original hook text, full screen, no branding | Yes (pre-reveal stage) |
| 2 | 0:02–0:03 | Freeze / subtle slow-mo at an interesting moment, "Freeze for a moment…" | **No** (source frame index always equals output frame index) |
| 3 | 0:03–0:04 | Blurred frozen frame; badge "Challenge #480" + question appear from centre | Partial (no blur, enters from top not centre) |
| 4 | 0:04–0:05 | Short **rewind** (0.5–1.5 s), "REPLAYING…" | **No**, and the PRD says "do not reset video playback at reveal" |
| 5 | 0:05–0:14 | Clip plays, challenge pinned at top, video below | Yes (shrunk state) |
| 6 | 0:14+ | Final frame, "YOUR TURN!", link pill ("See others responses → Link in bio") | Partial (PRD CTA is a plain dark card) |

**Recommendation.** V1 ships T01 and T02 exactly as the PRD defines them, because that is the PRD's definition of done (A03 requires continuous playback with no jump). The engine contract gets one **optional** extension, designed in Phase 1 so T03 needs no engine rewrite:

```js
// optional template export; default = identity (PRD behaviour unchanged)
export function getSourceSegments(ctx) {
  // [{ outStart, outEnd, srcStart, srcEnd, audio: 'play' | 'mute' }]  (seconds)
  // srcStart < srcEnd  -> normal play      srcStart > srcEnd  -> rewind
  // srcStart == srcEnd -> freeze           audio 'mute' during freeze/rewind by default
}
```

The renderer uses the segment list for both the per-frame source index and the original-audio track (`atrim` + `asetpts` + `concat`), so picture and sound cannot drift. `getDuration` may then exceed `source.duration + ctaDuration`. **T03 "Freeze & Rewind"** (blur, "REPLAYING…" label, pause/rewind icons, "YOUR TURN!" CTA) is built in Phase 6. **Decision:** if T03 is the real first production template, pull Phase 6 forward right after Phase 1.

### D2 (High) Repo scaffold is Python; the stack is Node

`pyproject.toml`, `.python-version`, `src/speaksharp_studio/__init__.py`, the Python `.gitignore` and the placeholder `README.md` came from `uv init`. Image 3 says "No Python", and the PRD stack is Node + Express.

**Recommendation.** Per AGENT_INSTRUCTIONS ("build the actual local app in a new folder") create `app/` at the repo root with the PRD folder layout inside it, and leave `res/` untouched as the source of truth. The Python scaffold is dead weight; remove it and replace `.gitignore` for Node **only after the owner agrees** (nothing is committed yet, so it is not recoverable from git).

### D3 (Medium) Level-3 overrides in image 4 are not all expressible in the PRD config

| Image 4 override | PRD mapping | Gap and resolution |
|---|---|---|
| Hook duration (5s / 3s / 7s) | `params.revealTime` | None |
| Video shrink | `shrinkPercent` | None |
| Text top margin | `challengeTop` | None |
| Corner radius | `cornerRadius` | None |
| **Highlight colour** | none (T01 hardcodes `#ffda45`) | Add a `color` param type (validated `#rgb/#rrggbb`) and a `highlightColor` param in T01; engine exposes every param as a CSS variable `--p-<key>` on `#stage` |
| **Transition: Smooth / Spring** | none | PRD forbids a *global* animation picker, but says a template may declare any typed param it consumes. T01 declares `transitionStyle` select (`smooth`, `spring`); the choice stays inside the template's JS |
| **Background music** (Suspense / Cinematic / None) | `music_id` / `params.musicId` | Treat `musicId` / `sfxId` as reserved engine params of nullable type `asset`, chosen from the Music/SFX library; `NONE` disables, blank inherits |

### D4 (Medium) `batch_example.csv` has `video_url = inputs/video1.mp4`, a relative path, not a URL

PRD allows uploads and direct HTTP(S) media URLs only. **Recommendation:** also accept a relative path resolved against a dedicated `app/inputs/` folder (traversal-checked, extension and size checked) and treat it as a local import. Everything else is a direct HTTP(S) URL, and remote import stays **disabled until the SSRF checks in section 6.6 pass**. Row errors use `{code, message, field, row}`.

Other CSV details to lock: `template_version` column is optional (blank = latest published); `challenge_number` is always text (`001` stays `001`; warn if XLSX turned it into a number); empty numeric cell inherits, `0` is valid; `music_id` blank inherits, `NONE` disables; the standard columns `music_id` → `params.musicId`.

### D5 (Medium) Studio.html is a UX reference only; do not port its code

| Prototype behaviour | Problem | Production approach |
|---|---|---|
| Template JS is a classic script with `function setup` | PRD contract is an ES module with `export` | Runner loads it with `import()` from a server-served URL |
| `setRichText` allows any `style` that does not match `url\|expression` | Allows `position:fixed`, huge fonts, etc. PRD says "safe color/font styles only" | Real allowlist parser: tags `span b strong em br`; style props `color`, `font-weight`, `font-style`, `text-decoration`; value-validated; drop `script`/`style` contents entirely instead of showing them as text; sanitize on the server **and** in the runner |
| Unknown tags are replaced by their `textContent` | A `<script>` body would be shown as text | Drop the node |
| Preview seeks a `<video>` element (approximate) | Export uses exact PNG frames | Preview and export share `runner.html` + the same `renderAt`; **A11 compares exported keyframes**, so frame-accurate preview is "Render sample frame" |
| State in `localStorage` | PRD wants server JSON files | `data/` on disk, atomic writes |
| CDN-free but no libraries | Needs pinned Anime.js | Vendored copy in `composition/vendor/` |

Keep from the prototype: the three-column layout, nav buttons, tab names (HTML/CSS/JS/JSON), config-generated controls, library drawer with tabs and search, the "published versions are immutable" note, the CSV table, and the `sandbox="allow-scripts"` iframe approach.

### D6 (Medium) Defects in the starter templates T01 / T02

Fix during Phase 1 ("validate and fix them against the contract"):

1. `t >= ctx.source.duration` is a float comparison. Use a half-frame epsilon (`t >= duration - 0.5/fps`).
2. Yellow `#ffda45` is hardcoded in CSS (D3). Replace with `var(--p-highlightColor, #ffda45)`.
3. `font-family: Inter` has no `@font-face`, so it silently falls back to Arial. Import Inter via the library as a local WOFF2 with licence text, and show a "font missing" warning (A08).
4. A two-line challenge can collide with the shrunk video (default video top is about 332 px, challenge starts at 120 px). Add an overflow check that flags it (A05), do not auto-fix.
5. `musicId` / `sfxId` default to `null`: validation needs a nullable `asset` type (D3).
6. `getAudioEvents` emits the music event even when `musicVolume` is 0. The engine must drop zero-volume events (A06).
7. The reveal clamp (`min(revealTime, max(0, duration - transitionDuration))`) is duplicated in template code. The engine pre-clamps and reports the adjustment; keep the template clamp as harmless redundancy.
8. T01 and T02 share identical JS and differ only in config (`direct:true`, `revealTime:0`). That is intentional, so keep it.
9. T02's `defaults` contain keys that are not in `editableParameters` (`revealTime`, `hookPosition`, `transitionDuration`, `videoY`, `direct`, ...). The PRD says overrides must be "declared params" and rejects unknown ones, so the plan treats **only `editableParameters` keys as overridable** from the UI, `params.*` columns and `overrides_json`. A non-blank `params.revealTime` on a T02 row is therefore a row error (blank inherits). Confirm this reading when reviewing.

### D7 (Low) Smaller items

- **Anime.js vs WAAPI.** The PRD names Anime.js v4 (pinned); the starters use native WAAPI. Support both. Vendor `animejs 4.5.0`, keep starters on WAAPI. Spike in Phase 0 whether Anime's global engine loop must be stopped so only explicit `seek()` drives state (the export contract forbids `requestAnimationFrame` and timers).
- **Disk budget.** A 1080×1920 PNG of natural footage is roughly 2–4 MB. A 15 s clip plus 3 s CTA is 540 frames, so about 1–2 GB of source spool per job. Plan: downscale-only to cover 1080×1920, bounded per-job spool, cleanup in `finally`, and cap total duration (default 180 s).
- **Output frames.** Pipe screenshots into FFmpeg via `image2pipe` (PNG) instead of a second disk spool. Halves disk, avoids Windows Defender scanning thousands of files. Fall back to disk with `--keep-frames` for debugging. Benchmark in Phase 0.
- **Windows specifics.** Process-tree kill with `taskkill /T /F`; `fs.rename` over an existing file can fail with `EPERM`, so write temp then rename with retry; `FFMPEG_PATH` / `FFPROBE_PATH` env overrides because the binaries live under a WinGet path; argument arrays everywhere, never shell strings.
- **Playwright gotcha.** Never pass `animations: 'disabled'` to `page.screenshot`; it would finish/cancel our paused animations. Use the default (`allow`).

---

## 4. Architecture and locked decisions

### 4.1 Folder layout (inside `app/`)

```
app/
  package.json  package-lock.json            pinned, no ^ ranges
  src/
    server.js        Express app (admin origin), routing, JSON envelope, origin/CSRF checks
    composition-server.js   second listener (separate origin) serving runner + job assets
    store.js         atomic JSON read/write (temp -> rename), UUID ids
    validation.js    config schema, param resolver, template compile/lint, publish checks
    sanitize.js      rich-text allowlist (shared with runner)
    assets.js        upload, hash, library registry, licence records, safe URL import
    renderer.js      job runner: ffprobe -> normalize -> Playwright -> FFmpeg -> verify
    ffmpeg.js        ffprobe/ffmpeg wrappers, audio filter-graph builder (arg arrays only)
    batch.js         CSV parse/validate/expand, sequential queue, retry, ZIP (later)
    security.js      path guards, MIME/ext/size, DNS/IP checks, Origin check
  public/            index.html  studio.js  styles.css      (admin UI)
  composition/       runner.html runner.js vendor/anime.esm.min.js  (pinned, offline)
  data/
    templates/{id}/draft/ , versions/{v}/
    assets/{id}/       jobs/{id}/       batches/{id}/
  outputs/
  inputs/            local import folder for CSV relative paths (D4)
  seed/              T01, T02 (fixed copies), library_manifest.json, fonts + licences
  samples/           generated test clips, sample CSV
  scripts/           smoke.mjs  make-clips.mjs  render-cli.mjs  acceptance/*.mjs
```

Two listeners, both bound to `127.0.0.1`: admin (`:3000`) and composition (`:3001`). Different origins means template code never shares an origin, cookies or privilege with the admin UI.

### 4.2 Engine contract (PRD section 5, plus one optional hook)

Template files: `template.html` (fragment), `template.css`, `template.js` (ES module), `config.json`.
Exports: `setup(ctx)`, `renderAt(t, ctx)`, `getDuration(ctx)`, `getAudioEvents(ctx)`, and optional `getSourceSegments(ctx)` (D1).
Context: `{stage, frame, inputs:{number,hookHtml,challengeHtml}, params, source:{duration,width,height,hasAudio}, assets, assetUrl, setRichText}`.

Hard rules the engine enforces or lints: no wall clock, `Math.random`, `Date`, timers, `requestAnimationFrame`, network, or Node APIs inside export; `renderAt` is a pure function of `t` and `ctx` (scrub-order independent); setup runs once per job; the engine owns source frames, original audio and encoding; `t = i/30`, Anime.js seeks in **milliseconds**.

### 4.3 Data model (JSON on disk, atomic writes)

- **Template draft:** `id, name, html, css, js, config, sampleAssetId, sampleInputs`.
- **Published version:** immutable snapshot + `engineVersion`, asset hashes, dependency versions. Editing a published template creates a draft from that version; publish increments the version; archive hides it from new jobs but never deletes referenced versions.
- **Job:** `id, templateId, version, code snapshot, inputs, params, assetIds, outputSettings, state, logs, timestamps, outputFilename`. State machine: `draft → queued → rendering → completed | failed | cancelled`.
- **Asset:** `id, kind, name, tags, path, sha256, sourceUrl, license, attribution, allowedUse, previewMeta`. Referenced by stable ID only; templates use `ctx.assetUrl(id)`, never filesystem paths.

### 4.4 Parameter resolution (one object, last edit wins visibly)

```
template defaults  <  standard param columns / UI controls  <  overrides_json / advanced JSON edits
        -> one resolved params object -> validate -> effective settings shown before render
```

Validation rejects: duplicate keys, invalid defaults, unknown param overrides (a key is overridable only if it is declared in `editableParameters`; keys that exist only in `defaults` are template-internal), non-finite numbers, invalid enums, out-of-range values. Types: `number, range, select, checkbox, text` plus the new `color` and nullable `asset` (D3). Config schema changes regenerate controls, keep compatible values and warn about dropped fields. Code overrides replace single files, never concatenate. Reset restores the snapshot.

Short-video policy: `revealTime` clamps to `max(0, duration - transitionDuration)` and the adjustment is reported. `0` means immediate reveal. Blank hook hides the hook but not the opening stage. Blank challenge is an error.

### 4.5 API (PRD section 9)

Envelope: `{ok, data, error:{code,message,field,row}}`; HTTP 400/404/409/500.

| Area | Endpoints |
|---|---|
| Templates | `GET/POST /api/templates`, `PUT /api/templates/:id/draft`, `POST /api/templates/:id/publish`, `GET /api/templates/:id/versions/:v` |
| Assets | `GET/POST /api/assets`, `GET /api/assets/:id/content` |
| Jobs | `POST /api/jobs` (validate/create), `POST /api/jobs/:id/render`, `GET /api/jobs/:id`, `POST /api/jobs/:id/cancel`, `GET /api/jobs/:id/output` |
| Batches | `POST /api/batches/validate`, `POST /api/batches/render`, `GET /api/batches/:id` |

Status polling at 1 s. No open CORS. Origin/CSRF check on every mutation.

---

## 5. Phased plan

Time windows are the PRD's targets. Every phase has an **exit gate**: do not start the next phase until it passes, and record the result in `TEST_REPORT.md`.

### Phase 0: Environment and smoke test (0–25 min)

Tasks
1. Create `app/`, `npm init`, install exact pins (section 2), `npx playwright install chromium`. Record Node, FFmpeg, Playwright and Chromium versions.
2. `scripts/make-clips.mjs`: generate test clips with FFmpeg `testsrc2` + `sine`: portrait, landscape, **VFR**, **rotated (metadata)**, **silent**, **short (2 s)**, **long (60 s)**.
3. `scripts/smoke.mjs`: Chromium screenshot of a 1080×1920 page, encode 30 PNG frames to MP4, ffprobe it, print a pass/fail table.
4. Timeboxed spikes (15 min total): (a) WAAPI paused + `currentTime` renders identical pixels twice; (b) Anime.js 4.5.0 timeline `seek(ms)` is deterministic and its engine loop can be stopped; (c) ms/frame for PNG screenshot at 1080×1920; (d) PNG size per frame; (e) `image2pipe` versus disk spool.

Exit gate: smoke report all green; spike results written down; pipe-vs-spool decided.

### Phase 1: Composition engine and first real MP4 (25–80 min), no UI

Tasks
1. `composition/runner.html|js`: mount `#stage` 1080×1920 (relative, overflow hidden), inject `#source-frame` / `ctx.frame`, load template CSS/HTML, `import()` the template module, build `ctx`, implement `assetUrl`, `setRichText`, wait for `document.fonts.ready` and `img.decode()`, expose `window.__render(i)`.
2. `sanitize.js` allowlist (D5) with unit tests including `<script>`, `onerror=`, `style="position:fixed"`, `url()`.
3. `validation.js`: config schema and param resolver (4.4); effective-settings report including the reveal clamp.
4. `ffmpeg.js`: ffprobe (dimensions, duration, rotation, audio presence); normalize to CFR 30 fps, correct rotation, downscale-only to cover 1080×1920; exact frame count N and `source.duration = N/30`.
5. `renderer.js`: isolated Playwright context, viewport 1080×1920, `deviceScaleFactor 1`, block all requests except the job's composition origin. For each frame `i`: `t = i/30`, set source frame (`i < N`, else hold/hide), `renderAt`, flush layout, PNG screenshot, pipe to FFmpeg. Total frames = `ceil(getDuration * 30)`.
6. Audio: original (trim/pad), looped/trimmed music, timed SFX via `aresample, atrim, asetpts, volume, adelay, afade, amix (normalize=0), alimiter`; `anullsrc` silent track when there is no audio. Drop zero-volume events; omit optional missing assets, block on required missing ones.
7. Output: `libx264 -pix_fmt yuv420p -r 30 -crf 20 +faststart`, AAC 48 kHz stereo; ffprobe verify (1080×1920, 30 fps, duration within 1 frame, audio stream); atomic move; cleanup in `finally`.
8. Reserve and unit-test the `getSourceSegments` default (identity) so D1 later needs no engine change.
9. Fix T01/T02 per D6 and copy the corrected versions to `app/seed/`.
10. `scripts/render-cli.mjs --template T01 --source clip.mp4 --number 001 --hook "..." --challenge "..."`.

Exit gate: T01 and T02 MP4s from the generated clip; ffprobe 1080×1920 / 30 fps / H.264 / AAC; stills at 0, reveal−1 frame, reveal, reveal+1, midpoint and CTA reviewed visually; **A04** (scrub 5.3→0→5.3 gives identical pixels; two renders give identical decoded frames within encoder tolerance) and **A10** pass from the CLI.

### Phase 2: Server, storage, Template Studio (80–125 min)

Tasks
1. `store.js` atomic JSON; `server.js` with localhost bind, JSON envelope, Origin check on mutations, UUID paths; `composition-server.js` on a second port.
2. Template lifecycle: create blank, duplicate, save draft, **publish** (validate config → compile code → render sample frames at opening / reveal / end → confirm sample export → write immutable version), edit-published creates a draft, archive.
3. Asset upload for the sample video (type/extension/size checks, sha256, traversal blocked).
4. UI: left template list with draft/published/version labels; centre editor (name, sample upload, test hook/challenge/number, HTML/CSS/JS/JSON tabs); right 9:16 preview in a `sandbox="allow-scripts"` iframe loading the composition origin, play/pause, scrubber, timestamp, refresh, **Render sample frame**, save draft, publish.

Exit gate: **A01** (create, edit all four files, upload sample, preview at 0/reveal/end, publish v1, Video Studio lists only published versions) and the draft/published parts of **A09**.

### Phase 3: Video Studio, jobs, controls, library basics (125–165 min)

Tasks
1. Video Studio form: published template and version, local source upload (direct URL stays disabled), challenge number (string), hook and challenge HTML, music upload/select/NONE, source and music volume.
2. Controls generated from `config.editableParameters`; per-setting reset and reset-all; "effective settings" panel showing clamps and warnings; no animation picker (D3 template-declared params excepted).
3. Job-only advanced code tabs: edits live in the job snapshot, never the master; reset restores the snapshot.
4. Jobs: create/validate, render with 1 s status polling and per-frame progress, logs, download, duplicate, save draft.
5. Shared Library drawer: tabs Motion / Fonts / Music / SFX / Images / Typography; search and tags; copy code snippet; import asset with licence record; local `@font-face` registry; missing-asset warnings. Seed Inter, Manrope, DM Sans, Anton **only if downloaded with their licence text** (no bundled third-party files in the handoff).
6. Audio preview of an uploaded track with trim/offset, volume, loop, fades, and a rights confirmation.

Exit gate: **A02** (job A shrink 15 %, job B 25 %, master stays 20 %, code override changes only A, reset restores), **A03**, **A06**, **A08** (font warning, licence record, snippet copy, **zero external network during render**).

### Phase 4: Batch (165–205 min)

Tasks
1. CSV via `csv-parse` (real parser, never regex or `split`); standard columns plus `params.<key>` plus `overrides_json`; precedence defaults < standard columns < overrides_json.
2. Row validation with `{code,message,field,row}`: unknown template/version, blank challenge, invalid JSON, unknown params (warn on unknown columns, error on unknown override keys), missing asset, duplicate IDs, relative path escaping `inputs/`.
3. Batch tab: fallback template, upload, mapping/validation table, preview a selected row, generate valid rows, progress and failure report, retry failed, individual download.
4. Sequential queue (single worker). One failing row must not stop the rest. Unique output filenames (`<batch>-<row>-<number>.mp4`).
5. Code overrides in batch only via a trusted selected **job preset**, never from spreadsheet cells.

Exit gate: **A07** (blank/default, zero, invalid JSON, missing asset, duplicate IDs; good rows render despite failures; unique names).

### Phase 5: Hardening, acceptance, docs (205–240 min)

Tasks
1. Run A01–A12 (section 7), write `TEST_REPORT.md` with pass / fail / **not implemented** for each. Do not mark unimplemented tests as passed.
2. Fix blockers; negative tests for path traversal, MIME/size limits, unsafe HTML, draft-as-published.
3. `README.md`: install and run commands (`npm ci`, `npx playwright install chromium`, `npm start`), a Windows `start.cmd`, env overrides (`FFMPEG_PATH`, `FFPROBE_PATH`, `PORT`), sample inputs, a generated sample MP4, and a clear **limitations** section.
4. Human visual approval of the sample MP4s before anything is scaled up.

Exit gate: README plus honest test report plus real MP4 in `outputs/`.

### Phase 6: After the vertical slice (not part of the four-hour target)

In rough priority: **T03 Freeze & Rewind** with `getSourceSegments` (D1); low-res preview render; cancellation with process-tree kill; XLSX via the official SheetJS distribution; ZIP download; remote URL import with full SSRF controls; restart recovery; large-batch storage policy; concurrency; cross-platform tests.

If behind schedule, the PRD's order is: defer XLSX, ZIP, full library previews, cancellation and low-res preview **before** sacrificing a correct single MP4, master isolation, or safe code execution.

---

## 6. Detailed designs for the risky parts

### 6.1 Determinism (A04, A11)

- One composition for preview and export: same `runner.html`, same `renderAt`.
- Fixed Chromium flags and launch options, set once in `renderer.js`: `deviceScaleFactor 1`, forced sRGB colour profile, no GPU variance where possible, hidden scrollbars. Record the Chromium build in the job log.
- Local fonts only, loaded through the registry, with `document.fonts.ready` awaited. Never rely on system fonts for production renders.
- `renderAt(t)` must be pure. The runner lints for banned APIs and the A04 pixel test catches the rest.
- Compare frames by decoding the MP4 back to PNG and diffing against a tolerance; do not byte-compare MP4 files.

### 6.2 Source frames

`ffmpeg -i in -vf "fps=30,<downscale-only>" -fps_mode cfr -start_number 0 frames/%06d.png` with autorotate on. N is the frame count actually produced. Frames are served by the composition origin under a per-job token and loaded into one `<img>` (`ctx.frame`) with `await img.decode()` per frame. Never hold all frames in RAM.

### 6.3 Audio mix

Inputs: original audio (if any), optional music, optional SFX. Each branch is resampled to 48 kHz stereo, trimmed/padded to the total duration, faded, volume-scaled and delayed, then `amix=normalize=0`, then `alimiter`, and the output is cut with `-t total`. Checks: no clipping (`volumedetect` / `astats` peak below 0 dBFS), silent track present when the source has no audio, music at volume 0 produces no event, `NONE` disables music.

### 6.4 Validation gates

- **Preview/render:** schema, params, rich text, asset existence, source probe, duration cap.
- **Publish:** all of the above plus compile, lint banned APIs, sample frames at opening/reveal/end render without error, sample export confirmed. A draft can never be rendered as if published.

### 6.5 Batch semantics

Spreadsheet contents are data, not code. Row → job is the same path as the single-job form. Failed rows are recorded with a reason and are retryable without re-running good rows.

### 6.6 Security (PRD section 9)

For the four-hour slice the operator is trusted, and the sandbox is **not** a full security boundary. Still:

- Bind `127.0.0.1` only; no CORS; Origin check on every mutation.
- Composition on a separate origin; preview iframe is `sandbox="allow-scripts"` with no `allow-same-origin`.
- Render context: dedicated Playwright context, routes blocked except this job's composition paths, service workers blocked, no `file://`, strict CSP on `runner.html`, no Node exposure.
- Uploads: extension + MIME + size checks, random UUID paths, hashes, traversal rejected.
- Remote URL import is **off** until it validates DNS and IP on every redirect (public HTTP(S) only), with timeouts and a download cap.
- SVG uploads are sanitized or rasterized. Logs never contain sensitive file URLs. No secrets in templates.

---

## 7. Acceptance matrix

| ID | What it proves | Method | Phase |
|---|---|---|---|
| A01 | Draft → edit 4 files → sample → preview 0/reveal/end → publish v1; Video Studio lists published only | API script + manual UI | 2 |
| A02 | Job A 15 %, job B 25 %, master 20 %; code override isolated; reset works | Automated | 3 |
| A03 | T01 continuous playback during shrink; blank hook hides; T02 immediate challenge; CTA length matches | Frame sampling + visual | 1, 3 |
| A04 | Scrub determinism and repeat-render equality | Automated pixel/frame diff | 1 |
| A05 | Vertical, landscape, VFR, rotated, silent, short, long challenge; flags overflow and bad crop; no stretch | Clip matrix + manual | 1, 5 |
| A06 | Upload audio, trim/loop, mute original, NONE, volume 0, SFX timing, no clipping | `ffprobe` + `volumedetect` + listening | 3 |
| A07 | CSV edge cases; good rows render despite failures; unique names | Fixture CSV | 4 |
| A08 | Font-missing warning; local asset + licence record; snippet copy; no network during render | Automated (block network) + manual | 3 |
| A09 | Invalid template cannot publish; draft cannot render as published; unsafe HTML sanitized; traversal rejected | Negative tests | 2, 5 |
| A10 | 1080×1920, 30 fps, H.264/AAC, playable, duration within one frame, logs, download | `ffprobe` automated | 1 |
| A11 | Preview and exported keyframes agree at 0, reveal±1 frame, midpoint, CTA | Automated diff | 5 |
| A12 | Install/run docs and limitations; unimplemented tests are not marked passed | Doc review | 5 |

Human visual approval is required before scaling beyond the sample.

---

## 8. Risks

| Risk | Likelihood | Mitigation |
|---|---|---|
| Frame-by-frame screenshot render is slow on long clips | High | Phase 0 benchmark; duration cap; single worker; pipe not spool; defer low-res preview |
| Non-deterministic renders (fonts, GPU, Anime.js loop) | Medium | Phase 0 spikes; local fonts only; pure `renderAt`; A04 gate |
| Audio mix errors (drift, clipping, missing stream) | Medium | One filter-graph builder with fixtures; `volumedetect`; silent-track fallback |
| Disk blow-up from PNG spool | Medium | Downscale-only, pipe output, cleanup in `finally`, duration cap |
| Reference creative (image 1) assumed to be T01 | High | D1 decision now; `getSourceSegments` reserved in Phase 1 |
| Windows file locking on rename / process kill | Medium | Retry rename; `taskkill /T /F`; argument arrays only |
| Template code escapes sandbox | Low (trusted operator) | Separate origin, blocked routes, documented as not a security boundary |
| Licence mistakes on fonts/music | Medium | Licence record required on import; no bundled third-party assets; rights confirmation for music |
| Four-hour target missed | High | Phase gates, PRD's "if behind" order, no false pass claims |

---

## 9. Decisions needed from the owner

| # | Question | Default if no answer |
|---|---|---|
| D1 | Is the image-1 creative (freeze → challenge → rewind → replay → CTA) the real first production template? | No: ship T01/T02 first, T03 in Phase 6 (contract hook reserved) |
| D2 | May we remove the Python scaffold (`pyproject.toml`, `.python-version`, `src/`, `README.md`, Python `.gitignore`) and build in `app/`? | Build in `app/`; leave the scaffold untouched until you confirm |
| D3 | Add `color` and nullable `asset` param types and a `highlightColor` param? | Yes |
| D4 | Accept relative `inputs/…` paths in CSV `video_url`? | Yes, from `app/inputs/` only; remote URLs off |
| D5 | Node v26.1.0 is installed; is it acceptable as "LTS"? | Keep it if the smoke test passes; otherwise install an LTS release |
| D6 | Start with an initial git commit of `res/` as the baseline? | Only when you ask |

---

## 10. Definition of done and handoff

- Running app: `npm ci && npx playwright install chromium && npm start` (plus Windows `start.cmd`), localhost only.
- A real generated MP4 in `outputs/` plus the sample inputs in `samples/`.
- `TEST_REPORT.md` with an honest A01–A12 pass / fail / not-implemented table.
- `README.md` with install, run, env overrides, the replaceable-sample-design note (dark background and yellow accent are illustrative, not an approved brand), and a limitations list.
- Pinned dependencies and lockfile; no CDN at render time; no AI integration; spreadsheets never executed; published snapshots never mutated by jobs.
- Not claimed: production readiness, guaranteed four-hour delivery, or any acceptance test that was not actually run.
