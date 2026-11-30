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

## 2. Prepare the computer (once)

It needs the same things as running the Studio locally: **Node.js 22+**, **FFmpeg + ffprobe** on the PATH, and this project.

```
git clone https://github.com/Habit10x/ss-studio.git
cd ss-studio/app
npm ci
npx playwright install chromium
```

## 3. Connect it

1. In the website click **Render computers → Connect a computer**, give it a name, **Create connection**.
2. Copy the command shown (it contains the site address and a one-time token) and run it in a terminal on that computer, for example (PowerShell):
   ```
   cd "<your folder>\app"
   $env:STUDIO_URL="https://your-studio.up.railway.app"; $env:AGENT_TOKEN="ssa_..."; npm run agent
   ```
3. The terminal says `connected to the Studio; waiting for videos to render`, and the website shows the computer with a green dot and `Render computers (1 online)`.

Now click **Generate** as usual. The job shows **on <computer name>** and renders on that machine. Leave the terminal open while you want it to work; press Ctrl+C to stop.

The token is shown only once and only a hash is stored on the server. If you lose it, **Revoke** the computer and create a new connection. Revoking stops it immediately.

## What to expect

* **Speed:** the same engine and settings as the server, so the video is identical (the test suite compares frames), just produced by your CPU. A recent desktop renders about 4 to 8 frames per second, so a 15-second video takes roughly a minute.
* **GPU:** this does **not** use your graphics card. Almost all the time goes into drawing each frame in Chromium, which is CPU work here, and the final encode is software x264 so the result stays identical everywhere. A faster CPU with more cores helps; a GPU does not.
* **One video at a time** per agent. Run agents on several computers and each takes the next waiting video.
* **Anyone using the website** can queue videos; whichever connected computer is free takes the next one. The agent does not care who asked.
* **Cancel** works: the agent stops within a couple of seconds and throws its partial work away.
* **If the computer goes to sleep, loses its connection or crashes** mid-video, the server notices (no report for `AGENT_LEASE_SECONDS`), puts the video back in the queue, and the next free computer (or the server, in `auto` mode) renders it from the start.
* **Cached downloads:** source videos and fonts are cached in `~/.speaksharp-agent/cache` (checked by checksum), so the second video from the same clip does not download it again.
* **The server checks every uploaded video** (size 1080×1920, 30 fps, H.264/AAC, duration within one frame) before accepting it, and refuses anything else.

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
* A video stays *queued*: in `agent` mode no computer is online (header shows `Render computers (0 online)`); connect one or set `RENDER_MODE=auto`.
