// T02 "Challenge first": the same engine contract and code as T01, run with direct=true. The challenge is
// visible from the first frame and the video is already shrunk into its frame; there is no hook and no
// reveal. After the clip a CTA card shows for ctaDuration seconds.
// Deterministic by construction: Web Animations are created paused ONCE in setup and seeked explicitly in
// renderAt (no timers, no requestAnimationFrame, no wall clock, no random values). The engine owns the
// source frame, the original audio and encoding. Anime.js recipes may replace these animations: always
// create the timeline paused and seek it in milliseconds.
const EASE = {
  smooth: 'cubic-bezier(.22,1,.36,1)',
  spring: 'linear(0, 0.009, 0.035 2.1%, 0.141 4.4%, 0.723 12.9%, 0.938 16.7%, 1.017 20.8%, 1.07 25.6%, 1.026 31.7%, 0.992 37.5%, 0.987 44%, 1)',
};
let motion;
let hookMotion;
let textMotion;

// The reveal never starts later than the point where the transition would still finish inside the clip.
const revealAt = (ctx) => Math.min(ctx.params.revealTime, Math.max(0, ctx.source.duration - ctx.params.transitionDuration));

export function setup(ctx) {
  const q = (id) => ctx.stage.querySelector('#' + id);
  const p = ctx.params;
  q('video').append(ctx.frame);
  ctx.setRichText(q('hook'), ctx.inputs.hookHtml);
  ctx.setRichText(q('task'), ctx.inputs.challengeHtml);
  q('number').textContent = q('ctaNumber').textContent = 'CHALLENGE #' + ctx.inputs.number;
  q('challenge').style.top = p.challengeTop + 'px';
  q('hook').style.top = ({ top: 180, center: 780, bottom: 1420 })[p.hookPosition] + 'px';
  const duration = Math.max(1, p.transitionDuration * 1000);
  const endScale = 1 - p.shrinkPercent / 100;
  const easing = EASE[p.transitionStyle] || EASE.smooth;
  motion = q('video').animate(
    [{ transform: 'translateY(0px) scale(1)', borderRadius: '0px' }, { transform: `translateY(${p.videoY}px) scale(${endScale})`, borderRadius: p.cornerRadius + 'px' }],
    { duration, fill: 'both', easing });
  motion.pause();
  hookMotion = q('hook').animate([{ opacity: 1 }, { opacity: 0 }], { duration: 150, fill: 'both' });
  hookMotion.pause();
  textMotion = q('challenge').animate(
    [{ opacity: 0, transform: 'translateY(-30px)' }, { opacity: 1, transform: 'translateY(0px)' }],
    { duration: Math.max(1, duration - 150), fill: 'both', easing: 'ease-out' });
  textMotion.pause();
}

export function renderAt(t, ctx) {
  const p = ctx.params;
  const q = (id) => ctx.stage.querySelector('#' + id);
  const elapsed = (t - revealAt(ctx)) * 1000; // ms since the reveal started
  const direct = p.direct === true;
  motion.currentTime = direct ? motion.effect.getTiming().duration : Math.max(0, elapsed);
  hookMotion.currentTime = Math.max(0, elapsed);
  textMotion.currentTime = direct ? textMotion.effect.getTiming().duration : Math.max(0, elapsed - 150);
  q('hook').style.display = direct || !ctx.inputs.hookHtml ? 'none' : 'block';
  // CTA starts when the clip ends. Half a frame of tolerance keeps this exact despite floating point.
  q('cta').style.display = t >= ctx.source.duration - 0.5 / ctx.source.fps ? 'flex' : 'none';
}

export function getDuration(ctx) {
  return ctx.source.duration + ctx.params.ctaDuration;
}

export function getAudioEvents(ctx) {
  const p = ctx.params;
  return [
    p.musicId && { assetId: p.musicId, start: 0, offset: 0, duration: getDuration(ctx), volume: p.musicVolume, loop: true, fadeOut: 0.5 },
    !p.direct && p.sfxId && { assetId: p.sfxId, start: revealAt(ctx), offset: 0, duration: 0.6, volume: 0.25, loop: false },
  ].filter(Boolean);
}

// Times the engine samples for layout checks (text overflow, overlap pairs declared in config.layoutChecks).
export function getCheckpoints(ctx) {
  return [
    { name: 'opening', t: 0 },
    { name: 'settled', t: revealAt(ctx) + ctx.params.transitionDuration + 0.1 },
    { name: 'cta', t: ctx.source.duration + 0.1 },
  ];
}
