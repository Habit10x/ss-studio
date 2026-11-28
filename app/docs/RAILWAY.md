# Deploying SpeakSharp Studio on Railway

Railway builds the repo's `app/Dockerfile`, runs it as one service with a persistent volume, and puts HTTPS in front of it.

> **Status:** the app side of this (one port serving two hostnames, health probe, login, preview, headless render) is covered by the automated `auth` suite. The Docker image itself and Railway's build were **not** run by the author's tests (no Docker daemon was available), so the first build may need a small fix. Check the build logs.

## Why two hostnames on one service

Template JavaScript must run on a **different origin** from the Studio, so it can never touch your login session. Railway gives a service one public port, so the app serves both from the same port and tells them apart by hostname (`SINGLE_PORT=1`):

| Hostname | Serves |
|---|---|
| `studio.yourdomain.com` | the Studio (login, UI, API) |
| `render.yourdomain.com` | the template sandbox only |

Both hostnames point at the same Railway service. **You need a domain you control** (about $10/year) for at least the render hostname; Railway's free `*.up.railway.app` address can be one of the two, but the other must be a custom domain.

## Steps

1. **Push the repo to GitHub** (done: `Habit10x/ss-studio`).
2. In Railway: **New Project → Deploy from GitHub repo → ss-studio**.
3. Open the service **Settings** and set:
   * **Root Directory:** `app`
   * (Builder is picked up from `app/railway.json`: Dockerfile, health check `/healthz`.)
4. **Volume:** add a volume to the service and mount it at **`/data`**. Everything persistent lives there (templates, assets, jobs, finished videos). Without it, every redeploy erases your work.
5. **Networking → Custom domains:** add `studio.yourdomain.com` and `render.yourdomain.com` to the service (same port). Create the DNS records Railway shows (CNAME to the target it gives you) at your domain registrar.
6. **Variables** (Service → Variables):

   | Variable | Value |
   |---|---|
   | `SINGLE_PORT` | `1` |
   | `STUDIO_PASSWORD` | a long passphrase (at least 8 characters) |
   | `PUBLIC_URL` | `https://studio.yourdomain.com` |
   | `COMPOSITION_PUBLIC_URL` | `https://render.yourdomain.com` |
   | `TRUST_PROXY` | `1` |
   | `COOKIE_SECURE` | `1` |
   | `RENDER_CONCURRENCY` | `1` (raise only if the plan has CPU to spare) |

   Do **not** set `PORT`; Railway provides it and the app uses it. The Dockerfile already sets `BIND_HOST=0.0.0.0`, `STUDIO_DATA_DIR=/data/data`, `STUDIO_OUTPUT_DIR=/data/outputs` and `CHROMIUM_NO_SANDBOX=1`.
7. **Deploy.** The first start downloads nothing new but publishes the starter templates (about 20–60 seconds; the app answers `/healthz` immediately and the API says "starting up" until it is ready, `/readyz`).
8. Open `https://studio.yourdomain.com` and log in.

## Sizing and cost

* Each concurrent render needs about 1 CPU core and roughly 1–2 GB of memory (Chromium + FFmpeg). A 15-second video takes about a minute. Railway bills for the resources used, so a mostly idle Studio costs little; check your plan's limits and current prices on Railway.
* Large uploads: Railway's proxy has its own request limits, and I have not tested a multi-GB upload through it. For big source videos, use **Import from URL** (the app downloads it server-side) until you have tested uploads at your size.
* Source clips are capped at 180 s and output at 240 s by default (`MAX_SOURCE_SECONDS`, `MAX_TOTAL_SECONDS`).

## Things to know

* **One shared password**, no accounts. Anyone with it can run template JavaScript. Share it only with people you trust (see the README security notes).
* **Chromium runs with `--no-sandbox`** in the container; the container is the boundary.
* **Logout only clears the cookie.** A stolen session cookie works until it expires (12 h) unless you change `STUDIO_PASSWORD` (which signs everyone out).
* **Lockout uses the client address Railway forwards.** If Railway's edge places several proxies in front, all users can look like one address; the app then locks out all of them after 6 failed attempts for 10 minutes. Not a security problem, but worth knowing.
* **Backups:** the volume is not a backup. Download finished videos, and use Railway's volume backups if your plan has them.
* **The volume only grows.** The Studio never deletes published templates, assets or finished videos on its own.

## Troubleshooting

* *Build fails:* read the build log; the Dockerfile uses Playwright's `v1.65.1-noble` image (it must match the Playwright version in `package.json`).
* *Health check fails:* the service must answer `/healthz`. Look at the deploy logs for `Could not start: ...`; the app prints exactly which setting it refuses (for example a missing password, or `SINGLE_PORT` without both public URLs).
* *Login works but previews are blank:* the render hostname is not pointing at the same service, or `COMPOSITION_PUBLIC_URL` does not match it exactly (scheme and host).
* *"Forbidden host":* `PUBLIC_URL` must be exactly the address you type in the browser.
* *Data disappears after a redeploy:* the volume is not mounted at `/data`.
