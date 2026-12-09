# SpeakSharp Studio

A local-first **creative compiler** for vertical (1080×1920, 30 fps) challenge videos. You author a template once as plain HTML, CSS and JavaScript; the app renders it frame by frame in Chromium (Playwright), and FFmpeg turns the frames, the original audio, music and sound effects into a finished H.264 / AAC MP4. One video or a whole spreadsheet at a time.

* **Two workspaces:** *Template Studio* (author, preview, check, publish immutable versions) and *Video Studio* (apply a published version to a source video or a CSV / XLSX batch, with per-video overrides that never touch the master). The *Shared Library* is a drawer available from both.
* **Three levels of customisation:** the rendering engine (built once) → creative templates (changed when you invent a new format) → per-video overrides (changed video to video).
* No database, no cloud, no AI inside the app, no paid APIs. Plain HTML/JS UI, Node.js + Express, Playwright Chromium, FFmpeg, Anime.js (vendored).

> This is a working prototype of the specification in `res/PRD.md`. It is **not production-ready**: read [Limitations](#limitations) and [Not done](#not-done--known-gaps) before relying on it, and see `TEST_REPORT.md` for what was and was not verified.

## Quick start (Windows)

Prerequisites: **Node.js** (installed here: v26.1.0), **FFmpeg + ffprobe** on `PATH` (installed here: 9.0.1 with `libx264` and `aac`), about 2 GB of free disk for a long render.

```bat
start.cmd
```

`start.cmd` installs dependencies if needed, installs the Chromium used for rendering, starts the server and opens <http://127.0.0.1:3000>.

Or by hand:

```bat
cd app
npm ci
npx playwright install chromium
npm run clips        rem optional: generates the test videos in samples/ and inputs/ (FFmpeg testsrc2 + sine, no third-party content)
npm start
```

On first start the app copies the starter fonts / icons into the library, generates a built-in sample clip and publishes the starter templates **T01, T02, T03** after running them through the same publish check as any other template.

If FFmpeg is not on `PATH`, set `FFMPEG_PATH` and `FFPROBE_PATH`.

## Using it

**Template Studio** — pick or create a template. A published version is read-only: *Edit as a new draft* copies it; publishing a draft creates version *n+1*; old versions are never changed. The editor has HTML / CSS / JS / JSON tabs, a sample source (upload any clip; a generated test pattern is built in), test hook / challenge / number, a live sandboxed preview with play, scrub, ±1 frame, *Opening / Reveal / CTA* jumps and **Exact frame** (renders that moment through the real export pipeline). **Publish** runs the check (config schema, syntax, banned APIs, unsafe HTML / CSS, missing fonts, then renders the sample at opening, reveal and end), shows you the three frames, and only publishes after you approve them. Archiving hides a template from new jobs and never deletes versions.

**Video Studio → Single** — choose a published template and version, a source (upload, direct URL, or earlier upload), the challenge number (kept as text, `001` stays `001`), optional hook HTML, challenge HTML, music (library / NONE / template default) and volumes. The other controls are generated from the template's `config.json`; every setting has its own *Reset*, and *Reset all* restores the version. **Effective settings** shows exactly what will render and any automatic adjustment (for example the reveal being moved earlier for a short clip). *Template code / advanced overrides* edits a **copy for this job only**; a *Params JSON* tab edits the same values as the controls (last edit wins, marked "JSON"). *Save job draft*, *Generate*, *Render preview clip* (low-resolution, with audio), cancel, download, duplicate.

**Video Studio → Bulk** — choose a fallback template, upload a CSV or XLSX, optionally map your column names, validate, look at each row's problems and preview any row, then generate the valid rows. Rows render one after another; one failure never stops the rest. Retry failed rows, download each video, a ZIP of everything finished, or the failure report.

**Shared Library** — Motion (Anime.js recipes and imported preset animations, with live loops), Fonts (preview with your own text, licence shown), Music, SFX (play, trim / offset / volume / loop / fades with a copyable `getAudioEvents` entry), Images / icons, Typography recipes and **Packs**. Lists are searched and paged, so the library can hold thousands of assets. Administrators fill it from approved sources (font catalogue, Lucide, Kenney, OpenGameArt CC0, Animate.css, Wikimedia Commons, their own ZIPs) with the licence recorded and sound levelled: see [docs/LIBRARY.md](docs/LIBRARY.md). A file you downloaded yourself can still be imported one at a time, with its licence and your confirmation of rights.

## Batch spreadsheet

`samples/batch_example.csv`:

```
template_id,template_version,challenge_number,video_url,hook_html,challenge_html,music_id,params.revealTime,params.shrinkPercent,params.challengeTop,overrides_json
T01,1,001,inputs/video1.mp4,Watch carefully,Sell me this pen.,NONE,5,20,120,"{""cornerRadius"":40}"
T02,1,002,inputs/video2.mp4,,How would you respond?,NONE,,15,100,
```

* `video_url` is a **local path under `inputs/`** (`inputs/video1.mp4` or just `video1.mp4`; no `..`, drive letters or absolute paths), an `asset:<id>` of an existing upload, or a direct **public http(s) media URL**.
* Standard columns plus any `params.<key>`; optional `row_id` (duplicates are an error). Precedence: *template defaults < standard / `params.*` columns < `overrides_json`*. Blank cell = inherit, `0` is a real value, `music_id` blank inherits and `NONE` disables.
* Only keys the template declares as editable may be set; unknown ones are an error on that row. Unknown **columns** are reported as warnings.
* **Cells are data, never code.** `overrides_json` can contain parameters only (a `"js"` key is rejected). Code overrides in a batch come only from a *trusted job preset* you select, and only for rows using that template version.
* Excel: the first sheet is read; formulas are never evaluated; text cells keep leading zeros and number-formatted cells (`000`) read as displayed. A plain numeric cell `7` is just `7`: format the column as text if you need `007`.
* Every error carries its row number; the failure report neutralises cells that start with `=`, `+`, `-` or `@`.

## Folders

```
app/
  src/            server, renderer, ffmpeg wrapper, assets, jobs, batch, validation, SSRF-safe download, zip
  shared/         code used by both server and browser: params + config validation, rich-text sanitiser, source segments
  composition/    runner.html / runner.js (the page that renders a template), vendor/ (pinned Anime.js)
  public/         the Studio UI (plain ES modules)
  seed/           starter templates T01-T03, starter fonts + icons with licence texts, motion recipes, library manifest
  data/           templates/, assets/, jobs/, batches/   (created at run time; JSON written atomically)
  outputs/        finished MP4s
  inputs/         local videos that batch rows can name
  samples/        generated test media, batch_example.csv
  scripts/        render-cli, smoke test, spikes, acceptance suites
  docs/ENGINE_CONTRACT.md   what to give an AI that writes templates
  docs/DEPLOY.md            hosting with Docker, HTTPS and a login
  docs/RAILWAY.md           deploying on Railway (one port, two hostnames, a volume)
  docs/RENDER.md            deploying on Render (render.yaml Blueprint at the repo root, a disk)
  Dockerfile, docker-compose.yml, Caddyfile, .env.example   hosted setup
```

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` / `COMPOSITION_PORT` | 3000 / 3001 | admin UI + API / the separate origin that runs template code |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `ffmpeg` / `ffprobe` | binaries |
| `STUDIO_DATA_DIR` / `STUDIO_OUTPUT_DIR` | `app/data` / `app/outputs` | storage (may be on another drive) |
| `RENDER_CONCURRENCY` | auto | simultaneous renders: `auto` sizes it to the machine (share of CPU threads and memory set by `RENDER_PERFORMANCE`: gentle, balanced, fast (default) or maximum; a new video also waits while memory is tight), or a fixed number |
| `MAX_SOURCE_SECONDS` / `MAX_TOTAL_SECONDS` | 180 / 240 | duration caps |
| `MAX_VIDEO_BYTES` | 2 GiB | upload / download cap |
| `REMOTE_IMPORT` | `on` | `off` disables importing from URLs |
| `STUDIO_ADMIN_USER` / `STUDIO_ADMIN_PASSWORD` | unset | turns on **employee accounts** (a username and password each) and creates the first administrator (password at least 8 characters). With accounts, `RENDER_MODE` defaults to `agent`: each video waits for its owner's own computer. `STUDIO_ADMIN_RESET=1` sets the administrator's password again at start-up (to get back in) |
| `STUDIO_PASSWORD` | unset | the older single shared password (min. 8 characters); one of the two logins is **required** whenever `BIND_HOST` is not loopback |
| `RENDER_MODE` (per person) | `server` | the default, also with accounts: the server renders every video (FFmpeg step on Rendi when `RENDI_API_KEY` is set). With `auto` or `agent`, each person's videos render on that person's own connected computers; see "A team" in [`docs/AGENT.md`](docs/AGENT.md) |
| `RENDER_MODE` | `server` | `server`: the website renders; `auto`: a connected render computer renders while one is online, else the server; `agent`: only connected computers render. See [`docs/AGENT.md`](docs/AGENT.md) |
| `RENDER_ENGINE` | `auto` | `auto` tries the **hybrid fast renderer** for templates it can reproduce (about 3 to 4 times faster, verified against the browser, falls back on any doubt); `universal` always uses the browser for every frame. See [`docs/PERFORMANCE.md`](docs/PERFORMANCE.md) |
| `RENDER_X264_PRESET` | `medium` (`veryfast` in the hybrid renderer) | x264 speed/size trade-off |
| `BROWSER_IDLE_SECONDS` | `30` | the render browser (Chromium) is closed this long after the last render finished, freeing its memory, and starts again with the next video. A batch reuses it video to video; it is never closed under an open page. `0` keeps it running |
| `RENDER_ENCODER_THREADS` | auto | threads for x264 and the fast renderer's FFmpeg filters. Automatic: all of them on your own computer; on a server on a public address (Railway) all but one, so the website keeps answering while a video renders. A number fixes it |
| `MAX_JOB_RECOVERIES` | `2` | how many times a video that was rendering when the server restarted is queued again; after that it fails with the reason (the render itself is probably running the server out of memory or CPU) |
| `RENDER_DEDUPE` | on | the normal renderer does not draw a frame again when its look and source picture equal the frame before (checked on the ends of each stretch; the video is byte-identical). `0` draws every frame |
| `RENDER_HYBRID_CROP` | on | the fast renderer blends only the non-transparent rectangle of the layer in front. `0` blends the whole layer |
| `RENDER_PAGES` / `RENDER_BATCH_FRAMES` / `RENDER_ENCODER` / `RENDER_ENCODER_THREADS` | 1 / 8 / `cpu` / auto | browser pages drawing one video at once (frames are identical to one page) / consecutive frames a page takes at a time / `cpu`, `auto` (GPU when a test encode works) or `gpu` / x264 thread limit. The render agent sets these itself from its performance level, see [`docs/AGENT.md`](docs/AGENT.md) |
| `AGENT_LEASE_SECONDS` / `AGENT_ONLINE_SECONDS` / `MAX_OUTPUT_BYTES` | 90 / 30 / 4 GiB | seconds of silence before a computer's video goes back in the queue / seconds since last contact that count as online / largest video an agent may upload |
| `BIND_HOST`, `PUBLIC_URL`, `COMPOSITION_PUBLIC_URL`, `TRUST_PROXY`, `COOKIE_SECURE`, `STUDIO_SESSION_HOURS`, `CHROMIUM_NO_SANDBOX`, `SINGLE_PORT`, `SINGLE_ORIGIN` | see [`docs/DEPLOY.md`](docs/DEPLOY.md) and [`docs/RAILWAY.md`](docs/RAILWAY.md) | hosting behind HTTPS (`SINGLE_PORT=1`: one port, two hostnames; `SINGLE_ORIGIN=1`: one address, no domain needed, sandbox isolation by iframe only) |

## Template contract (short)

A template is four files: `template.html`, `template.css`, `template.js` (ES module) and `config.json`. `template.js` exports `setup(ctx)`, `renderAt(t, ctx)`, `getDuration(ctx)`, `getAudioEvents(ctx)`, and optionally `getSourceSegments(ctx)` (freeze / slow / rewind the original clip; used by T03) and `getCheckpoints(ctx)`. `renderAt` must be a pure function of `t`: animations are created paused in `setup` and seeked, never started. Timers, `Date`, `Math.random`, `requestAnimationFrame`, network access and `eval` are rejected by the publish check. The full contract, with an AI prompt template, is in [`docs/ENGINE_CONTRACT.md`](docs/ENGINE_CONTRACT.md).

Starter templates: **T01** hook until 5 s then shrink, challenge enters, CTA; **T02** challenge visible from the first frame, no hook, CTA; **T03** the reference creative: hook, freeze, blurred challenge intro, rewind and replay, "YOUR TURN!" CTA. The sample design (dark background, yellow accent) is illustrative and replaceable, not an approved brand system.

## How a video is rendered

1. The job snapshot is validated (template code, parameters, sanitised text, assets, source probe).
2. FFmpeg normalises the source to constant 30 fps (variable frame rate fixed, rotation applied, downscale-only to cover 1080×1920) and writes numbered PNG frames to a bounded temporary folder.
3. An isolated Chromium context opens the composition page (served by the separate composition origin, strict CSP, every request except that session's own files blocked) and, for each output frame `i`: sets the source frame the template's segment map selects, calls `renderAt(i/30)`, waits two animation frames, captures a PNG.
4. The PNGs are piped straight into FFmpeg (libx264, yuv420p, BT.709 tagged, CRF 20, faststart) together with the mixed audio: original track (trimmed / padded, following the segment map), looped / trimmed music, timed SFX, fades, `amix` and a limiter; a silent AAC track when there is no audio.
5. `ffprobe` verifies 1080×1920, 30 fps, H.264, AAC 48 kHz stereo and a duration within one frame; the file is moved into `outputs/` atomically. Temporary files are removed even on failure or cancel.

Why two animation frames before every capture: without them about a third of renders in fresh browser contexts differed from each other by a few thousand pixels (a compositor race found in the first spike). With them, repeated renders are byte-identical.

**Measured speed on the development machine** (Windows 11, software rendering, one worker): T01 ≈ 0.13 s/frame (a 15 s video in about a minute), T02 ≈ 0.11 s/frame, T03 ≈ 0.14 s/frame on an idle machine (it was 0.25–0.28 while other renders were running: the blur and mask filters are the expensive part). Time scales linearly with length; benchmark before planning large batches.

## Security model

By default **local operator only**. The server binds to `127.0.0.1`, refuses foreign `Host` headers and cross-site mutations, sends no CORS headers, validates ids and paths (UUID asset ids, traversal blocked), checks file extension, content and size on every upload, rejects scripted SVGs, and never builds shell commands (FFmpeg gets argument arrays). Template code runs on a **separate origin** in a sandboxed iframe (preview) or an isolated Chromium context (export) with a strict CSP and request blocking; blocked attempts are reported in the publish check and job log. Remote URL import accepts public http(s) addresses on ports 80/443 only, resolves DNS on every redirect, refuses any private / loopback / link-local / reserved address and **pins the connection to the validated address** so DNS rebinding cannot swap it afterwards; it has timeouts and size caps and can be switched off.

**Hosting it** is possible but optional: set `STUDIO_PASSWORD` for a login (signed `HttpOnly` / `SameSite=Strict` cookie, lockout after repeated failures) and follow [`docs/DEPLOY.md`](docs/DEPLOY.md) (Docker, Caddy, two hostnames). The app refuses to listen beyond localhost without a password. It has one shared password and no individual accounts.

**This is not a full security boundary.** Template JavaScript still runs inside a browser process owned by your OS user; the sandbox and CSP reduce what it can do, but you must only publish templates from people you trust. Do not expose the ports beyond localhost.

## Tests

```bat
npm test                       rem unit tests: sanitiser, params, segments, audio graph, SSRF rules
npm run acceptance:gate        rem engine checks (scrub determinism, continuity, audio)
npm run acceptance             rem HTTP suites A01-A12 + phase 6 (takes 20-30 minutes: it renders real videos)
npm run acceptance:ui          rem drives the real UI in Chromium and fails on any console / CSP error
npm run report                 rem writes TEST_REPORT.md from the latest results
```

The `auth` suite covers the login, cookies, lockout, hosted hostnames and unsafe-configuration refusals. The Docker image and Caddy setup have **not** been built or run by the tests (see `docs/DEPLOY.md`).

`TEST_REPORT.md` lists every acceptance test as pass, fail, or **manual / not automated**. Unimplemented or unverified items are never marked passed.

## Licences and assets

Bundled and copied into `seed/` with their licence texts: Inter, Manrope, DM Sans, Anton (SIL Open Font License 1.1, via `@fontsource`) and five Lucide icons (ISC). Anime.js 4.5.0 (MIT) is vendored in `composition/vendor/`. Test media is generated by FFmpeg and contains no third-party content. **No stock music, sound effects or images are bundled.** Every asset you import must have its licence recorded; stock sites (Pixabay, Pexels, Unsplash, Freesound, Mixkit) have per-asset terms, so check each one. Music licensed for in-app use on a social platform may not cover audio baked into a file or use on other platforms: if unclear, export without a track and add it in the platform. Do not redistribute stock assets standalone.

## Limitations

* **Windows 11 only has been tested.** The code branches for other platforms (process-group kill instead of `taskkill`, `pgrep`) but has not been run there.
* **Speed:** about 4–10 frames per second per worker. Source videos are capped at 180 s and output at 240 s by default, and a 1080×1920 PNG spool of the source can take 1–2 GB for a long clip.
* **Preview is approximate in time and in the video's colours.** Everything the template draws matches the export exactly (measured: identical pixels in the text areas). Pixels from the source video differ slightly because Chromium's video decoder and FFmpeg can interpret an untagged colour matrix differently (mean difference of about 5–9 / 255 on a saturated test pattern). The exported MP4 and *Exact frame* are authoritative.
* **Audio:** original audio only plays in normal-speed forward segments (freeze, slow motion and rewind are muted); looped music restarts from its offset; there is no waveform view. Levels and timing were measured automatically; nobody has *listened* to the results.
* **Fonts:** the starter fonts are the Latin subsets, so non-Latin text falls back to a system font.
* **Remote import** is direct media links only (no social sites, no scraping) and ports 80 / 443.
* **ZIP** uses the standard format, so archives are split into parts of about 3.5 GB.
* **Restart recovery** re-queues interrupted jobs and renders them again from the start (no mid-render resume). Finished jobs, templates, assets and outputs are never touched.
* Login is one shared password (optional); no user accounts or audit trail, no cloud publishing, no timeline editor, no AI features, by design.

## Not done / known gaps

* **Human visual approval** of the sample MP4s (required by the spec before scaling) has not happened. The automated checks verify format, timing, determinism, layout flags and audio levels, not taste.
* A **listening test** of the audio mixes.
* Cross-platform runs (see above).
* Large-batch behaviour beyond the tested sizes (hundreds of rows) and very long videos were not benchmarked.
* The older Chromium builds in the shared Playwright cache (`D:\DevCache\ms-playwright`) were removed by Playwright's own cleanup when the current browser was installed.

## Pinned versions

Node 26.1.0 · FFmpeg 9.0.1 · Playwright 1.65.1 (Chromium 159) · Express 5.3.0 · Anime.js 4.5.0 · csv-parse 7.0.3 · busboy 1.6.0 · ipaddr.js 2.5.0 · SheetJS CE 0.20.3 (official distribution tarball, not the stale npm `xlsx`) · dev: pngjs 7.0.0, @fontsource/*, lucide-static. `package-lock.json` pins everything; `npm audit` reports 0 vulnerabilities at the time of writing.
