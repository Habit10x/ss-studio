# Deploying SpeakSharp Studio on Render

Render builds the repo's `app/Dockerfile`, runs it as one web service with a persistent disk, and puts HTTPS in front of it. The setup is the same as [Railway option A](RAILWAY.md) (`SINGLE_ORIGIN=1`, one address, the preview isolated by a sandboxed iframe); read that page's "How template code is isolated" row before you share the password.

> **Status:** the app side (login, health probe, preview sandbox, headless render) is the same code the `auth` suite covers. `render.yaml` and the Render-specific settings below were written from Render's documentation and have **not** been run on a real Render account; if the build or first start fails, send me the deploy log.

## Quick start (Blueprint)

1. Push the repo to GitHub (`render.yaml` is at the repo root).
2. In Render: **New → Blueprint**, pick the repo. Render reads [`render.yaml`](../../render.yaml) and shows the service, its disk and its price **before** you apply.
3. Fill in the two secrets it asks for: `STUDIO_ADMIN_USER` and `STUDIO_ADMIN_PASSWORD` (the first administrator; use a long password and change it after the first login). Employees get their own login from the Team screen.
4. **Apply.** The first start publishes the starter templates (20 to 60 seconds). Open `https://<service>.onrender.com` and log in.

You do **not** need `PUBLIC_URL`: the app reads Render's `RENDER_EXTERNAL_URL` automatically when `SINGLE_ORIGIN=1`.

## Manual setup (no Blueprint)

**New → Web Service → Build and deploy from a Git repo**, then:

| Setting | Value |
|---|---|
| Language / Runtime | Docker |
| Root Directory | `app` |
| Dockerfile Path | `./Dockerfile` |
| Instance type | a paid type with at least 2 vCPU / 4 GB RAM for rendering on the server (see Sizing) |
| Health Check Path | `/healthz` |
| Disk | mount path `/data` (a disk needs a paid instance type) |

Environment variables:

| Variable | Value |
|---|---|
| `SINGLE_ORIGIN` | `1` |
| `PORT` | `3000` (Render defaults to 10000; the app and the Dockerfile use 3000) |
| `STUDIO_ADMIN_USER`, `STUDIO_ADMIN_PASSWORD` | the first administrator |
| `TRUST_PROXY` | `1` |
| `COOKIE_SECURE` | `1` |
| `RENDER_CONCURRENCY` | `auto` |
| `RENDER_MODE` | `auto` (render on a connected computer when one is online, see [`AGENT.md`](AGENT.md)) |

## Your own domain

Add the domain under **Settings → Custom Domains** and set `PUBLIC_URL=https://that-address` (it overrides `RENDER_EXTERNAL_URL`). For the two-hostname setup (`SINGLE_PORT=1`) add both hostnames to the same service and set `PUBLIC_URL` and `COMPOSITION_PUBLIC_URL` as in [RAILWAY.md, option B](RAILWAY.md); remove `SINGLE_ORIGIN`, the app refuses to start with both. A render helper keeps the old address, so after a domain change connect it again with a new code ([`AGENT.md`](AGENT.md)).

## Sizing and cost

* A render needs about 1 core and 1 to 2 GB of memory (Chromium + FFmpeg). Render instances are a fixed size and a fixed monthly price whether or not anything is rendering; check Render's pricing page for the current sizes. `render.yaml` asks for the `pro` type; change `plan:` there if the dashboard shows a different size or price you prefer.
* To keep the plan small, render elsewhere: connect a computer ([`AGENT.md`](AGENT.md)) and set `RENDER_MODE=agent` (the server never renders), or add `RENDI_API_KEY` for the cloud FFmpeg step ([`RENDI.md`](RENDI.md)).

## Things to know

* **A service with a disk runs one instance and redeploys with a short pause** (no zero-downtime deploys). Helpers reconnect on their own.
* **The free instance type cannot be used**: it has no disk (every deploy erases your work), too little memory, and it sleeps when idle.
* **Large uploads and long requests through Render's proxy are untested here.** For big source videos use **Import from URL** until you have tried your size.
* **Backups:** a disk is not a backup. Download finished videos, and use Render's disk snapshots.
* **The disk only grows** (the Studio never deletes your templates, assets or videos on its own); resize it in the dashboard if it fills up.
* Lockout, session and logout behave as on Railway ([RAILWAY.md](RAILWAY.md), "Things to know").

## Troubleshooting

* `SINGLE_ORIGIN=1 needs PUBLIC_URL`: Render did not provide `RENDER_EXTERNAL_URL`; set `PUBLIC_URL` to the service's `https://...onrender.com` address.
* *Forbidden host:* `PUBLIC_URL` must be exactly the address you type in the browser.
* *Deploy times out waiting for the port:* check `PORT=3000` is set; the log shows `Could not start: ...` with the exact setting the app refuses.
* *Data disappears after a deploy:* the disk is not mounted at `/data`.
* *Build fails:* the Dockerfile uses Playwright's `v1.65.1-noble` image (it must match the Playwright version in `package.json`); read the build log.
