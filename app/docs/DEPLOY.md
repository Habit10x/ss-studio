# Hosting SpeakSharp Studio on a server

SpeakSharp Studio is built to run on your own machine. This guide runs it on a small Linux server (a VPS, or any host that can run Docker with a persistent disk) behind HTTPS and a password. It does **not** run on serverless platforms such as Vercel: it needs FFmpeg, Chromium, long-running renders and a disk that persists.

> **Status:** the login, hostnames, cookie and lockout behaviour are covered by automated tests (`npm run acceptance`, suite `auth`). The Docker image and the Caddy reverse proxy were written but **not built or run** by the author's tests (no Docker daemon was available), so expect to fix small things on the first build and check `docker compose logs`.

## What you need

* A Linux server with Docker and the Docker Compose plugin. Rendering uses about one CPU core per concurrent render; 2 vCPU / 4 GB RAM is a sensible start for `RENDER_CONCURRENCY=1`. A 15 s video takes roughly a minute of one core; temporary frames need about 1–2 GB of disk per render in progress.
* **Two DNS names** pointing at the server, for example `studio.example.com` (the app) and `render.example.com` (where template code runs). They must be different names: that separation is what keeps template JavaScript away from your login session.
* Ports 80 and 443 open.

## Steps

```sh
git clone https://github.com/Habit10x/ss-studio.git
cd ss-studio/app
cp .env.example .env
nano .env              # set STUDIO_DOMAIN, RENDER_DOMAIN, STUDIO_PASSWORD
docker compose up -d --build
docker compose logs -f studio     # wait for "SpeakSharp Studio is running ... (login required)"
```

Open `https://studio.example.com`, log in with `STUDIO_PASSWORD`. On first start the app publishes the starter templates T01–T03. Caddy gets the HTTPS certificates automatically.

## How it is protected

* The app **refuses to start** when it listens beyond localhost (`BIND_HOST=0.0.0.0`, as in Docker) without `STUDIO_PASSWORD`, when only one of `PUBLIC_URL` / `COMPOSITION_PUBLIC_URL` is set, or when both are the same origin.
* Everything except the login page, `/healthz` and the auth endpoints needs a session: the UI files, all `/api/...` routes, downloads and previews.
* The session is a signed cookie (`HttpOnly`, `SameSite=Strict`, `Secure` over HTTPS), valid 12 hours (`STUDIO_SESSION_HOURS`). It is signed with a random secret stored in the data volume **and** a hash of the password, so changing `STUDIO_PASSWORD` signs everyone out.
* Wrong passwords are slowed down and, after 6 failures in 10 minutes from one address, locked out (the real client address is read from the proxy when `TRUST_PROXY=1`, which compose sets).
* Template code runs on `RENDER_DOMAIN`, a different origin, with a strict content security policy. Preview URLs contain an unguessable per-session token.
* Only Caddy is published. The app's ports are visible to Caddy inside the Docker network and nowhere else.

## Things you must know

* **One shared password**, no individual accounts and no audit trail. Anyone with it can publish templates and run template JavaScript. **Template code is trusted code**: the sandbox and CSP reduce what it can do but are not a full security boundary, so share the password only with people you trust.
* **Chromium runs with `--no-sandbox` in the container** (`CHROMIUM_NO_SANDBOX=1`), because Docker's default seccomp profile blocks Chromium's own sandbox for a non-root user. The container itself is the boundary. Do not run this container with `--privileged` or mount the Docker socket.
* **Logout only clears the browser cookie.** Sessions are stateless, so a stolen cookie works until it expires (12 h) unless you change the password. If in doubt, change `STUDIO_PASSWORD` and run `docker compose up -d`.
* **Backups:** everything lives in two Docker volumes. `studio-data` holds templates, assets, jobs and finished videos; `studio-inputs` holds files for batch `inputs/` paths. Back up `studio-data` (for example `docker run --rm -v app_studio-data:/data -v "$PWD":/backup alpine tar czf /backup/studio-data.tgz /data`; the volume name is prefixed with your compose project name, see `docker volume ls`). The Studio never deletes published templates, assets or outputs on its own, so the volume only grows: watch the disk (Studio shows usage at `/api/storage`).
* **Batch `inputs/` paths:** copy files in with `docker compose cp ./clip.mp4 studio:/srv/studio/inputs/clip.mp4` (and make them readable by the app user), or use `asset:` ids and direct URLs.
* **Remote URL import** is on by default; set `REMOTE_IMPORT=off` if nobody needs it.
* **Uploads** up to `MAX_VIDEO_BYTES` (2 GB). If you put another proxy or CDN in front of Caddy, raise its body-size limit too.

## Updating

```sh
cd ss-studio && git pull
cd app && docker compose up -d --build
```

Queued and running jobs are re-queued after the restart and render again from the start; finished work is untouched.

## Without Docker

Any machine with Node 22+, FFmpeg and `npx playwright install --with-deps chromium` can run it the same way: set the same environment variables (`BIND_HOST`, `STUDIO_PASSWORD`, `PUBLIC_URL`, `COMPOSITION_PUBLIC_URL`, `TRUST_PROXY=1`, `COOKIE_SECURE=1`), keep the app's ports private and put a TLS-terminating reverse proxy (Caddy, nginx) in front of ports 3000 and 3001, one hostname each, passing the original `Host` header through.

## Environment variables added for hosting

On Railway (one public port) see [RAILWAY.md](RAILWAY.md); it uses `SINGLE_PORT=1`.

| Variable | Meaning |
|---|---|
| `STUDIO_ADMIN_USER`, `STUDIO_ADMIN_PASSWORD` | employee accounts: creates the first administrator (password min. 8 characters); the administrator adds everyone else in the page (name button, then Manage the team). Passwords are stored only as scrypt hashes in `data/users.json`. `STUDIO_ADMIN_RESET=1` re-applies the administrator password at start-up |
| `STUDIO_PASSWORD` | the older single shared password (min. 8 characters); one of the two logins is required when `BIND_HOST` is not loopback |
| `STUDIO_SESSION_HOURS` | session lifetime, default 12 |
| `BIND_HOST` | address to listen on, default `127.0.0.1` (the container sets `0.0.0.0`) |
| `PUBLIC_URL` / `COMPOSITION_PUBLIC_URL` | public https addresses of the app and of the separate render origin |
| `TRUST_PROXY` | `1` = read the client address from `X-Forwarded-For` (only behind your own proxy) |
| `COOKIE_SECURE` | `1` = always send the cookie as `Secure` (automatic when `PUBLIC_URL` is https) |
| `CHROMIUM_NO_SANDBOX` | `1` = pass `--no-sandbox` to Chromium (needed in the container) |
| `SINGLE_PORT` | `1` = serve the app and the template sandbox from one port, told apart by hostname (needs both public URLs) |
| `SINGLE_ORIGIN` | `1` = no domain of your own: one address serves both; the preview is isolated by its sandboxed iframe only (needs `PUBLIC_URL`; Railway: automatic) |
