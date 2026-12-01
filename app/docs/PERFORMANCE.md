# Rendering performance: what was measured, what changed, what is left

All numbers are from one computer: **Intel Core i3-1115G4 (2 cores / 4 threads), 7.8 GB RAM, Intel UHD graphics, Windows 11**, a typical small laptop. Faster machines gain more; slower ones less. Railway was **not** measured (no access from here): see "Compare Railway and your computer" below.

The standard benchmark is a **60-second creative: a 60 s, 1080 × 1920, 30 fps source with sound, template T01 plus its 3 s call-to-action = 63 s, 1890 frames**. Run it with `node scripts/bench-60s.mjs --variants cpu:1,cpu:1:hybrid`.

## 1. Where the time went (before any optimisation)

The normal renderer, 1 page, CPU encoder:

| Stage | Time | Share |
|---|---|---|
| Decode the source to frames | 19.8 s | 8 % |
| Start the browser, load fonts and assets | 0.3 s | 0.1 % |
| **Draw and capture every frame** | **220 s** | **91 %** |
| Finish the encode (audio is mixed and encoded during drawing) | 0.3 s | 0.1 % |
| Verify the MP4 | 0.2 s | 0.1 % |
| **Total** | **245 s** (0.26× real time) | |

Per frame inside "draw and capture" (the sum is the 117 ms a frame takes):

| Step | Time per frame |
|---|---|
| Browser screenshot | **61–74 ms** |
| Load the source picture into the page | 29–41 ms |
| Wait for the browser to paint (one screen refresh) | 16–23 ms |
| Run the template's JavaScript | **0.1 ms** |
| Feed the encoder | 0.4–0.8 ms |

Other measurements: CPU 63–94 % average; memory +0.6 to +1.6 GB; temporary frames on disk **577 MB** (the engine's own pre-check assumed about 5 GB and refused to start on a laptop with 4.5 GB free; this is a separate reason a 60-second video could fail on a full disk).

**FFmpeg is not the bottleneck** (encoding finished 0.3 s after the last frame). **The template JavaScript is not the bottleneck** (0.1 ms). The cost is the browser producing and handing over a full-frame screenshot for every frame.

Not separately measured here: source download and output upload (they only exist between the website and a helper, and Railway was not reachable from this PC). Both are logged by the helper, see below.

### Why a screenshot is expensive

`scripts/capture-floor.mjs` measures one screenshot of a 1080 × 1920 page:

| Page content | PNG | JPEG 95 |
|---|---|---|
| Blank white page | **35–39 ms** | 35–42 ms |
| Just the video frame | 50–68 ms | 39–55 ms |
| Video frame + text + rounded window | 47–63 ms | 41–50 ms |
| Video frame + backdrop blur | 72–101 ms | 71–92 ms |

A blank page already costs about 35 ms: that is the fixed price of a frame (the browser composes it and reads 8 MB of pixels back). No setting removes it. Letting the browser use the GPU for drawing helped by 15–30 % (about 2× with a blur) but never gets below that floor, and it makes the picture depend on the graphics driver, so it is **not** enabled.

## 2. What was tried

| Change | Measured result | Decision |
|---|---|---|
| **Several pages draw one video at once** (frames handed out in small batches, written to FFmpeg in order) | 2 pages: 11.0 → 15.3 fps on a 5 s clip, 6.6 → 8.9 fps on 63 s; **identical MP4 bytes** to 1 page; more than 2 pages gave nothing on 4 threads | Kept; the agent picks the page count from a speed test |
| **Preload the next source pictures** while the current frame is captured | 1.4 % faster, identical bytes | Kept for the normal renderer, off in the hybrid one |
| **JPEG instead of PNG for captured frames** | Quality 95: screenshot only 8 % faster and quality drops (SSIM 0.995, PSNR 43 dB); quality 100: slower | **Rejected**: not worth any quality loss |
| **GPU H.264 encode** (Intel Quick Sync here) | 63–69 fps alone vs 51 for x264, but **no gain end to end** (drawing is the limit); picture quality SSIM 0.998 | Detected automatically with a real test encode, used only where the speed test shows it is clearly faster; **not faster on this PC** |
| **Hybrid renderer** (section 3) | **245 s → 63 s on the 63 s creative (3.9×); 20 s creative 75 s → 25 s (3.0×); 0 MB of temporary frames** | Default (`RENDER_ENGINE=auto`) for templates it can reproduce |
| Inside the hybrid renderer: scale the video in YUV, not RGB | 14.3 s → 2.8 s per 600 frames for that step (5×) | Kept |
| Inside the hybrid renderer: compose in the source's own YUV | removes the RGB round trip; only used when it gives the same colours | Kept (see conditions) |
| Inside the hybrid renderer: x264 `fast` instead of `medium` | 11 % quicker; whole-video SSIM 0.99721 vs 0.99725; same file size | Kept for the hybrid renderer only |
| Verification samples 8 frames | 5 s on the 63 s creative | Kept: it is the safety net |

Removing the one-screen-refresh wait before each capture was **not** done: it exists because without it about 1 fresh render in 3 differed by a few thousand pixels (found in phase 0). The hybrid renderer avoids the wait for almost every frame instead.

## 3. The hybrid renderer

For the common creative (a video in a window plus text and graphics), 95–98 % of the frames differ only in the video picture inside a window that does not move. The hybrid renderer:

1. looks at the template **without taking screenshots** (about 1 ms a frame): when does its look change, and where is the video window;
2. finds the long **steady stretches** (at least 10 frames with an identical look);
3. captures **three pictures once per stretch**: what is behind the video, what is in front (with transparency), and the exact shape of the window (rounded corners as the browser clips them);
4. lets **one FFmpeg run** decode and scale the source, mask it and layer it between the pictures, join the brief animated frames (drawn by the browser exactly as before) and encode with the audio;
5. **checks the result**: it takes sample frames from the finished MP4 and compares them with the browser's own render of the same frames. The yardstick is what a normal render inevitably loses (the browser frame put through the same H.264 encode); if the hybrid frame is more than 0.02 SSIM below that, or below 0.90, the hybrid result is thrown away and the video is rendered the normal way.

Result on the 63 s creative:

| | Normal | Hybrid |
|---|---|---|
| Total | 245 s | **63 s** |
| Browser work | 220 s | 7.5 s |
| FFmpeg compose + encode | (inside drawing) | 46.7 s |
| Verification | 0.2 s | 5.1 s |
| Temporary frames on disk | 577 MB | **0 MB** |
| Frames drawn by the browser | 1890 | about 17 (measured 17 on the 20 s run) |

Quality, hybrid MP4 against normal MP4, frame by frame (`suite-hybrid`): **mean SSIM 0.998 over every frame, worst single frame 0.960** (a detail-heavy test pattern; the normal renderer itself scores only 0.967–0.980 against the browser's lossless frames because of H.264). Frames with only graphics (the call-to-action) are **identical** (SSIM 1.000). Frame count, duration, format and sound are identical; the sound matches the normal render sample for sample, so it is in sync. Text, typography and transitions come from the browser in both paths.

### Which templates qualify

Eligible (`RENDER_ENGINE=auto` tries it, `universal` never does):
* the source video sits in one container that only scales, moves and rounds its corners (`transform` scale/translate, `border-radius`, `overflow: hidden`), with `object-fit: cover` or `fill`, centred;
* text and graphics are separate elements painted in front of or behind that container;
* the source plays straight through (no freeze, rewind or speed change);
* at least 40 % of the frames are steady.

Not eligible (the normal renderer is used, with the reason in the job log, for example "Fast renderer not used: a filter on the video"): filters, blend modes, backdrop blur, shadows, borders or backgrounds on the video or its window; rotation or skew; a partly transparent video; canvas, SVG, video, iframe or embed elements in the stage; more than one clipping container; a video window not on whole pixels; freeze-and-rewind templates. **T03 is not eligible** (it blurs the video and rewinds). **T01 and T02 are.**

Honest limits of the check: the template's look is fingerprinted through about 80 style properties plus text and image sources. A template that changes something that fingerprint cannot see would be caught only by the sampled-frame comparison (at most 8 frames).

The quick YUV path needs a 4:2:0, BT.709-tagged, limited-range source and a window on even pixels; otherwise the same hybrid renderer uses an RGB path that converts colours exactly as the normal renderer does (measured about 1.4× slower). Many web-exported videos are untagged and take the RGB path.

## 4. What limits it now

On this laptop the hybrid run is **encode-bound**: 46.7 s of the 63 s are FFmpeg composing and x264-encoding 1890 frames (about 25 ms a frame). More CPU cores, or a GPU encoder that is genuinely faster on that machine (the speed test decides), would cut it directly. A 60-second creative on this 2-core laptop renders in about **real time (63 s)**, not yet "under 60 s".

## 5. Settings

| Setting | Meaning |
|---|---|
| `RENDER_ENGINE=auto` (default) / `universal` / `hybrid` | try the hybrid renderer (verified, with fallback) / never / same as auto |
| `RENDER_X264_PRESET` | x264 preset for both renderers (default: `medium` normal, `fast` hybrid) |
| `RENDER_PAGES`, `RENDER_BATCH_FRAMES`, `RENDER_ENCODER`, `RENDER_PREFETCH`, `RENDER_CAPTURE`, `RENDER_JPEG_QUALITY` | see the README |
| `RENDER_HYBRID_DEBUG=1` | keep the hybrid renderer's pictures and FFmpeg command for inspection |

## 6. Compare Railway and your computer

Every render writes a `Time:` line in its job log (stage seconds and per-frame milliseconds), on the server and on a helper alike. To compare: render the **same source, template and settings** once with `RENDER_MODE=server` (Railway renders) and once on a connected computer, then compare the two `Time:` lines. Helpers also log the download and upload.

To reproduce this report on any computer: `node scripts/bench-60s.mjs --variants cpu:1,cpu:1:hybrid` (and `node scripts/capture-floor.mjs`, `node scripts/opt-experiment.mjs`).

## 7. Not done, and why

* **Remotion** was not adopted: the measurements show the cost is the per-frame screenshot, which the hybrid renderer removes inside the existing template system; a migration would not.
* **Railway benchmark**: not run (no access from this PC).
* **macOS**: the engine is the same, but nothing here was run on a Mac.
* **GPU drawing**: measured, 15–30 % faster, but not enabled (driver-dependent picture).
* **Parallel stretches** (several FFmpeg compose runs at once) and hardware decoding were not tried.
