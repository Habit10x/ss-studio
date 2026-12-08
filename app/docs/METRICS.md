# Render metrics: what every video records

Every video that finishes (or fails, or is cancelled) writes one **render report**. It is saved with the job (`job.output.report`), appended to `metrics/renders.jsonl` on the data volume (rotates to `renders.1.jsonl` past 5 MB, about 5000 reports) and summarised in the job log:

```
Report: 390 frames in 33s = 11.82 frames/s (0.39x real time); fast renderer, 1 worker page(s), CPU (x264); machine 4 thread(s), 7.8 GB; CPU avg 99.5% (peak 100%), machine memory peak 7.4 GB
```

## Reading it

| What | How |
|---|---|
| One video | the last lines of its job log, or `job.output.report` in `GET /api/jobs/<id>` |
| All videos | `GET /api/metrics?limit=200` (JSON, newest first, only your own jobs) |
| Spreadsheet | `GET /api/metrics?format=csv` (log in first; open the address in the browser tab where you are signed in) |
| Raw file | `metrics/renders.jsonl` inside the data folder (`/data/data/metrics/` on Railway) |

## Fields

| Group | Fields |
|---|---|
| Job | `jobId`, `owner`, `status` (completed / failed / cancelled), `template`, `templateVersion`, `quality`, `where` (`server` or `helper: <name>`) |
| Machine | `host`, `os`, `cpuModel`, `cpuMhz` (as the OS reports it), `hostThreads` and `threads` (the usable share: smaller in a container), `ramMb`, `container`, `speedScore` |
| Source | seconds, width × height, fps, codec, size |
| Settings | `engine` (`hybrid` = fast renderer, `universal` = normal), `workers` (browser pages drawing this video), `encoder`, `encoderThreads`, `x264Preset`, `videosAtOnce`, `runningAtStart`, `backlogAtStart`, `ffmpegBackend`, `hybridCoveragePct`, `hybridVerifyWorst` |
| Seconds | `queued` (waiting for a free slot), `total`, `decode`, `browserAndAssets`, `draw`, `encodeFinish`, `verify`, `rendiRun`, `rendiUpload`, `rendiDownload` |
| Rate | `framesPerSecond`, `realtimeFactor` (video length ÷ render time), `msPerFrame` (template, paint wait, screenshot, feeding the encoder), `screenshotKbPerFrame`, `spoolMb` |
| Resources | `cpuAvgPct`, `cpuPeakPct`, `memPeakMb`, `timeline` (about 60 points: seconds, frame, phase, CPU %) |
| Result | `outputMb`, `warnings`, `fallbacks` (why the fast renderer was not used, Rendi fell back to the server) |
| Error | `code` and `message` when the video failed |

## What the numbers mean (and do not)

* **CPU % and memory** are for the whole machine (or the whole container on Linux), not only the render: close other programs when you compare. CPU is a percentage of the *usable* threads.
* **`speedScore`** is a yardstick that is the same on every machine: how many frames per second FFmpeg encodes a fixed 1280×720 test clip with all threads and with one. It is measured once, about 15 seconds after the server starts and only while nothing is rendering, and kept in `metrics/machine.json`. It is empty until then.
* **`cpuMhz`** is what the operating system reports (the base speed on most laptops, the host's value inside a container). Use `speedScore` to compare machines.
* **Helpers**: a helper sends its own timings, workers and encoder together with the finished video, and the server adds what the helper last reported about its computer (threads, memory, GPU). A helper installed before this feature still gets a report, but without the stage times, CPU and memory (those need a helper built after this feature: rebuild the installer and reinstall to update).
* The timeline shows stalls: frames that stop increasing while `phase` stays the same.
* `fallbacks` and `hybridReason` are read from the renderer's own log lines.
