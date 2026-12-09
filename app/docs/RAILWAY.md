# Deploying SpeakSharp Studio on Railway

Railway builds the repo's `app/Dockerfile`, runs it as one service with a persistent volume, and puts HTTPS in front of it.

> **Status:** the app side of both setups below (login, health probes, preview sandbox, headless render) is covered by the automated `auth` suite. The Docker image and Railway's build were first exercised by your own deploy; tell me what the build logs say if anything fails.

Template JavaScript must not be able to act as you in the Studio. There are two ways to arrange that, depending on whether you own a domain:

| | **A. No domain** (Railway's own address) | **B. Your own domain** |
|---|---|---|
| Variable | `SINGLE_ORIGIN=1` | `SINGLE_PORT=1` |
| Addresses | one: `https://<service>.up.railway.app` | two: `studio.yourdomain.com` + `render.yourdomain.com` |
| How template code is isolated | the preview runs in a **sandboxed iframe** (`sandbox="allow-scripts"`, no same-origin access) | the preview runs on a **separate origin** as well as in the sandboxed iframe |
| Strength | good, tested (below), but one layer | stronger: two layers |

Both need a persistent volume and a password. Start with **A**; move to **B** later if you get a domain.

---

## A. No domain (start here)

1. In Railway: **New Project → Deploy from GitHub repo → `ss-studio`**.
2. Service **Settings → Root Directory:** `app`. (The build settings come from `app/railway.json`: Dockerfile, health check `/healthz`.)
3. **Volume:** add a volume mounted at **`/data`**. Everything persistent lives there. Without it, every redeploy erases your work.
4. **Networking → Generate Domain.** Railway gives you `https://<something>.up.railway.app`. (If it asks for a port, use the one Railway detects from `PORT`.)
5. **Variables:**

   | Variable | Value |
   |---|---|
   | `SINGLE_ORIGIN` | `1` |
   | `STUDIO_ADMIN_USER` and `STUDIO_ADMIN_PASSWORD` | the first administrator; employees get their own username and password from the Team screen. Use a long password and change it after the first login (name button, Change your password). (The older single `STUDIO_PASSWORD` still works instead.) |
   | `TRUST_PROXY` | `1` |
   | `COOKIE_SECURE` | `1` |
   | `RENDER_CONCURRENCY` | `auto` |
   | `RENDER_MODE` | `auto` (optional: render on your own computer, see [`AGENT.md`](AGENT.md)) |

   Do **not** set `PORT`. You do **not** need `PUBLIC_URL`: the app reads Railway's `RAILWAY_PUBLIC_DOMAIN` automatically. (If you ever use a custom address, set `PUBLIC_URL=https://that-address` yourself.)
6. **Deploy.** The first start publishes the starter templates (about 20–60 seconds; `/healthz` answers at once, `/readyz` when ready, and the API says "starting up" until then).
7. Open your Railway address and log in.

**What the tests show about this mode** (suite `auth`, "single-origin"): from inside the sandboxed preview, template code gets `SecurityError` for `document.cookie`, `localStorage`, `window.parent` and `window.top`, and its calls to the Studio's API and to logout are blocked by the browser (CORS, because the sandbox has no origin). It also cannot navigate the page away. **What it does not give you:** a second origin. Isolation rests on the iframe's `sandbox` attribute alone, and the sandbox page's URL carries an unguessable per-session token. Only share the password with people you trust to publish templates.

---

## B. With your own domain (stronger)

Both hostnames point at the **same** Railway service; the app tells them apart by hostname.

1. Steps 1–3 as above.
2. **Networking → Custom domains:** add `studio.yourdomain.com` and `render.yourdomain.com` to the service and create the DNS records Railway shows (a domain costs about $10/year).
3. **Variables:**

   | Variable | Value |
   |---|---|
   | `SINGLE_PORT` | `1` |
   | `STUDIO_PASSWORD` | a long passphrase |
   | `PUBLIC_URL` | `https://studio.yourdomain.com` |
   | `COMPOSITION_PUBLIC_URL` | `https://render.yourdomain.com` |
   | `TRUST_PROXY` | `1` |
   | `COOKIE_SECURE` | `1` |

   Do **not** set `SINGLE_ORIGIN` as well; the app refuses to start with both.

---

## C. An account that is not connected to GitHub (Railway CLI)

The CLI uploads your local `app` folder and Railway builds its Dockerfile; no GitHub link is needed. Use the same variables as option A.

1. Install the CLI (`npm i -g @railway/cli`, or see Railway's docs) and run `railway login`; sign in as the **other** account (a browser opens). `railway whoami` shows who you are.
2. From the `app` folder: `railway init` (create a new project), then `railway add --service speaksharp-studio` (an empty service).
3. In the Railway dashboard, open the service: **Settings → Volumes → add a volume at `/data`**, and **Networking → Generate Domain**. (The CLI can do this too: `railway volume add --mount-path /data` and `railway domain`; check `railway --help` for your CLI version.)
4. Set the variables from option A, for example:
   `railway variables --set SINGLE_ORIGIN=1 --set TRUST_PROXY=1 --set COOKIE_SECURE=1 --set RENDER_CONCURRENCY=auto --set RENDER_MODE=auto --set STUDIO_ADMIN_USER=admin --set STUDIO_ADMIN_PASSWORD=<long password>`
5. `railway up` uploads the folder and deploys it. Run it again after each change; `railway logs` shows the build and the app.

Run every command inside `app`, not the repo root, so `railway.json` and the Dockerfile are found. Other ways without a GitHub link: build the image yourself, push it to Docker Hub or GitHub Container Registry, and choose **New → Docker Image** in Railway (add the volume and variables the same way); or push the repo to a GitHub account the other Railway account *can* log in with.

---

## Sizing and cost

* Each concurrent render needs about 1 CPU core and roughly 1–2 GB of memory (Chromium + FFmpeg). A 15-second video takes about a minute on a desktop CPU; a small cloud plan with 1 to 2 shared vCPUs takes several times longer (5 to 10 minutes was reported). Railway bills for resources used; check your plan's limits and current prices.
* **Faster: render on your own computer.** Set `RENDER_MODE=auto`, connect a computer as described in [`AGENT.md`](AGENT.md), and it renders the queue with its own CPU while the website stays on Railway. With `RENDER_MODE=agent` the server never renders, so the smallest plan is enough.
* **Large uploads:** Railway's proxy has its own request limits and I have not tested a multi-GB upload through it. For big source videos use **Import from URL** until you have tried your size.
* Source clips are capped at 180 s and output at 240 s by default (`MAX_SOURCE_SECONDS`, `MAX_TOTAL_SECONDS`).

## Things to know

* **One shared password**, no accounts. Anyone with it can run template JavaScript. Share it only with people you trust.
* **Chromium runs with `--no-sandbox`** in the container; the container is the boundary.
* **Logout only clears the cookie.** A stolen session cookie works until it expires (12 h) unless you change `STUDIO_PASSWORD` (which signs everyone out).
* **Lockout uses the client address Railway forwards.** If several proxies sit in front, all users can look like one address and are locked out together after 6 failed attempts for 10 minutes. Not a security problem, but worth knowing.
* **Backups:** a volume is not a backup. Download finished videos, and use Railway's volume backups if your plan has them.
* **The volume only grows.** The Studio never deletes published templates, assets or finished videos on its own.

## Troubleshooting

* `Refusing to listen on 0.0.0.0 without a login`: set `STUDIO_PASSWORD`.
* `SINGLE_ORIGIN=1 needs PUBLIC_URL`: generate a domain for the service (Networking), or set `PUBLIC_URL` yourself.
* `Choose one: SINGLE_ORIGIN=1 ... or SINGLE_PORT=1`: you set both; keep one.
* *Forbidden host:* `PUBLIC_URL` (or the generated domain) must be exactly the address you type in the browser.
* *Build fails:* the Dockerfile uses Playwright's `v1.65.1-noble` image (it must match the Playwright version in `package.json`); read the build log.
* *Health check fails:* the deploy log shows `Could not start: ...` with the exact setting the app refuses.
* *Data disappears after a redeploy:* the volume is not mounted at `/data`.
