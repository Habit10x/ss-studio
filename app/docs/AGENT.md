# Rendering on your own computer (render agent)

The hosted website is slow at rendering because a small cloud server has little CPU. A **render agent** lets a computer you own do the heavy work: the website stays the control panel (templates, jobs, downloads), and the agent renders the queued videos with *that computer's* CPU and sends the finished MP4 back.

```
 browser ──► website (Railway) ◄── polls every 2 s ── render agent (your PC)
              queue, storage                           downloads source + assets (cached)
              verifies + stores the MP4  ◄── upload ── renders with its own Chromium + FFmpeg
```

The agent only makes **outbound** connections to the website, so no port-forwarding, firewall changes or public IP are needed on your computer.

## 1. Tell the server to use agents

On the server (Railway → Variables) set **`RENDER_MODE`**:

| Value | Behaviour |
|---|---|
| `server` (default) | the server renders everything itself; agents are ignored |
| `auto` (**recommended**) | a connected computer renders while it is online; if none is online the server renders as before |
| `agent` | only connected computers render. With none online, videos wait in the queue. Lets you run the server on the smallest plan |

Optional: `AGENT_LEASE_SECONDS` (default 90: a video whose computer goes silent this long goes back into the queue), `AGENT_ONLINE_SECONDS` (default 30), `MAX_OUTPUT_BYTES` (default 4 GB).

## 2. Connect a computer (Render locally)

In the website click **Render locally** (top bar; it reads *On* when one of your computers is online) and then the big **Connect this computer** button. The computer is named automatically ("Windows PC", "Mac"...); to choose a name, open **Advanced** first. The site detects the computer you are on and shows three short steps for it (Windows: download, install, connected; Mac: one line for Terminal). The tabs **Windows | Mac | Other** are always there, because you may be setting up a different computer than the one you browse on. When the computer comes online the panel says **Connected** by itself. Mode, queue and hardware details are under **Advanced**.

### Windows: installer

1. The installer `SpeakSharp-Render-Setup.exe` **downloads by itself** when you create the connection (**Download again** is on the page if the browser blocked it). The download address is `INSTALLER_URL` on the server (default: the latest GitHub release of this project).
2. Open it. Windows may say "Windows protected your PC" because the installer is not code-signed yet: choose **More info → Run anyway**.
3. The "Connect this computer" page has the connection code filled in (the website copied it to your clipboard); otherwise paste it.
4. Finish. A quiet helper starts at once and again whenever you sign in to Windows. Nothing else to install: Node, FFmpeg and the browser are inside (about 0.8 to 0.9 GB on disk).

Start menu → *SpeakSharp Render*: **Start rendering**, **Stop rendering (pause)**, **Open log**, **Run speed test**, **Change connection code**, **Uninstall**. You can also uninstall from Windows Settings → Apps. Uninstalling stops the helper, removes this computer from the website's list and deletes every file and the start-up entry. Installing a newer version over the old one keeps the connection and settings.

### Mac: one line in Terminal

The Mac tab shows one line, for example `curl -fsSL https://your-studio.up.railway.app/install/mac.sh | bash -s -- ssc1.…`. Open **Terminal** (Cmd+Space, type *Terminal*), paste it, press Enter. It downloads Node, FFmpeg and the browser into your own folders (no password, no `sudo`), connects, and installs a LaunchAgent so the helper starts at login. Files fetched this way carry no macOS quarantine mark, so there is no "unidentified developer" warning. The page links to the script so you can read it first. Remove it with `bash "$HOME/Library/Application Support/SpeakSharp Render/uninstall.sh"`. Before it connects, the installer runs `agent.mjs --selftest` (FFmpeg and ffprobe, the H.264 and AAC encoders, every video and audio filter the renderer uses, and the browser drawing a frame) and stops with the failing line if this Mac cannot render, without using up your connection code. The helper reads the Mac's available memory from `vm_stat` (macOS counts idle memory as cache, so the usual figure makes a healthy Mac look full), keeps the Mac awake with `caffeinate` only while a video is rendering, and runs as a normal-priority LaunchAgent (the "Background" setting would limit it to the slow efficiency cores of an Apple Silicon Mac). **The Mac installer has not yet been run on a real Mac**; if it fails, the Terminal output shows where.

### Other (developers)

You need **Node.js 22+**, **FFmpeg + ffprobe** on the PATH, and this project (`git clone`, `cd app`, `npm ci`, `npx playwright install chromium`). Then use the commands on the *Other* tab, which are the same as:

```
node agent/setup.mjs --code ssc1.… --config ~/.speaksharp-agent/config.json
AGENT_CONFIG=~/.speaksharp-agent/config.json npm run agent
```

(`STUDIO_URL` + `AGENT_TOKEN` still work for scripts.) The helper's console says `connected to the Studio; waiting for videos to render` and the website shows a green dot.

### How the connection works

* The **connection code** is only the key used once, at setup. It works **once** and is valid for **7 days** (`PAIR_CODE_DAYS`, 1 to 30); until then the computer shows in the list as *waiting for setup* with a **Cancel** button. Setup exchanges it for the **permanent token**, which is stored only in `config.json` on that computer (the server keeps only a hash).
* **The connection never expires.** It lasts until you uninstall the helper or click **Revoke**, and survives restarts, reboots and upgrades.
* It ends early if the **website address changes** (a new Railway domain: create a new code) or the **server's data volume is erased**. Changing the website password does not disconnect computers.
* One code connects one computer, so each can be seen and revoked separately.
* A helper older than the website allows (`minAgentVersion`) stops and says to install the newest one.

Now click **Generate** as usual. The job shows **on <computer name>** and renders on that machine.

## What to expect

* **Fast renderer:** for the usual creative (a video in a window with text and graphics, templates T01 and T02) the helper builds the long steady stretches with FFmpeg from a few captured layers instead of taking a browser screenshot of every frame. On a 63-second creative on a small laptop this took **63 s instead of 245 s**, with no temporary frame files; the result is checked against the browser's own render and replaced by a normal render if it differs. Templates it cannot reproduce (T03, blurs, rotation, canvas ...) use the normal renderer. See [`PERFORMANCE.md`](PERFORMANCE.md).
* **Speed (normal renderer):** the same engine and settings as the server, produced by your computer's CPU. Measured on a 4-thread laptop (Core i3, 8 GB): about **11 frames per second** drawing on one page and about **15** on two pages, so a 15-second video takes roughly 30 to 40 seconds. Faster machines with more cores gain more.
* **Frames, not only videos, run in parallel.** One video is drawn on several browser pages at once (each frame depends only on its own time, so any page can draw any frame); the frames are handed to the encoder in order. The result is **frame-identical** to drawing on one page (the test suite compares every frame). See *How much of the computer it uses* below.
* **GPU:** used **only for the final encode** and **only when it is measurably faster**. At first start the helper tests every GPU encoder it finds (Intel Quick Sync, NVIDIA NVENC, AMD AMF, Apple VideoToolbox) with a real encode, runs the speed test, and uses the GPU only if it is at least 10 % faster and the picture scores at least 0.99 (SSIM) against the CPU encode. **On the Core i3 laptop the GPU was not faster end to end** (Quick Sync encodes faster alone, but drawing the frames is the limit), so the CPU encoder is used there. Drawing the frames is not done on the GPU: it is switched off on purpose so the picture does not depend on the graphics driver. If a GPU encode fails the video is silently redone on the CPU. Only Intel Quick Sync has been tested; NVENC, AMF and VideoToolbox are untested.
* **Several videos at once** if the computer has room (see below); otherwise one at a time. Run helpers on several computers and each takes the next waiting video.
* Because x264 output depends slightly on how many threads it used, a video rendered here and the same video rendered on the server can differ in a few bytes while every frame looks the same (the average difference between frames measured 0.0000). Text can also be anti-aliased slightly differently on Windows, macOS and Linux, so videos from different operating systems are **not guaranteed pixel-identical**.
* **Each person renders on their own computers** (see *A team: each person's own computers* below). A colleague's videos never go to your computer.
* **Cancel** works: the agent stops within a couple of seconds and throws its partial work away.
* **If the computer goes to sleep, loses its connection or crashes** mid-video, the server notices (no report for `AGENT_LEASE_SECONDS`), puts the video back in the queue, and the next free computer (or the server, in `auto` mode) renders it from the start.
* **Cached downloads:** source videos and fonts are cached in `~/.speaksharp-agent/cache` (checked by checksum), so the second video from the same clip does not download it again.
* **The server checks every uploaded video** (size 1080×1920, 30 fps, H.264/AAC, duration within one frame) before accepting it, and refuses anything else.

## A team: each person's own computers

For a team of, say, 5 to 10 people, each with their own laptop or PC (Windows or Mac), every person's videos render **only on that person's own computer**.

* **Who you are.** The first time someone opens the website it asks **"Who are you?"** and keeps the name in that browser (the header then shows **You: Anna**; click it to change). Every video and every CSV batch you create is tagged with that name, and so is every computer you connect: *Render locally* needs your name first.
* **Routing.** A computer only takes videos tagged with its owner's name. Names match without regard to capitals or extra spaces ("Anna" = " anna "). Your computer is never offered a colleague's video and never downloads a colleague's source video; their computer is the only one that does. This is tested with two simulated people, each with a real computer (see `suite-people`).
* **When your computer is off.** In `RENDER_MODE=auto` the **server renders your video itself** (slower, but never stuck) while you have no computer online, and your computer takes over again when it is back. In `RENDER_MODE=agent` the video waits for your computer instead.
* **Private to you.** Other people never see or use what is yours, and this is enforced by the server on every route, not only hidden in the page:
  * your **computers** and connection codes (the *Render locally* panel and its On/Off status show only yours; a teammate's computer does not appear at all);
  * your **videos and their downloads**, and the **queue figures** ("2 waiting, 1 rendering" counts only your own work, not the team's workload);
  * your uploaded **source videos** (they are not in anyone else's video list or library page, cannot be opened, downloaded, streamed or used for a video by anyone else, and uploading the same file as a colleague gives each of you your own copy);
  * your **CSV batches**.
  Asking for someone else's item by its address answers "not found". Fonts, music, sound effects, images and **templates are the shared library** and stay shared.
* **Only the owner can remove a computer** or cancel its connection code.
* **Shared items.** Anything with no owner (made before names existed, or by a script that calls the API directly without a name) is shared: everyone can see it, and only computers connected without a name, or the server, render it.

### Employee accounts (a username and password each)

Set `STUDIO_ADMIN_USER` and `STUDIO_ADMIN_PASSWORD` on the server and the shared password is replaced by **individual accounts**:

* **Log in** with a username and password. Who you are comes **only from your login session**: a name in a header, an address or a request body changes nothing, so nobody can see or use a colleague's videos, source videos, batches or computers by typing their name.
* **The administrator** (the account named by the environment) adds employees in the page: your name button → *Manage the team* → *Add employee* (username, name, first password). They can also set a new password for someone and disable an account. Disabling signs the person out at once and removes their connected computers. The last active administrator can never be disabled or demoted, and nobody can disable themselves. An administrator manages people and their computers, **not their videos**.
* **Every employee** can change their own password (name button → *Change your password*); that signs out their other sessions.
* **Connecting a computer** while logged in makes it that employee's computer automatically; nobody types a name.
* **Rendering on the employee's own computer is opt-in.** `RENDER_MODE` defaults to `server`, also with accounts: the server renders every video (the fast renderer's FFmpeg step runs on Rendi when `RENDI_API_KEY` is set, see [`RENDI.md`](RENDI.md)). Set `RENDER_MODE=agent` and each video waits for its owner's own computer (the job panel says "Waiting for your computer"); `RENDER_MODE=auto` lets the server render while the owner's computer is off.
* Passwords are stored only as scrypt hashes in `data/users.json`; repeated wrong passwords lock logins for ten minutes (per address and per username); the session lasts `STUDIO_SESSION_HOURS` (12).
* Videos made before accounts existed belong to the name that was typed then; an employee whose username is that name sees them.

### Helpers update themselves

An installed helper (started by `launch.mjs`, which the installers set up) keeps itself current. Every heartbeat carries the website's helper bundle (`version`, a content `hash`, the playwright version). A helper whose own `.bundle.json` differs downloads `/install/agent.tgz`, checks its size, SHA-256 and files, unpacks it beside the installed copy and, **when no video is rendering**, exits with code 75; the supervisor swaps the new copy in and starts it. If the new copy does not stay up for 90 seconds the supervisor puts the old one back and never tries that release again. Only the helper's own code changes: when a release needs another browser component the helper reports "needs the helper reinstalled" instead of updating. `AGENT_UPDATE=off` (server) or `AGENT_AUTOUPDATE=0` (helper) turns it off; a helper started by hand (`npm run agent`) never updates itself.

At start the helper also runs the self-test (`agent.mjs --selftest`) and reports the result and its update state to the website.

### First passwords, readiness and the rollout check

A password an administrator sets (a new employee, or a reset) is only a **first password**: the person must choose their own at their first login before anything else works. The Team screen shows each person's readiness (invited / no computer / computer offline / cannot render / ready) and shows a card to copy with the address, username and first password. `STUDIO_URL=... ADMIN_USER=... ADMIN_PASSWORD=... node scripts/rollout-check.mjs [--watch]` prints the same verdicts in a terminal and exits 1 while anyone is not ready.

**This is a trusted-team arrangement, not a security boundary.** There is one shared Studio password and no individual accounts, so anyone who knows the password could type another person's name and then see that person's videos, and could make videos that render on that person's computer. If you need protection against that, the next step is individual logins (a password per person); it is not built.

## How much of the computer it uses

The helper never takes more than the **performance level** allows, and it never starts a video the computer cannot hold.

| Level | Share of the CPU threads and memory |
|---|---|
| `gentle` | about 25 % |
| `balanced` (**default**) | about 50 % |
| `fast` | about 75 % |
| `maximum` | everything except a safety reserve |

From the level it works out how many **videos at once** (slots) and how many **drawing pages per video**. Examples: a 4-thread, 8 GB laptop on `balanced` runs 1 video on 2 pages; a 16-thread, 32 GB desktop runs 2 videos on 4 pages each.

* **Before every video** it checks free memory (it keeps at least 512 MB or 5 % of the total free for your own programs, so one video needs roughly 1 GB free on an idle 8 GB laptop and about 1.4 GB when another video is running), free disk space (at least 3 GB) and a free slot. Rendering **on battery is allowed** by default (it is slower; set `AGENT_ONLY_PLUGGED_IN=1` to render only when plugged in). When it holds off, the website shows the reason with the numbers next to the waiting video. If something is short it does not take the video; it stays in the queue, or another computer takes it. When memory is only a little short it draws on fewer pages instead of refusing.
* **While rendering** it watches memory every 2 seconds. If memory gets low it stops taking new videos; if it gets critically low it **hands the newest video back** to the queue (it is rendered later, or by another computer). If a drawing page crashes, that video is retried once on a single page.
* **A big CSV batch** is never started all at once: the helper takes only as many videos as it has slots, and the rest wait in the website's queue.
* It runs at **below-normal priority**, so the computer stays usable.
* **Speed test:** `node agent/agent.mjs --tune ...` (or **Run speed test** in the Start menu of the installed helper) renders a short generated video with different settings and keeps the fastest safe one in `config.json`.

Settings (command line, environment variable or `config.json`): `--performance` / `AGENT_PERFORMANCE`, `--pages` / `AGENT_PAGES`, `--slots` / `AGENT_SLOTS`, `--encoder auto|cpu|gpu` / `AGENT_ENCODER`, `AGENT_ONLY_PLUGGED_IN=1` to render only when plugged in, `AGENT_LOW_PRIORITY=0`. The server itself uses `RENDER_PAGES`, `RENDER_BATCH_FRAMES`, `RENDER_ENCODER` (defaults: 1, 8, `cpu`, i.e. unchanged).

The memory costs behind these decisions (about 350 MB per video plus 500 MB per page) are measured on one laptop and are estimates; the live memory checks are what actually protect the computer.

## Security

* Only connect computers you trust, and only to a Studio you trust: the agent runs that Studio's template code in a locked-down local Chromium (no network except its own session, strict content policy) and decodes the media it sends.
* A token lets its holder claim and upload videos for your queue. It cannot read templates or use the Studio's other functions, and the login cookie does not work on the agent endpoints.
* The agent endpoints are `/api/agent/...`, reachable only with a valid token. Everything else still needs the website login.

## Limits and honest caveats

* **Big files through the website:** the agent downloads source videos from, and uploads finished videos to, the server. A hosting platform's proxy may limit very large transfers; I have tested the transfer logic locally but not multi-GB files through Railway.
* **Two computers hold no shared state**, so a video can only be rendered by one computer at a time; there is no splitting one video across several machines.
* **Windows tested.** The agent has been run on Windows 11 only.

## Troubleshooting

* `The Studio rejected this token`: revoked or mistyped; create a new connection.
* `cannot reach the Studio`: wrong `STUDIO_URL` (use the exact https address) or no internet; it keeps retrying.
* `FFmpeg was not found`: install FFmpeg and make sure `ffmpeg -version` works in the same terminal, or set `FFMPEG_PATH` / `FFPROBE_PATH`.
* `Chromium is not available`: run `npx playwright install chromium` inside the `app` folder.
* A video stays *queued*: in `agent` mode no computer is online (header shows `Render locally · Off`); connect one or set `RENDER_MODE=auto`.
