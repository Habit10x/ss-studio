# SpeakSharp Studio: test report

Generated 2026-12-01T09:46:50.638Z by `npm run report` from the result files in `scripts/acceptance/results/`.
Every row below was produced by a script that actually ran. Anything that needs a person, another operating system or was not built is listed as **MANUAL / not verified** and is never counted as passed.

## Environment

| | |
|---|---|
| OS | Windows_NT 10.0.26300 x64 |
| Node | v26.1.0 |
| FFmpeg | ffmpeg version 9.0.1-full_build-www.gyan.dev |
| Playwright / Chromium | 1.65.1 / 159.0.8154.6 (as launched by the smoke test) |

## Summary

| Area | Checks | Pass | Fail | Manual / not automated | |
|---|---|---|---|---|---|
| Unit tests (`npm test`) | 56 | 56 | 0 | 0 skipped | exit 0 |
| Phase 1 engine gate | 17 | 17 | 0 | 0 | run 2026-12-01T08:59:36Z |
| HTTP acceptance suites (core, media, batch, misc, auth, agent, people, hybrid, installer) | 97 | 93 | 0 | 4 | run 2026-12-01T09:42:27Z |
| UI smoke (real browser) | 17 | 17 | 0 | 0 | run 2026-12-01T08:57:56Z |

## Acceptance tests A01–A12 (PRD section 12)

| ID | What it proves | Result | Checks |
|---|---|---|---|
| A01 | Template draft, edit all four files, upload sample, preview at 0 / reveal / end, publish v1; Video Studio lists only published | PASS | 3 |
| A02 | Job isolation: two jobs differ, master stays 20 %, code override affects only job A, reset restores the snapshot | PASS | 2 |
| A03 | T01 plays continuously through the shrink (no jump); blank hook hides; T02 challenge immediately; CTA length matches | PASS | 4 |
| A04 | Scrub 5.3 → 0 → 5.3 gives the same pixels; two renders of identical input decode to identical frames | PASS | 4 |
| A05 | Vertical, landscape, VFR, rotated, silent, short clip and long challenge; overflow / bad crop flagged; no stretching | PASS | 10 |
| A06 | External audio, trim / loop, original mute, NONE, music volume 0, SFX timing, no clipping | PASS (automated) + MANUAL part open | 6 |
| A07 | CSV rows: blank / default, zero, invalid JSON, missing asset, duplicate ids; good rows render; unique output names | PASS | 8 |
| A08 | Missing-font warning, local asset import with licence record, recipe copy, no external network during render | PASS | 2 |
| A09 | Invalid template cannot publish, draft cannot render as published, unsafe HTML sanitised, path traversal rejected | PASS | 4 |
| A10 | Real MP4: 1080×1920, 30 fps, H.264 / AAC, playable, duration within one frame, job logs and download | PASS | 4 |
| A11 | Preview and exported keyframes agree at 0, reveal ±1 frame, midpoint and CTA | PASS (automated) + MANUAL part open | 2 |
| A12 | Install / run documented, limitations stated, unimplemented tests not marked passed | PASS | 1 |

### Every recorded check

| ID | Check | Result | Detail |
|---|---|---|---|
| A01 | blank draft -> edit all four files -> upload sample -> preview at 0 / reveal / end -> publish v1; Video Studio lists only published | PASS | template T04 v1, hash 2afd0fe312 |
| A01 | editing a published template creates a draft from that version; publishing increments to v2 and v1 stays unchanged | PASS | v1 hash stable, archive hides from new jobs only |
| A01 | Render sample from an unpublished draft: preview quality only, kept out of outputs/, labelled as a draft; broken drafts are refused | PASS | 6.4s, T11-draft-1-2dd5754e.mp4 |
| A02 | job A shrink 15 %, job B 25 %, master stays 20 %; code override changes only A; reset restores the snapshot | PASS | A=15, B=25, master=20; bg A 10,37,64 vs B 16,16,16 |
| A02 | reset to defaults: params with blank values inherit the template default; unknown / invalid overrides are rejected | PASS | reveal 5 -> 1.4 on a 2 s clip |
| A03 | source frame index advances by exactly 1 per output frame through the shrink (no jump, no restart) | PASS | 145..175 |
| A03 | blank hook hides the hook; the opening stage (video + frame) still shows | PASS |  |
| A03 | T02 shows the challenge and the framed video from the first frame | PASS | frame 0 vs frame 90 differ only by video content |
| A03 | CTA duration matches the parameter (CTA frames 60..119) | PASS | 120 frames |
| A04 | scrub 5.3 -> 0 -> 5.3 gives byte-identical pixels | PASS | 343994 bytes |
| A04 | frames at 0 and 5.3 really differ | PASS |  |
| A04 | same frame in a second, fresh session is identical | PASS | differing pixels: 0 |
| A04 | two renders of identical inputs decode to bit-identical frames | PASS | 120 frames |
| A05 | a source without audio still produces an AAC track | PASS |  |
| A05 | silent source + no music: explicit silent AAC track | PASS |  |
| A05 | renders vertical: correct format, duration, no unintended stretch; problems flagged | PASS | portrait.mp4: 1080x1920, 450 frames |
| A05 | renders landscape: correct format, duration, no unintended stretch; problems flagged | PASS | landscape.mp4: 1080x1920, 330 frames |
| A05 | renders VFR: correct format, duration, no unintended stretch; problems flagged | PASS | vfr.mp4: 1080x1920, 329 frames |
| A05 | renders rotated: correct format, duration, no unintended stretch; problems flagged | PASS | rotated.mp4: 1080x1920, 330 frames |
| A05 | renders silent: correct format, duration, no unintended stretch; problems flagged | PASS | silent.mp4: 1080x1920, 270 frames |
| A05 | renders short clip: correct format, duration, no unintended stretch; problems flagged | PASS | short.mp4: 1080x1920, 150 frames |
| A05 | renders long challenge text: correct format, duration, no unintended stretch; problems flagged | PASS | short.mp4: 1080x1920, 150 frames |
| A05 | a template that stretches the video (object-fit: fill) is flagged at the publish check | PASS | flagged |
| A06 | original volume 0 + music volume 0 renders digital silence (AAC track still present) | PASS | max -91 dB |
| A06 | music only is audible and does not clip | PASS | max -27.4 dB |
| A06 | original + music at full volume + SFX stays below 0 dBFS (limiter) | PASS | max -14.3 dB |
| A06 | no music (NONE): original audio only | PASS | max -15.7 dB |
| A06 | upload music and SFX with licence records; trim / loop / fades / original mute / NONE / volume 0 / SFX timing; no clipping | PASS | SFX window, loop, vol 0, NONE, offset + fades, limiter |
| A06 | listening test for audible artefacts (human ear) | MANUAL | Needs a person: levels and timing are measured automatically, but nobody has listened to the result |
| A07 | CSV validation: blank / default, zero, bare paths, invalid JSON, missing asset, duplicate ids, traversal, unknown params, code in cells, unknown template / music | PASS | 4 valid, 11 invalid, codes: INVALID_JSON MISSING_ASSET DUPLICATE_ID PATH_TRAVERSAL UNKNOWN_PARAM INVALID_VALUE CHALLENGE_REQUIRED TEMPLATE_NOT_FOUND |
| A07 | good rows render despite failures; output names are unique; no job is created for invalid rows | PASS | 4 videos: 536e8fad-r2-T01-v1, 536e8fad-r3-T02-v1, 536e8fad-r4-T01-v1, 536e8fad-r15-T01-v |
| A07 | failure report (CSV + JSON) lists every bad row with its reason and neutralises formula-looking cells; ZIP contains each finished video plus the report | PASS | 5 entries, all CRCs verified |
| A07 | XLSX: text cells keep leading zeros, number-formatted cells render as shown, formulas are never evaluated | PASS | text, number format and formulas behave |
| A07 | column mapping: differently named headers map onto the standard fields; missing columns are explained | PASS | mapping works |
| A07 | trusted job preset: code overrides apply only from a selected preset (same template version), never from cells | PASS | preset applied to row 2 only |
| A07 | a row that fails at render time does not stop the others; retry-failed re-runs only that row | PASS | retried row 3 only (attempt 2) |
| A07 | cancel stops a running batch; nothing is left rendering | PASS | cancelled |
| A08 | font missing warning; local font import with licence record; template no longer warns once imported | PASS | warned, then clear |
| A08 | no external network during render: template requests are blocked and reported; a normal render makes none | PASS | 1 request blocked (img-src blocked http://203.0.113.9/tracking.png), normal render clean |
| A09 | invalid templates cannot publish (random, timers, fetch, syntax error, missing export, <script>) | PASS | 11 invalid templates refused |
| A09 | a draft cannot render as published; archived / unknown templates and versions are refused | PASS | refused |
| A09 | unsafe HTML in hook / challenge is sanitised; scripts and handlers never reach the render | PASS | sanitised |
| A09 | path traversal, hostile ids, bad hosts / origins and bad uploads are rejected | PASS | asset id traversal:400 asset id dots:404 template id traversal:400 job id traversal:400 static traversal:404 static traversal 2:404 shared traversal:404 check image name:404 |
| A10 | MP4 is 1080x1920, 30 fps, H.264 yuv420p + AAC 48 kHz stereo | PASS | 1080x1920 30/1 h264 / aac |
| A10 | duration within one frame of source + CTA (2 s + 2 s) | PASS | 4.000 s |
| A10 | ffprobe-verified output info is reported | PASS |  |
| A10 | a real job renders a 1080x1920 30 fps H.264/AAC MP4; logs, progress and download work | PASS | T02-v1-010-2c01b251.mp4, 8.4s render |
| A11 | preview (sandboxed runner, video element) and exported frames agree at 0, reveal-1f, reveal, reveal+1f, midpoint and CTA | PASS | opening 8.7, reveal-1f 8.7, reveal 8.7, reveal+1f 8.3, midpoint 5.6/txt 0.00, CTA 0.0 |
| A11 | human visual approval of exported MP4s before scaling | MANUAL | Requires a person to watch the MP4s (see outputs/ and the contact sheets); automated checks cannot judge taste |
| A12 | documentation: install and run commands, sample input, limitations, and an honest list of what is not done | PASS | README + start.cmd + sample CSV |
| AGENT | tokens: agent endpoints need a valid bearer token (the login cookie does not count); the token cannot use the Studio API; only a hash is stored; revoking works | PASS | bearer-only, hashed at rest, revocable |
| AGENT | RENDER_MODE=agent: with no computer connected the server does not render, the job waits in the queue | PASS | queued, nothing rendered on the server |
| AGENT | a connected computer claims the waiting job, reports progress, renders on its own machine and uploads a verified MP4 | PASS | T02-v1-001-47fd9ebc.mp4, 5.5s on the agent |
| AGENT | the video rendered on the agent is identical to the same video rendered by the server itself | PASS | 90 frames, within encoder tolerance (worst mean diff 0.0000) |
| AGENT | UI: "Render computers" detects the computer: Windows gets the installer download and a code, Mac gets one line for Terminal; codes can be cancelled | PASS | Windows: download + code; Mac: one line; cancel works |
| AGENT | cancelling a video that an agent is rendering stops the agent; the agent keeps working for the next job | PASS | stopped within a few seconds, then carried on |
| AGENT | if a computer disappears mid-render the job returns to the queue after the lease and another run finishes it | PASS | recovered by a fresh agent run |
| AGENT | uploads are verified: garbage, a wrong frame count and another computer's upload are all refused; the asset download is checksum-exact | PASS | verification, ownership, checksums |
| AGENT | RENDER_MODE=auto: the server renders while no computer is online, a connected computer takes over, and the server resumes when it leaves | PASS | server -> computer -> server |
| AGENT | RENDER_MODE=server (default): an agent that connects gets no work | PASS | ignored |
| AUTH | with a password set, the UI, every API route and the shared code require a session; only the login page, /healthz and auth endpoints are open | PASS | gate holds for pages, assets and mutations |
| AUTH | login: a wrong password is refused (and slowed) with no cookie; the right one sets an HttpOnly SameSite=Strict cookie | PASS | ss_session=…; Max-Age=43200; Path=/; HttpOnly; SameSite=Strict |
| AUTH | a valid session unlocks everything; forged, tampered, expired and wrong-key cookies do not | PASS | tamper / expiry / key checks |
| AUTH | login and logout cannot be driven cross-site; logout clears the cookie | PASS | origin checks apply to login / logout |
| AUTH | in a real browser: redirected to the login page, wrong password rejected, login works, the cross-origin preview renders without cookies, logout returns to login | PASS | login page -> app -> preview -> logout |
| AUTH | hosted configuration: public hostnames, Secure cookie, preview iframe on the public render origin, proxy-aware lockout per client address | PASS | public hostnames, Secure cookie, per-IP lockout, render still works |
| AUTH | single-port hosting (Railway style): one port serves the app and the sandbox by hostname; platform health probe works; browser login, preview and a real render all work | PASS | one port, two hostnames: login, preview iframe, and a headless render through render.internal |
| AUTH | single-origin hosting (no domain): sandbox served from the same address by path; template code inside the sandboxed preview cannot reach cookies, the parent page or the API; render works | PASS | sandbox probes: {"cookie":"blocked:SecurityError","storage":"blocked:SecurityError","parent":"blocked:SecurityError","api":"blocked:TypeError","logout":"blocked:TypeError","top":"blocked:SecurityError |
| AUTH | brute force: six wrong passwords lock the address out, even for the correct password | PASS | locked for 597 s |
| AUTH | unsafe configurations refuse to start: listening beyond this machine without a password, missing / identical public origins, single-port without public URLs, short password | PASS | 9 unsafe configurations refused |
| AUTH | TLS / HTTPS termination and the reverse proxy | MANUAL | Provided by Caddy in docker-compose.yml; not exercised here (no public domain). The app side (Secure cookie, public hostnames, X-Forwarded-For) is tested above |
| HYBRID | T01: the fast renderer is used, and its MP4 matches the normal renderer: same size, frame count, duration, format, picture and sound | PASS | picture 0.9979 mean / 0.9602 worst; fast 10.5s vs normal 27.1s |
| HYBRID | T02 (challenge visible from the first frame): the fast renderer is used and matches the normal renderer | PASS | picture 0.9980 mean / 0.9744 worst |
| HYBRID | a source without colour tags still works (colours are converted exactly like the normal renderer does) and matches it | PASS | picture 0.9984 mean / 0.9616 worst |
| HYBRID | T03 (freeze and rewind) cannot be built from layers: the normal renderer is used and says why, with the same result as always | PASS | info: Fast renderer not used: a filter on the video |
| HYBRID | if the fast result does not match the browser (a deliberately flipped video), the check catches it and the normal renderer produces the video | PASS | caught, fell back, correct video |
| HYBRID | preview quality never uses the fast renderer; cancelling a fast render stops it and leaves no files behind | PASS | previews unchanged; cancel is clean |
| INSTALL | silent install: files are placed, no administrator rights, the helper starts and connects with the code | PASS | online; 868 MB on disk |
| INSTALL | the installed helper renders a real video (1080x1920, 30 fps, H.264/AAC) and reports it to the Studio | PASS | T02-v1-001-2f5a3eb2.mp4, 5.9s |
| INSTALL | Stop ends the helper and everything it started (browser, FFmpeg); starting it again twice runs only one copy | PASS | stopped, restarted, one copy |
| INSTALL | upgrade: installing over the top keeps the connection and settings, replaces the program, and the helper comes back | PASS | connection kept, files replaced, online again |
| INSTALL | a bad connection code does not install a broken helper silently: the installer reports it and the message tells how to fix it | PASS | reported, nothing saved |
| INSTALL | uninstall: the helper stops, the computer disappears from the Studio, and no file, process or start-up entry is left | PASS | folder, processes, start-up entry and Studio entry all gone |
| INSTALL | installing with the start-up task creates the sign-in entry, and uninstalling removes it | PASS | entry created and removed |
| MAC | the Mac install files are served without a login: a valid bash script naming this Studio, an uninstall script, and a helper bundle that contains what the helper imports | PASS | scripts valid, bundle complete |
| P6-CANCEL | cancelling a rendering job kills the whole process tree, leaves no output or work files, and the server keeps working | PASS | stopped in 532 ms at frame ~24 |
| P6-CONCURRENCY | RENDER_CONCURRENCY=2 renders two jobs at the same time; REMOTE_IMPORT=off disables URL import | PASS | peak 2 simultaneous renders |
| P6-PREVIEW | low-resolution preview render: 360x640 H.264 + AAC with the same timing, kept out of outputs/, downloadable | PASS | 360x640, 9.7s render, 90 KB |
| P6-QUEUE | a job cancelled while queued never starts | PASS | queue honours cancel |
| P6-RECOVERY | after a hard crash mid-render the job is re-queued, completes, and finished work is untouched | PASS | crashed at frame ~40, recovered and completed |
| P6-SEC | the server answers only on loopback, sends no CORS headers, and the composition origin is separate | PASS | not reachable on 192.168.1.18 |
| P6-SEED | the three starter templates are published (T01 curiosity, T02 challenge-first, T03 freeze & rewind) and pass their own checks | PASS | T01 v1, T02 v1, T03 v1, T04 v2 |
| P6-SSRF | remote URL import refuses private, loopback, link-local, metadata, odd-spelling, credentialed and non-http URLs | PASS | 21 refused (URL_NOT_ALLOWED, URL_INVALID) |
| P6-STORAGE | storage report and cleanup only touch temporary files; outputs, assets and templates are never deleted | PASS | 59 MB assets, 59 MB outputs |
| P6-T03 | T03 freeze / rewind: source frame mapping is exact (freeze holds, rewind runs backwards, replay resumes), validated by the engine | PASS | frames 42 45 45 45 30 15 45 59 |
| P6-T03 | T03 renders end to end: original audio plays only in the normal-speed segments; CTA, music and SFX work | PASS | segments audible -20.8/-21 dB, silent -91/-91/-91 dB |
| P6-XPLAT | cross-platform tests (macOS / Linux) | MANUAL | Only Windows 11 was available. Code avoids shell strings and uses platform branches (taskkill vs process groups) but was not run elsewhere |
| PAIR | a connection code works once: wrong, reused, cancelled and expired codes are refused; the token is only returned to the one who redeems it | PASS | once, 7 days, refused when wrong / reused / cancelled / expired |
| PAIR | the installed helper: setup turns a code into config.json, the helper then connects with only that file, renders a video, and --disconnect removes it from the Studio | PASS | code -> config.json -> online -> rendered -> disconnected |
| PAIR | only one copy of the installed helper runs, and a helper older than the Studio requires stops instead of misbehaving | PASS | one copy only; too-old helper stops |
| PAIR | guessing connection codes is rate-limited | PASS | blocked after 10 tries a minute |
| PEOPLE | routing: a computer claims only its own person's videos; names match without regard to case; an owner cannot be faked from the request body; unnamed videos go to the server | PASS | own videos only, case-insensitive, no spoofing, unnamed -> server |
| PEOPLE | two real computers: Anna's video renders on Anna's, Ben's on Ben's, and neither computer ever downloads the other person's source video | PASS | Anna -> Anna PC, Ben -> Ben PC, nothing crossed |
| PEOPLE | computers belong to their owner: the list shows the owner, only the owner can remove one, "my computers online" counts yours only, and a connection code needs a name | PASS | owner shown, owner-only removal, counts per person, name required |
| PEOPLE | a CSV batch belongs to the person who started it: every row's video carries that name | PASS | 2 rows, both Anna's |
| PEOPLE | if the owner's computer is off, the server renders their video (and the colleague's computer does not take it) | PASS | server rendered it; Ben's computer left it alone |
| PEOPLE | in the browser: the first visit asks for your name before anything else, the name is shown and sent, and a colleague sees your computer but cannot remove it | PASS | name asked first, shown, remembered; others cannot remove your computer |
| PERF | drawing one video on 3 pages at once gives exactly the same frames as drawing it on one page | PASS | 90 frames identical |
| PERF | a batch of 6 videos on one computer with 2 video slots: never more than 2 at once, all finish, free memory stays safe | PASS | 6 videos, 2 at a time, lowest free memory 515 MB |
| PERF | cancelling a video drawn on several pages stops every page and FFmpeg; the agent then renders the next video | PASS | all pages stopped, then carried on |
| PERF | low memory: the computer stops taking videos, hands a running one back to the queue, and finishes everything when memory returns | PASS | paused, handed back, completed |
| PERF | GPU encoder (Intel Quick Sync): the video is encoded on the GPU, passes the same format checks and looks the same as the CPU video | PASS | quality score 0.9982 vs CPU |
| PERF | if the GPU encode fails, the video is silently redone on the CPU and still completes | PASS | fell back to the CPU, identical frames |
| UI | Render computers: a name typed in the box survives the 5-second refresh, Enter creates the connection, and the installer download starts | PASS | name kept, Enter works, download started |

### UI smoke checks

| Check | Result | Detail |
|---|---|---|
| Template Studio lists the starter templates | PASS | 3 templates |
| published template opens read-only | PASS |  |
| sandboxed preview renders the template (stage has text) | PASS | What would you say? \| CHALLENGE #027 \| How would you respond to this argument? |
| "Exact frame" renders the real export frame | PASS |  |
| draft autosaves | PASS |  |
| "Render sample clip" renders the draft to a playable low-resolution MP4 | PASS |  |
| Video Studio generates controls from the config | PASS | 9 controls (select, color, number...) |
| no animation / font picker in the production form | PASS |  |
| effective settings show the changed value and its source | PASS | Video shrink	15	your setting |
| per-setting reset restores the default | PASS |  |
| out-of-range value is refused with a message | PASS |  |
| bulk validation: inputs/short.mp4 is found (ready), inputs/nope.mp4 is reported missing | PASS | 2 rows |
| library Motion tab shows curated recipes with code snippets | PASS | 5 recipes |
| library Fonts tab previews the imported fonts with their licence | PASS |  |
| library Music tab warns about platform / commercial licensing | PASS |  |
| library Images tab lists the Lucide icons | PASS |  |
| no console errors, CSP violations or failed requests | PASS |  |

## Not verified (needs a person, another machine, or was not built)

* **Human visual approval of the exported MP4s.** The spec requires it before scaling. The automated checks cover format, timing, determinism, layout flags and levels, not taste. Contact sheets were looked at by the developer during the build, which is not an approval.
* **Listening test of audio mixes.** Levels, windows and clipping are measured; nobody has listened.
* **macOS / Linux.** Only Windows 11 was available.
* **Large batches and very long videos** were not benchmarked beyond the sizes in the acceptance suites.
* **Preview colour fidelity of the source video** is approximate (see Findings).

## Findings while testing

Real problems the tests exposed, now fixed (each has a regression test where practical):

1. **Determinism race.** Without waiting two animation frames before each capture, ~30-45 % of renders in fresh browser contexts differed from the reference by ~3,240 pixels (max channel diff 36). Fixed in the engine; repeated renders are now byte-identical (A04).
2. **Audio track shorter than the video.** With more than one audio branch an `aresample` placed before `apad` stopped the padding, so the audio of a T03 render ended at 6.0 s in a 9.0 s video. Found by the T03 audio-window check; fixed and covered by `test/audio-plan.test.js`.
3. **Cross-drive output move failed** (`EXDEV`) when the temp folder and `outputs/` were on different drives. Output is now copied beside the destination and renamed atomically.
4. **Static files could answer `/api/...` paths.** Static serving is now mounted after the API and its 404 handler.
5. **Remote download size cap** reported a generic "connection interrupted" instead of the size error (a race between `abort` and our own refusal). Fixed with a regression test.
6. **Batch paths** like `inputs/video1.mp4` (the form used in the supplied example CSV) were resolved against `inputs/` twice. Both `inputs/x.mp4` and `x.mp4` now work, still confined to that folder.
7. **Template network attempts were blocked by the CSP but not reported.** The runner now collects CSP violations and the publish check / job log report them (query strings removed).
8. **Dependency audit:** `archiver` (and its `glob` / `minimatch` chain) had moderate advisories in every available version, so it was dropped for a small dependency-free ZIP writer; `npm audit` reports 0 vulnerabilities.

Measured limitation: in the preview-vs-export comparison (A11) every pixel the template draws is identical (mean diff 0.00 in the text area), but pixels from the source video differ by about 5-9 / 255 on the saturated test pattern. The likely cause is that Chromium's video decoder and FFmpeg interpret an untagged colour matrix differently; this was not isolated further. The export is authoritative.

## Reproduce

```bat
cd app
npm ci && npx playwright install chromium && npm run clips
npm test
npm run acceptance:gate
npm run acceptance      rem ~30 minutes, renders real videos
npm run acceptance:ui
npm run report
```
