# Cloud FFmpeg on Rendi

Rendi ([rendi.dev](https://www.rendi.dev)) runs one FFmpeg command in the cloud. The Studio uses it for the **FFmpeg step of the fast (hybrid) renderer**: composing the steady stretches, joining the browser's frames and encoding with the audio. The browser drawing (a few seconds) and the quality check stay on the server. Videos the fast renderer cannot handle, and renders done on your own computers, are not affected.

## Turn it on

Set `RENDI_API_KEY` on the server (Railway → Variables). That is all: `RENDER_FFMPEG=auto` (the default) uses Rendi whenever a key is present. `RENDER_FFMPEG=local` switches it off, `rendi` is the same as `auto` but logs a warning when there is no key.

| Variable | Default | Meaning |
|---|---|---|
| `RENDI_API_KEY` | empty | your Rendi key (never commit it) |
| `RENDER_FFMPEG` | `auto` | `auto` / `rendi` / `local` |
| `RENDI_MAX_SECONDS` | `60` | longest FFmpeg run to allow: Free plan 60, Pro 600 |
| `RENDI_VCPU` | `4` | vCPUs to request (must be within your plan) |
| `RENDI_LINK_MINUTES` | `60` | hard lifetime of the secret download links |

## How the files reach Rendi

Rendi downloads its inputs by public URL. For each video the server publishes every input (source video, music, the layer pictures, the browser's animated frames packed into one lossless file) at `https://<your site>/rendi-in/<192-bit random token>/<name>`, tells Rendi, and removes the links when the run ends. The token is the only credential, so those links need no login. This works on Rendi's Free plan and needs the site to be public (https). On a plan that allows uploads and a server that is not public (a local run), set nothing: it uploads the files to Rendi instead.

## When Rendi cannot do it

Any failure (no key, plan limit, 403 from Rendi, run longer than `RENDI_MAX_SECONDS`, a download error) is logged as `Rendi could not encode this video (...)` and the same step runs on the server, so a video never fails because of Rendi. After a 401/403 Rendi is skipped for 10 minutes. The quality check always runs on the finished MP4, wherever it was made.

## Limits to know

* Free plan: 1 minute per FFmpeg run, 4 vCPU, 4 commands per minute. A 15 s video needs about 20–30 s of FFmpeg on 4 vCPU, so Free is fine for videos up to roughly 30 s; longer ones time out and fall back to the server. Pro (10 minutes per run) covers a 60 s video.
* Billing is by data processed (input plus output size), not by time.
* Test hook: `RENDI_DRY_RUN=1` runs the converted command on this computer instead of Rendi; it proves the conversion without using the account.
