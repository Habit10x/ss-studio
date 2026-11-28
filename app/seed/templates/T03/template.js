// T03 "Freeze & rewind" (reference creative):
//   0 -> freezeAt     the clip plays full screen with the original hook text
//   freeze            the picture holds (original audio muted) with a "Freeze for a moment..." label
//   challenge intro   the frozen frame blurs and the challenge badge + question appear from the centre
//   rewind            the clip rewinds rewindSeconds, the video shrinks into its frame, the challenge moves to the top
//   replay            playback resumes from the rewound point until the clip ends, challenge pinned at the top
//   CTA               the last frame returns full screen with a "YOUR TURN!" card for ctaDuration seconds
//
// This template uses the engine's optional getSourceSegments() hook, so the picture AND the original audio
// follow the same freeze / rewind / replay map. Everything else is deterministic by construction: Web
// Animations are created paused ONCE in setup() as one master timeline per element, and the Anime.js
// timeline is created with autoplay false and seeked in milliseconds from renderAt().
import { createTimeline, stagger, engine } from 'animejs';

engine.useDefaultMainLoop = false; // time is driven only by explicit seeks
engine.pause();

const EASE = { smooth: 'cubic-bezier(.22,1,.36,1)', out: 'ease-out', io: 'ease-in-out' };
let tracks = [];
let words;
let timeline;

// All times are quantised to whole frames so segment boundaries land exactly on frames.
function plan(ctx) {
  const p = ctx.params;
  const fps = ctx.source.fps;
  const q = (x) => Math.round(x * fps) / fps;
  const D = ctx.source.duration;
  const F = q(Math.min(p.freezeAt, Math.max(0.1, D - 0.5)));
  const rw = q(Math.min(p.rewindSeconds, F));
  const tFreeze = F;
  const tChallenge = q(F + p.freezeDuration);
  const tRewind = q(tChallenge + p.challengeIn);
  const tReplay = q(tRewind + p.rewindDuration);
  const tEnd = tReplay + (D - (F - rw));
  return { D, F, rw, tFreeze, tChallenge, tRewind, tReplay, tEnd, total: tEnd + p.ctaDuration,
    appear: Math.min(p.challengeIn, 0.5), move: Math.min(p.rewindDuration, 0.6), blurIn: Math.min(p.challengeIn, 0.5), rewindMid: p.rewindDuration / 2 };
}

// One WAAPI animation per element spanning the whole video; stops = [{ t, css, ease }] in seconds.
function track(el, stops, total) {
  const sorted = [...stops].sort((a, b) => a.t - b.t);
  const kf = sorted.map((s) => ({ offset: Math.min(1, Math.max(0, s.t / total)), ...s.css, ...(s.ease ? { easing: s.ease } : {}) }));
  if (kf[0].offset > 0) kf.unshift({ ...kf[0], offset: 0, easing: 'linear' });
  if (kf[kf.length - 1].offset < 1) kf.push({ ...kf[kf.length - 1], offset: 1, easing: 'linear' });
  const a = el.animate(kf, { duration: total * 1000, fill: 'both', easing: 'linear' });
  a.pause();
  tracks.push(a);
}

function wrapWords(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  const out = [];
  for (const node of nodes) {
    const frag = document.createDocumentFragment();
    for (const part of node.textContent.split(/(\s+)/)) {
      if (!part) continue;
      if (/^\s+$/.test(part)) { frag.append(document.createTextNode(part)); continue; }
      const span = document.createElement('span');
      span.className = 'w';
      span.textContent = part;
      frag.append(span);
      out.push(span);
    }
    node.replaceWith(frag);
  }
  return out;
}

const mask = (el, url) => { el.style.setProperty('-webkit-mask-image', `url("${url}")`); el.style.setProperty('mask-image', `url("${url}")`); };

export function setup(ctx) {
  const q = (id) => ctx.stage.querySelector('#' + id);
  const p = ctx.params;
  const a = plan(ctx);
  tracks = [];

  q('video').append(ctx.frame);
  ctx.setRichText(q('hook'), ctx.inputs.hookHtml);
  ctx.setRichText(q('question'), ctx.inputs.challengeHtml);
  q('badge').textContent = q('ctaBadge').textContent = 'Challenge #' + ctx.inputs.number;
  q('freezeText').textContent = p.freezeLabel;
  q('replayText').textContent = p.replayLabel;
  q('ctaTitle').textContent = p.ctaTitle;
  q('linkText').textContent = q('ctaLink').textContent = p.ctaLink.replace('->', '→');
  mask(q('icPause'), ctx.assetUrl('icon-pause'));
  mask(q('icRewind'), ctx.assetUrl('icon-rewind'));
  mask(q('icLink'), ctx.assetUrl('icon-link'));
  mask(q('icLink2'), ctx.assetUrl('icon-link'));
  mask(q('icWave'), ctx.assetUrl('icon-audio-lines'));
  q('hook').style.top = ({ top: 180, center: 760, bottom: 1400 })[p.hookPosition] + 'px';
  q('challenge').style.top = p.challengeTop + 'px';
  words = wrapWords(q('question'));

  // the challenge starts in the centre of the screen and travels up to challengeTop
  const box = q('challenge').getBoundingClientRect();
  const off = Math.round(900 - (p.challengeTop + box.height / 2));
  const end = 1 - p.shrinkPercent / 100;
  const T = a.total;
  const full = 'translateY(0px) scale(1)';
  const zoomed = 'translateY(0px) scale(1.04)';
  const framed = `translateY(${p.videoY}px) scale(${end})`;
  const sharp = 'blur(0px) brightness(1)';
  const soft = `blur(${p.blurPx}px) brightness(.6)`;

  track(q('video'), [
    { t: 0, css: { transform: full, borderRadius: '0px', filter: sharp } },
    { t: a.tFreeze, css: { transform: full, borderRadius: '0px', filter: sharp }, ease: EASE.out },
    { t: a.tChallenge, css: { transform: zoomed, borderRadius: '0px', filter: sharp }, ease: EASE.out },
    { t: a.tChallenge + a.blurIn, css: { transform: zoomed, borderRadius: '0px', filter: soft } },
    { t: a.tRewind, css: { transform: zoomed, borderRadius: '0px', filter: soft }, ease: EASE.smooth },
    { t: a.tRewind + a.move, css: { transform: framed, borderRadius: p.cornerRadius + 'px', filter: sharp } },
    { t: a.tEnd, css: { transform: framed, borderRadius: p.cornerRadius + 'px', filter: sharp }, ease: EASE.smooth },
    { t: a.tEnd + 0.4, css: { transform: full, borderRadius: '0px', filter: sharp } },
  ], T);
  track(q('hook'), [
    { t: 0, css: { opacity: 1 } }, { t: a.tFreeze, css: { opacity: 1 } }, { t: a.tFreeze + 0.25, css: { opacity: 0 } }], T);
  const fade = Math.min(0.2, p.freezeDuration / 3);
  track(q('pause'), [
    { t: 0, css: { opacity: 0 } }, { t: a.tFreeze + 0.1, css: { opacity: 0 } }, { t: a.tFreeze + 0.1 + fade, css: { opacity: 1 } },
    { t: a.tChallenge - fade, css: { opacity: 1 } }, { t: a.tChallenge, css: { opacity: 0 } }], T);
  track(q('challenge'), [
    { t: 0, css: { opacity: 0, transform: `translateY(${off}px) scale(.92)` } },
    { t: a.tChallenge, css: { opacity: 0, transform: `translateY(${off}px) scale(.92)` }, ease: EASE.out },
    { t: a.tChallenge + a.appear, css: { opacity: 1, transform: `translateY(${off}px) scale(1)` } },
    { t: a.tRewind, css: { opacity: 1, transform: `translateY(${off}px) scale(1)` }, ease: EASE.smooth },
    { t: a.tRewind + a.move, css: { opacity: 1, transform: 'translateY(0px) scale(1)' } },
    { t: a.tEnd, css: { opacity: 1, transform: 'translateY(0px) scale(1)' } },
    { t: a.tEnd + 0.25, css: { opacity: 0, transform: 'translateY(0px) scale(1)' } }], T);
  track(q('linkRow'), [
    { t: 0, css: { opacity: 0 } }, { t: a.tRewind + a.move * 0.5, css: { opacity: 0 } }, { t: a.tRewind + a.move, css: { opacity: 1 } }, { t: a.tEnd, css: { opacity: 1 } }, { t: a.tEnd + 0.25, css: { opacity: 0 } }], T);
  const rf = Math.min(0.15, p.rewindDuration / 4);
  track(q('replay'), [
    { t: 0, css: { opacity: 0 } }, { t: a.tRewind, css: { opacity: 0 } }, { t: a.tRewind + rf, css: { opacity: 1 } },
    { t: a.tReplay - rf, css: { opacity: 1 } }, { t: a.tReplay, css: { opacity: 0 } }], T);
  track(q('cta'), [
    { t: 0, css: { opacity: 0 } }, { t: a.tEnd, css: { opacity: 0 }, ease: EASE.out }, { t: a.tEnd + 0.4, css: { opacity: 1 } }], T);

  // staggered words (Anime.js): created paused, seeked from renderAt in milliseconds
  timeline = createTimeline({ autoplay: false });
  timeline.add(words, { opacity: [0, 1], y: [28, 0], duration: 450, delay: stagger(70), ease: 'outExpo' }, Math.round((a.tChallenge + 0.1) * 1000));
  timeline.seek(0);
}

export function renderAt(t, ctx) {
  for (const a of tracks) a.currentTime = t * 1000;
  timeline.seek(t * 1000);
  ctx.stage.querySelector('#hook').style.display = ctx.inputs.hookHtml ? 'block' : 'none';
}

export function getDuration(ctx) {
  return plan(ctx).total;
}

// Freeze / rewind / replay map for the original clip (picture and audio).
export function getSourceSegments(ctx) {
  const a = plan(ctx);
  return [
    { outStart: 0, outEnd: a.tFreeze, srcStart: 0, srcEnd: a.F, audio: 'play' },
    { outStart: a.tFreeze, outEnd: a.tRewind, srcStart: a.F, srcEnd: a.F, audio: 'mute' },
    { outStart: a.tRewind, outEnd: a.tReplay, srcStart: a.F, srcEnd: a.F - a.rw, audio: 'mute' },
    { outStart: a.tReplay, outEnd: a.tEnd, srcStart: a.F - a.rw, srcEnd: a.D, audio: 'play' },
  ].filter((s) => s.outEnd > s.outStart + 1e-6);
}

export function getAudioEvents(ctx) {
  const p = ctx.params;
  const a = plan(ctx);
  return [
    p.musicId && { assetId: p.musicId, start: 0, offset: 0, duration: a.total, volume: p.musicVolume, loop: true, fadeOut: 0.5 },
    p.sfxId && { assetId: p.sfxId, start: a.tRewind, offset: 0, duration: Math.min(0.8, p.rewindDuration), volume: 0.3, loop: false },
  ].filter(Boolean);
}

export function getCheckpoints(ctx) {
  const a = plan(ctx);
  return [
    { name: 'opening', t: 0 },
    { name: 'freeze', t: a.tFreeze + 0.5 },
    { name: 'challenge', t: a.tChallenge + a.blurIn + 0.1 },
    { name: 'rewind', t: a.tRewind + a.rewindMid },
    { name: 'settled', t: a.tRewind + a.move + 0.1 },
    { name: 'cta', t: a.tEnd + 0.5 },
  ];
}
