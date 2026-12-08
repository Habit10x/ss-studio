# SpeakSharp template engine contract

Give this file, the sample template in `seed/templates/T01/` (or `T03/` for freeze / rewind) and the library list from the Shared Library to the AI that writes your templates. Ask for **four complete files**, never patches:

`template.html` · `template.css` · `template.js` · `config.json`

Paste them into a new draft in Template Studio, preview with the same source clip, check the sample edge cases, render a short preview, and publish only after approving the frames.

## 1. What the engine does for you

The engine mounts `#stage` at **1080×1920** (position relative, overflow hidden), puts your HTML inside it, loads your CSS, imports `template.js` as an ES module, and renders every output frame itself at 30 fps. It owns the source video frames, the original audio and the encoding. **Your code only describes what the picture looks like at time `t`.**

## 2. Files

| File | Rules |
|---|---|
| `template.html` | A fragment (no `<html>`, `<body>`, `<script>`, `<link>`, `<iframe>`, inline `on…=` handlers or external URLs). The video goes in a container you create; attach `ctx.frame` to it in `setup`. An element with `data-source-frame` or `id="source-frame"` is replaced by the frame element automatically. |
| `template.css` | Scoped canvas styles for `#stage` and its children. No `@import`, no external `url()`. Fonts must be imported into the Shared Library first (the engine registers them as local `@font-face`). Use `object-fit: cover` for the video, never `fill` (it stretches). Every parameter is available as a CSS variable `--p-<key>` on `#stage`, e.g. `var(--p-highlightColor, #ffda45)`. |
| `template.js` | ES module. May `import` from `'animejs'` only. Exports below. |
| `config.json` | Metadata, defaults and the controls the Video Studio form generates. |

## 3. `template.js` exports

```js
export function setup(ctx)            // called ONCE per job: attach ctx.frame, set text, create PAUSED animations
export function renderAt(t, ctx)      // t in seconds; must set the COMPLETE visual state for time t
export function getDuration(ctx)      // total seconds, normally ctx.source.duration + ctaDuration
export function getAudioEvents(ctx)   // [{ assetId, start, offset, duration, volume, loop, fadeIn, fadeOut }]

// optional
export function getSourceSegments(ctx)  // freeze / slow / rewind the original clip (see section 6)
export function getCheckpoints(ctx)     // [{ name, t }] moments the engine samples for layout checks
```

`ctx` = `{ stage, frame, inputs: {number, hookHtml, challengeHtml}, params, source: {duration, width, height, hasAudio, fps, frameCount}, assets, assetUrl(id), setRichText(el, html), motion(id), animate(el, id, { duration?, easing? }) }`

* `renderAt` must be a **pure function of `t` and `ctx`**: it must give the same picture whatever order frames are requested in (scrubbing 5.3 → 0 → 5.3 gives identical pixels).
* Create animations **paused, once, in `setup`**, and seek them in `renderAt`: Web Animations `anim.currentTime = ms`, or an Anime.js timeline created with `autoplay: false` and seeked with `tl.seek(ms)`. **Anime.js seeks in milliseconds, `t` is in seconds.**
* Do **not** use: `Date`, `performance.now`, `Math.random`, timers, `requestAnimationFrame`, `fetch` / XHR / WebSocket, dynamic `import()`, `eval`, cookies / storage, `.play()` or `autoplay: true`. The publish check rejects them.
* Use `t = Math.min(t, ctx.source.duration)` for anything tied to the clip; the CTA starts after `ctx.source.duration` (compare with half a frame of tolerance: `t >= ctx.source.duration - 0.5 / ctx.source.fps`).
* Do not reset or seek the video at the reveal: the engine decides which source frame is shown.
* Text goes in with `textContent`. Hook / challenge HTML goes in only through `ctx.setRichText(el, html)`, which keeps `span b strong em br` and safe colour / font styles and removes everything else.
* Images and icons: `ctx.assetUrl('asset-id')`, and list the id in `config.requiredAssets` (render is blocked if it is missing) or `optionalAssets`.
* Preset animations from the library (kind `motion`, for example the Animate.css pack): `const anim = ctx.animate(el, ctx.params.hookMotion)` in `setup` returns a **paused** Web Animation at time 0; in `renderAt` move it with `anim.currentTime = Math.max(0, (t - startAt) * 1000)`. `duration` (ms) and `easing` can be overridden. `ctx.motion(id)` returns the raw `{ keyframes, options, transformOrigin? }`. The id must come from an asset parameter (`assetKind: "motion"`) or `config.requiredAssets`; an unknown id throws.
* Fonts: use the family name in CSS (`font-family: 'Anton', sans-serif`) or take it from a `font` parameter: `font-family: var(--p-headlineFont), sans-serif`. Only the families a template actually uses are loaded and sent to a helper (a whole word match in the HTML, CSS, JS, `config.fonts`, or a parameter value).
* Missing optional audio assets mean silence; missing required ones block the render.

## 4. `config.json`

```json
{
  "id": "T01", "name": "Curiosity first", "schemaVersion": 1,
  "defaults": { "revealTime": 5, "transitionDuration": 0.6, "shrinkPercent": 20, "ctaDuration": 3,
                "originalVolume": 1, "musicVolume": 0.15, "musicId": null, "sfxId": null },
  "editableParameters": [
    { "key": "shrinkPercent", "label": "Video shrink", "type": "number", "default": 20, "min": 0, "max": 45, "step": 1, "unit": "%" },
    { "key": "hookPosition", "label": "Hook position", "type": "select", "default": "top", "options": ["top", "center", "bottom"] },
    { "key": "highlightColor", "label": "Highlight colour", "type": "color", "default": "#ffda45" }
  ],
  "requiredAssets": [], "optionalAssets": [], "fonts": ["Inter"],
  "layoutChecks": [{ "a": "#challenge", "b": "#video", "at": "settled", "label": "Challenge text runs into the video" }]
}
```

* Types: `number`, `range`, `select`, `checkbox`, `text`, `color` (hex), `asset` (nullable asset id; `assetKind` is `music`, `sfx`, `image`, `font` or `motion`), `font` (a family from the shared library; the render is refused if it has not been imported). A template may add any typed parameter its code consumes.
* Keys must be unique identifiers; defaults must be valid for their type; `defaults` may only hold numbers, strings, booleans, `null`.
* Only keys in `editableParameters` can be changed per video (UI, `params.<key>` columns, `overrides_json`). `musicId`, `sfxId`, `originalVolume`, `musicVolume` are reserved engine parameters and always overridable.
* Common defaults: `revealTime 5`, `transitionDuration .6`, `shrinkPercent 20`, `videoY 140`, `challengeTop 120`, `cornerRadius 40`, `hookPosition top`, `ctaDuration 3`, `originalVolume 1`, `musicVolume .15`.
* `revealTime` is clamped to `max(0, sourceDuration - transitionDuration)` for short clips and the change is reported before rendering.

## 5. Audio events

```js
{ assetId: 'music-id', start: 0, offset: 0, duration: getDuration(ctx), volume: 0.15, loop: true, fadeIn: 0, fadeOut: 0.5 }
```

Times are seconds, `offset` skips into the file, events are clipped to the video length, volume 0 events are dropped. Do not return the original audio: the engine mixes it.

## 6. Freezing, slowing or rewinding the original clip (optional)

By default output frame *i* shows source frame *i*. Export `getSourceSegments(ctx)` to change that. Picture **and** original audio follow the same list:

```js
export function getSourceSegments(ctx) {
  return [
    { outStart: 0, outEnd: 2, srcStart: 0, srcEnd: 2, audio: 'play' },   // normal playback
    { outStart: 2, outEnd: 4, srcStart: 2, srcEnd: 2, audio: 'mute' },   // freeze (src start == src end)
    { outStart: 4, outEnd: 5, srcStart: 2, srcEnd: 1, audio: 'mute' },   // rewind (src start > src end)
    { outStart: 5, outEnd: 5 + (D - 1), srcStart: 1, srcEnd: D, audio: 'play' },
  ];
}
```

Segments must be ordered, non-overlapping and inside the source. Original audio only plays in normal-speed forward segments; anything else is muted. `getDuration` must include the extra time. See `seed/templates/T03`.

## 7. Before you submit

1. Four complete files, no placeholders.
2. Runs with the sample clip and with hook blank, a long challenge (three lines) and a short clip.
3. Scrubbing back and forth gives identical frames (no state kept between calls).
4. No banned APIs, no external URLs, fonts and assets referenced by id.
5. Parameters in `config.json` match every `ctx.params.*` the code reads.

## 7b. Make it fast to render

The engine renders a template one of two ways, and picks by itself (the publish check tells you which one a draft gets):

* **Fast renderer (about 4x quicker).** Most frames are not drawn by the browser at all. For every stretch of frames whose look does not change it takes the browser's picture of what is *behind* the video, what is *in front* of it and the shape of the video window **once**, and lets FFmpeg play the footage between them. A stretch where the picture and the look both hold still (a freeze, a pause, the call-to-action) is drawn once and repeated. Only the frames that animate (a transition, a fade) are drawn by the browser, exactly as in the normal renderer. The result is checked against the browser's own render of sample frames and thrown away if it differs.
* **Normal renderer.** The browser draws and captures every frame. Always correct, about 4x slower. Used when the fast renderer cannot reproduce the template (the reason is shown at publish and in the job log), and as the safety net.

The fast renderer decides **per frame**, so a template does not have to be perfect: a frame it cannot build (a blur on the video, a rewind) is just drawn by the browser, and the rest still goes fast. At least 40 % of the frames must be buildable. To make a template qualify:

1. **One video window.** Put the source frame in a single container that only moves, scales and rounds its corners (`transform: translate / scale`, `border-radius`, `overflow: hidden`), with `object-fit: cover` or `fill`, centred. Nothing else inside it.
2. **No effect on the video while it plays:** no `filter`, `backdrop-filter`, `mix-blend-mode`, `clip-path`, `mask`, `box-shadow`, border or background on the video or its window, no rotation or skew, no partial opacity. To dim the footage, put a semi-transparent element *in front of* it; to blur it, blur it only while the picture is frozen (a frozen stretch is drawn once by the browser, so any effect is fine there). An identity filter such as `blur(0px) brightness(1)` counts as no filter.
3. **Graphics are separate elements** painted behind or in front of the window. Avoid `canvas`, `svg`, `video`, `iframe` and `embed` in the stage (an SVG icon can be an `<img>` or a CSS mask).
4. **Keep animations short.** Every frame that moves costs about 0.1 s in the browser; a 2 s transition is 60 frames, an effect that never stops (a pulse, a ticker) makes every frame a browser frame. After an animation ends, let the style settle to fixed values.
5. **Change the source picture's order or speed only through `getSourceSegments`** (freeze, rewind, replay). A freeze with a settled look is drawn once; forward replays at normal speed are built by FFmpeg; the rewind itself is drawn by the browser.
6. **Whole pixels.** At rest, the video window should sit on whole pixels (a 20 % shrink of 1080 x 1920 does).

## 8. Prompt template for the AI

> Write a SpeakSharp template as four complete files following ENGINE_CONTRACT.md exactly.
> **Look:** (describe, attach reference images at 0 s, the settled state after the reveal, and the CTA).
> **Timing:** (explicit timestamps, e.g. hook until 5 s, 0.6 s transition at reveal).
> **Motion:** (describe, or link an Anime.js example). **Sound:** (approved asset ids).
> **Parameters the operator should be able to change per video:** (list with ranges).
> Sample footage: (describe). Do not add libraries, network access, timers or random values.
