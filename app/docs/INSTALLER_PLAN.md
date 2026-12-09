# Plan: "SpeakSharp Render" helper (Windows installer, Mac one-liner, full use of the computer's power)

Status: **plan only, nothing built yet.** The only thing done so far is installing the Inno Setup compiler into `installer/.tools/` (git-ignored) so the Windows installer can be built.

## 1. Goal

Rendering on your own computer today needs git, `npm ci`, FFmpeg, `npx playwright install chromium` and a pasted PowerShell command, and it uses the computer lightly (one video, one frame at a time, CPU only). Two goals:

**A. Easy to connect.** One guided flow on the website that detects the computer:

| The person is on | What happens |
|---|---|
| **Windows** | The `.exe` installer **downloads automatically**. They run it and paste the connection code. Uninstall from Windows Settings → Apps. |
| **Mac** | The website shows a **step-by-step Mac page**: open Terminal, paste **one line**, press Enter. Uninstall with one more line. |
| Linux / phone / tablet | A clear message ("open this page on the computer you want to render with"; Linux gets the manual steps). |

**B. Use the computer's resources, safely.** Render **several things in parallel** (frames, videos), always in **bounded batches** so the computer never runs out of memory or disk, and use the **GPU where it really helps**. The helper tunes itself to the machine it is on.

## 2. The "Render locally" panel (website)

1. **Render locally → Connect this computer** (named automatically; rename under Advanced).
2. The site detects the operating system and opens the matching tab. **Windows | Mac | Other** are always visible, because the computer you browse on may not be the one you want to connect.
   * **Windows:** the download starts right after **Create connection** (that click is the permission browsers need). **Download again** is shown if blocked. Three numbered steps and the code with **Copy**.
   * **Mac:** the one-line command with **Copy**, "how to open Terminal" (Cmd+Space, type *Terminal*), what the line does, a link to **read the script first**, and the uninstall line.
   * **Other:** the manual steps from `AGENT.md`.
3. The panel waits and turns green when the computer first reports: "**Connected: Office PC is online**". The computer list then shows its power: "4 threads, 7.8 GB, Intel UHD (QuickSync), 1 video × 2 pages".

**Detection** uses `navigator.userAgentData.platform` and falls back to `navigator.platform` / the user-agent text; an iPad posing as a Mac is told apart by its touch screen. A browser **cannot reliably tell Apple Silicon from Intel**, so the Mac script asks the Mac (`uname -m`). Detection is only a default; the tabs are the override.

## 3. How it works

```
website (Railway) ── queue + storage ──┐
                                       │ outbound HTTPS only (already built and tested)
your computer: SpeakSharp Render helper ◄┘
   = Node + FFmpeg + Chromium + our agent code, installed per user (no administrator / sudo)
```

The render agent is **already finished and tested** (claim, render, upload, verify, lease recovery). This work packages it, adds pairing, auto-start and uninstall for two operating systems, and makes it fast and safe on whatever machine it lands on.

### Pairing code vs. the connection (two different things)
**The connection is permanent.** Once a computer is set up it stays connected **until you uninstall the helper or click Revoke**. It reconnects by itself after every restart, reboot and upgrade; nobody enters anything again. The connection has **no expiry**.

**The pairing code is only the key used once, at setup.** It exists because the Mac one-liner puts the code in a command (shell history), so it must not be the permanent secret itself.
* **Create connection** makes a pairing code `ssc1.<site address + random secret + name>`. It is valid for **7 days by default** (`PAIR_CODE_DAYS`, allowed 1 to 30) and **works once**; only a hash is stored on the server.
* Setup exchanges it once (`POST /api/agent/pair`, rate-limited, constant-time compare) for the permanent agent token, stored only in the helper's `config.json` in the user's own folder.
* **One code = one computer**, so each computer can be seen and revoked separately. Connecting a second computer means creating a second code.
* Why "works once" even with a week of validity: after the first use a leaked copy (shell history, a chat message, the clipboard) is useless. Until it is used, the computer list shows it as **"waiting for setup (expires in N days)"** with a **Cancel** button, so an unused code is never invisible.
* An expired or cancelled code simply stops working; create a new one.
* The manual flow keeps working (`npm run agent -- --code <code>`); `AGENT_TOKEN` stays supported for scripts and tests.

**What can still end a connection** (besides uninstall and Revoke), so nothing is a surprise:
* The website's **address changes** (for example a regenerated Railway domain): the helper keeps the old address, so it needs a new code. A fixed address (custom domain) avoids this.
* The **server's data volume is erased or replaced**: the list of computers is stored there, so every helper is "rejected" until reconnected. The helper logs this and stops retrying hard.
* Changing `STUDIO_PASSWORD` does **not** disconnect computers; they use their own token, not the login.

## 4. Using the computer's full power, safely

### 4.1 What this PC is (so the plan is honest about gains)
The development PC is a modest laptop: **Intel Core i3-1115G4, 2 cores / 4 threads, 7.8 GB RAM, Intel UHD Graphics** (FFmpeg here lists the Intel QuickSync, NVIDIA, AMD and MediaFoundation H.264 encoders; whether one works depends on the hardware, so it is **tested, not assumed**). Gains here will be real but modest; a machine with 8+ cores and 16+ GB gains much more. **Nothing below is promised as "N times faster"; I measure first (4.6).**

### 4.2 Three kinds of parallelism
1. **Frames in parallel inside one video.** Each frame is a pure function of its time (the template contract guarantees it), so any browser page can draw any frame. A small **pool of pages** (2 to 4) takes **batches of consecutive frames** (for example 8 to 16 at a time) from a shared work queue; finished frames go into a **bounded reorder buffer** and are fed to **one** FFmpeg encoder **in order**. The output has the same format and timing as today. Why this first: it lowers the time of *every* video and uses little extra memory.
2. **Several videos at once** ("slots"). Today the agent does one video at a time. The server already lets one agent hold several jobs, so this is an agent-side change: the helper keeps claiming while it has a free slot and the resources allow it.
3. **The encoder.** x264 already uses many threads; the GPU option (4.4) can take this load off the CPU.

How a machine's budget is split: frame pages first (latency of each video, little RAM), then extra video slots when there are many queued videos (batches).

### 4.3 Staying safe: batches, limits and never crashing the PC
* **Performance level** (in `config.json`, changeable from the Start Menu): *Gentle* (about 25 % of the machine), *Balanced* (about 50 %, **default**), *Fast* (about 75 %), *Maximum*. The helper turns it into a CPU-thread budget and a memory budget.
* **Admission control before every claim:** enough **free RAM** (each page about 0.5 to 0.7 GB and each video about 0.3 GB for FFmpeg and frames, **to be measured**, plus a reserve of at least 1.5 GB or 25 %), enough **free disk** for the temporary frames, and a free slot. If not, the helper simply **doesn't claim**; the video waits in the queue (or another computer takes it).
* **Batches, not floods.** A CSV bulk job of up to 500 rows sits in the server's queue. The helper pulls only as many videos as it has slots, so there is never "everything at once". Several connected computers share the same queue.
* **Bounded everything:** the reorder buffer, the frame spool and the number of pages have hard limits.
* **Watchdog** (every 2 s): if free memory falls below the floor, stop claiming; if it keeps falling, **hand the video back** to the queue and retry it with fewer pages. A crashed Chromium page retries that video once with one page, then fails with a clear message instead of freezing the PC.
* **Below-normal CPU priority**, so the desktop stays responsive.
* **Laptops:** *render only when plugged in* (default **on**; checks AC power, and the helper idles on battery). Sleep mid-video is already handled: the lease expires and the video returns to the queue.
* Same rules apply on the server (`RENDER_PAGES`, default 1, unchanged unless set).

### 4.4 The GPU: what it can and cannot do (honest)
| Stage | Can the GPU help? | Plan |
|---|---|---|
| **Encoding** to MP4 | **Yes.** Intel QuickSync, NVIDIA NVENC, AMD AMF, Apple VideoToolbox | **`ENCODER=auto` (default):** at start the helper runs a one-second test encode on each available GPU encoder; if it works, videos are encoded on the GPU, otherwise x264 on the CPU. It frees CPU time for drawing, which matters most on a small CPU like this one. If a GPU encode fails mid-way the helper **silently redoes it with x264**. |
| **Drawing each frame** (Chromium) | In theory (GPU rasterization), but today it is **off on purpose** (`--disable-gpu`) so output is the same on every machine; with a GPU, anti-aliasing and filters can differ per driver, and drivers can crash | **Measure first** on this PC (speed and how much the frames differ). Offered only as an **experimental opt-in** (`GPU_DRAW=on`) if it is clearly faster and visually safe. Not in the default path. |
| Decoding the source clip | small | skipped for now |

Honest trade-offs: GPU-encoded video is **not byte-identical** to x264 and its size/quality at the same setting differ, so I tune it per vendor and require it to pass the **same checks** (1080×1920, 30 fps, H.264 yuv420p, BT.709, AAC, exact duration) plus a **quality score against the x264 version** of the same video (SSIM; the threshold is chosen from measured data). The GPU will **not** make frame drawing faster by default, and it will not give 10× overall. On this PC only **QuickSync** can be tested; NVENC, AMF and VideoToolbox will be **labelled unverified** until run on that hardware.

### 4.5 Settings and what the site shows
`config.json` holds `performance` (level), `pages`, `slots`, `encoder`, `onlyWhenPluggedIn`. The helper's heartbeat reports its capabilities (threads, memory, GPU encoder found, pages × slots), and the website shows them in the computer list.

### 4.6 Self-tuning speed test
`npm run bench` (and the installer's first start, and a Start Menu item **Run speed test**, about 1 minute) renders a short fixed template with a matrix: pages 1/2/3/4 × encoder x264/GPU. It records frames per second and **peak memory** for each, picks the **fastest combination that stays inside the memory budget**, and stores it in `config.json`. So defaults come from measurement on **that machine**, not from guesses, and I get real numbers for this PC to report back.

## 5. Windows: `SpeakSharp-Render-Setup.exe`

Inno Setup, **per user** (`%LOCALAPPDATA%\SpeakSharp Render`), no administrator rights.

| Folder / file | Content |
|---|---|
| `bin\speaksharp-render.exe` | a copy of `node.exe`, renamed so Task Manager shows a clear name and "stop" can target it |
| `bin\ffmpeg.exe`, `ffprobe.exe` | the FFmpeg build used for all tests |
| `browsers\` | Chromium headless shell, the revision Playwright 1.65.1 pins |
| `app\` | only the files the agent imports (found automatically at build time), plus `playwright` |
| `config.json` | site address, token, performance settings |
| `cache\`, `logs\` | created while running; removed on uninstall |
| `start-helper.vbs` | starts the helper with no window |
| `unins000.exe` | the uninstaller (registered in Windows Settings → Apps) |

* **Wizard:** Welcome → connection code (pre-filled if copied from the site, otherwise paste) → install → finish (speed test runs in the background on first start). Silent: `/VERYSILENT /CODE=...`.
* **Starts** at login (current-user Run entry) and right after install; hidden.
* **Start Menu:** Start, Stop (pause), Open log, Performance settings, Run speed test, Change connection code, Uninstall.
* **Upgrade:** installing over the old version stops the helper, replaces files and **keeps the connection and settings**.
* **Uninstall:** stop the process tree (Chromium and FFmpeg too) → tell the website to forget this computer (`POST /api/agent/disconnect`, best effort; Revoke on the site still works) → delete all files and the start-up entry.
* **Download link:** `INSTALLER_URL`, defaulting to the GitHub Release `…/releases/latest/download/SpeakSharp-Render-Setup.exe` (the repo is public).

## 6. Mac: one-line Terminal installer

The site shows (real address and code filled in):

```
curl -fsSL https://<your-site>/install/mac.sh | bash -s -- ssc1.xxxxxxxx
```

* **Why a line and not an app:** a file fetched by `curl` is not quarantined, so macOS Gatekeeper shows **no warning** and no paid Apple signing is needed. A signed `.pkg` (Apple developer account, about US$99/year, plus a Mac to build) can come later.
* **The script** (served at `/install/mac.sh`, readable before running, contains no secrets):
  1. checks macOS version and CPU (`uname -m`: `arm64` or `x86_64`);
  2. downloads pinned **Node**, **FFmpeg** (per CPU) and the **agent bundle** (`/install/agent.tgz`, so the helper always matches the site), verifying a **SHA-256** for each;
  3. downloads Chromium via Playwright's installer into the helper's folder;
  4. exchanges the pairing code for the token and writes `config.json`;
  5. installs a **LaunchAgent** (`~/Library/LaunchAgents/com.speaksharp.render.plist`: start at login, restart on crash, low priority) and starts it, then runs the speed test;
  6. prints "Done. Your Mac should now show as online on the website."
* Everything lives in `~/Library/Application Support/SpeakSharp Render`; logs in `~/Library/Logs/SpeakSharp Render/`. No `sudo`. Running the line again repairs or updates.
* **Mac GPU:** Apple's VideoToolbox encoder is tried by the same `ENCODER=auto` test.
* **Uninstall (one line, shown on the Mac tab):** `bash "$HOME/Library/Application Support/SpeakSharp Render/uninstall.sh"`: removes the LaunchAgent, tells the site to forget the Mac, deletes the folder and logs.

## 7. Helper behaviour (both systems, shared code)

* One copy at a time (named pipe on Windows, lock file on Mac), a rotating `agent.log`, leftover temp folders cleaned at start.
* If the server says the helper is too old (`minAgentVersion`), it stops and logs "please reinstall", so a future protocol change never silently breaks installed helpers.
* All paths, locking, process stopping, power checks and log locations go through small helpers; no Windows-only assumptions in the agent.

## 8. Work breakdown and phases

Recommended order: **performance core first** (it is measurable, benefits Railway too, and installed helpers are snapshots, so the installer should package the final engine), then **pairing + Windows installer**, then **Mac**.

**Phase 1: performance core (testable here)**

| # | Piece | Where |
|---|---|---|
| 1 | **Page pool + batched frame hand-out + reorder buffer** (`pages` option; 1 = today's path unchanged) | `src/renderer.js` |
| 2 | **Encoder selection** (`auto/cpu/gpu`, test encode, per-vendor settings, silent x264 fallback) | `src/ffmpeg.js` |
| 3 | **Resource governor:** profile, performance levels, admission control, watchdog, power check | `agent/governor.mjs` |
| 4 | **Video slots:** claim loop with several concurrent jobs, per-job cleanup | `agent/agent.mjs` |
| 5 | **Speed test** and auto-tune | `agent/bench.mjs` |
| 6 | Heartbeat reports capabilities; site shows them | `src/server.js`, `public/renderers.js` |

**Phase 2: pairing + Windows**

| # | Piece | Where |
|---|---|---|
| 7 | Pairing: create code, `POST /api/agent/pair`, expiry, rate limit, "waiting" row, `POST /api/agent/disconnect`, `minAgentVersion` | `src/agents.js`, `src/server.js`, `src/config.js` |
| 8 | Shared code encode/decode | `public/connection-code.js` |
| 9 | Agent: `--code`/`--config`, log file, priority, lock, temp cleanup, `--disconnect`; `launch.mjs`, `setup.mjs` | `agent/` |
| 10 | Panel: OS detection, tabs, auto-download, copy buttons, "connected" confirmation | `public/renderers.js`, `styles.css` |
| 11 | Build script and Inno Setup script | `installer/build.mjs`, `installer/speaksharp-render.iss` |

**Phase 3: Mac**: `mac.sh`, `uninstall.sh`, LaunchAgent template, `agent.tgz` build, open `/install/*` routes (`installer/mac/`, `src/server.js`, `Dockerfile`).

**Phase 4 (optional): release automation.** GitHub Actions builds the Windows installer on a Windows runner and attaches it to a Release (pushing a workflow file needs a token with the `workflow` scope; yours may not have it).

## 9. How it will be tested

1. **Frame-parallel correctness:** render the same videos with 1, 2 and 4 pages and compare **every frame** (hash): they must match the single-page frames; audio, duration and format unchanged. Cancel during a parallel render stops all pages and FFmpeg and leaves no files. A page killed mid-render triggers the retry with fewer pages.
2. **Batches and limits:** a 12-row bulk job with 2 slots: the server never sees more than 2 videos rendering at once, all 12 finish, **peak memory stays inside the budget** (measured). Simulated low memory and low disk (test overrides) make the helper **stop claiming** and recover when resources return. A simulated crash of one render doesn't take down the others.
3. **GPU:** on this PC the Intel QuickSync encode is run for real: output passes the **same verification**, quality score vs x264 reported, speed compared; a **forced GPU failure** proves the silent x264 fallback produces a valid video. NVENC, AMF and VideoToolbox are **not testable here**.
4. **Speed test and defaults:** `npm run bench` results for this PC (fps and peak memory per setting) are recorded, so we can see what parallelism and GPU really gave.
5. **Pairing and detection:** code round trip, expiry, single use, tampering, rate limit; OS-detection function on a table of real user-agent strings; panel tabs and auto-download trigger.
6. **Windows installer end-to-end** (opt-in `installer` suite; needs the built `.exe`): throwaway Studio, real silent install into a temp folder, computer shows **online**, **renders a real video**, Stop kills Chromium and FFmpeg too, **upgrade over the top** keeps the connection, **silent uninstall** leaves no process, folder, start-up entry or site entry.
7. **Mac:** I have no Mac. The repo is public, so GitHub's **free macOS runners** (Apple Silicon and Intel) can run the real one-liner against a throwaway Studio, check online + a rendered video, then the uninstall line. LaunchAgent "start at login" is limited in CI, so I'd still ask you (or someone) to try it once on a real Mac. Until then the Mac path is labelled **unverified**.
8. **Not testable by me:** SmartScreen/Gatekeeper wording on other PCs, other Windows or macOS versions, antivirus reactions, NVIDIA/AMD/Apple GPU encoders.

## 10. Decisions

Settled by you:
* Windows = downloaded `.exe`; Mac = one-line Terminal installer; the website detects the device and picks.
* Use the machine's resources in parallel, in safe batches, with the GPU where available.

Still open (recommendation first):
1. **Order of work.** Performance core → pairing + Windows installer → Mac (as above).
2. **Default level.** *Balanced* (about half the machine), laptops "only when plugged in". Say if you want *Fast* as the default.
3. **Size.** FFmpeg here is about 222 MB per program (two programs); estimated installer **roughly 400 MB** (to be measured). Keep it bundled (works offline) and shrink later, or download FFmpeg and Chromium during install (about 80 MB installer, needs internet).
4. **Hosting the installer.** GitHub Release (public repo). I upload only after you say so, or Phase 4 builds it in CI.
5. **FFmpeg licence.** The bundled Windows build is GPL. Fine for your own team; if the installer ever goes to the public, FFmpeg's source must also be offered. Tell me if outsiders will get it.
6. **Mac FFmpeg source.** I must pick a pinned build per CPU and verify it runs unsigned on Apple Silicon; the main Mac unknown, which CI will show.
7. **Tray icon / pause button:** not in the first version (Start Menu Stop covers it).
8. **Pasting the code.** v1 asks for the code once on one installer page (pre-filled if you copied it from the site). A later option removes even that: the installer opens the website, you click **Approve this computer**, and the helper receives its connection with nothing pasted (a "device approval" flow). I would add it after v1 if pasting feels like friction.

## 11. Honest limits

* **Same video on every computer?** Chromium draws text slightly differently on Windows, macOS and Linux, and a **GPU-encoded** file differs from an x264 one. Videos look the same, but a video from your PC, a Mac and Railway are **not guaranteed pixel-identical**. My earlier "bit-identical" test compared the agent with the server **on the same PC**; `AGENT.md` (which also says "does not use your graphics card") will be corrected once this is built.
* Parallelism is limited by the machine: on a 2-core, 8 GB laptop expect a modest gain; the helper deliberately stays inside its memory budget rather than chase speed.
* The Windows installer is **not code-signed**: SmartScreen warns on first run (More info → Run anyway). Removing that needs a paid certificate.
* The installed helper is a **snapshot**; the version check tells people to reinstall after engine changes. Auto-update is a later feature.
* Large videos through Railway's proxy are still untested.
