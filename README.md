# ss-studio

SpeakSharp Studio: a local-first creative compiler that renders HTML/CSS/JS templates into 1080x1920 MP4s (Playwright + FFmpeg).

* The application is in [`app/`](app/README.md) (start there: install, run, usage, limitations).
* [`app/docs/RAILWAY.md`](app/docs/RAILWAY.md): deploying on Railway. [`app/docs/RENDER.md`](app/docs/RENDER.md): deploying on Render. [`app/docs/DEPLOY.md`](app/docs/DEPLOY.md): any server with Docker, HTTPS and a login.
* [`app/TEST_REPORT.md`](app/TEST_REPORT.md) lists what was tested and what was not.
* [`IMPLEMENTATION_PLAN.md`](IMPLEMENTATION_PLAN.md) is the plan the build followed, with a status section at the top.
* [`res/`](res/) holds the original spec (PRD, agent instructions, UI prototype, starter templates, reference images).

It needs FFmpeg, Chromium and a persistent disk, so it is not deployable to serverless platforms such as Vercel.
