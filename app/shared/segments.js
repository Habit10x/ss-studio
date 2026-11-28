// Source-time segments: the mapping from output time to source (original clip) time.
//
// Default (no template export) is the identity: output frame i shows source frame i, which is exactly
// the PRD behaviour. A template may export getSourceSegments(ctx) to freeze, slow down or rewind the
// original clip (reference creative "Freeze & Rewind"). The same list drives the picture AND the
// original-audio track, so sound and picture cannot drift apart.
//
// segment = { outStart, outEnd, srcStart, srcEnd, audio: 'play' | 'mute' }  (all seconds)
//   srcStart <  srcEnd -> forward     srcStart > srcEnd -> rewind     srcStart == srcEnd -> freeze

export const FPS = 30;
const EPS = 1e-6;

export function identitySegments(duration) {
  return [{ outStart: 0, outEnd: duration, srcStart: 0, srcEnd: duration, audio: 'play' }];
}

/** Validates a template supplied list. Returns { segments, errors, warnings }. */
export function normalizeSegments(list, { sourceDuration, fps = FPS } = {}) {
  const errors = [];
  const warnings = [];
  if (!Array.isArray(list) || list.length === 0) {
    return { segments: identitySegments(sourceDuration), errors: list == null ? [] : ['getSourceSegments must return a non-empty array'], warnings };
  }
  const out = [];
  let prevEnd = 0;
  list.forEach((s, n) => {
    const where = `segment ${n}`;
    const nums = ['outStart', 'outEnd', 'srcStart', 'srcEnd'];
    if (!s || typeof s !== 'object') return errors.push(`${where} is not an object`);
    for (const k of nums) if (!Number.isFinite(s[k])) return errors.push(`${where}.${k} must be a finite number`);
    if (s.outEnd <= s.outStart + EPS) return errors.push(`${where} must have outEnd > outStart`);
    if (s.outStart < -EPS) return errors.push(`${where}.outStart is negative`);
    if (s.outStart < prevEnd - EPS) return errors.push(`${where} overlaps the previous segment or is out of order`);
    for (const k of ['srcStart', 'srcEnd']) {
      if (s[k] < -EPS || s[k] > sourceDuration + 1 / fps + EPS) return errors.push(`${where}.${k}=${s[k]} is outside the source (0..${sourceDuration.toFixed(3)})`);
    }
    let audio = s.audio === 'mute' ? 'mute' : 'play';
    if (s.audio != null && s.audio !== 'play' && s.audio !== 'mute') warnings.push(`${where}.audio "${s.audio}" is not play|mute, using play`);
    const rate = (s.srcEnd - s.srcStart) / (s.outEnd - s.outStart);
    if (audio === 'play' && Math.abs(rate - 1) > 0.01) {
      audio = 'mute';
      warnings.push(`${where} changes speed (x${rate.toFixed(2)}); original audio is muted for it`);
    }
    out.push({ outStart: s.outStart, outEnd: s.outEnd, srcStart: Math.max(0, s.srcStart), srcEnd: Math.max(0, s.srcEnd), audio });
    prevEnd = s.outEnd;
  });
  if (errors.length) return { segments: identitySegments(sourceDuration), errors, warnings };
  return { segments: out, errors, warnings };
}

/** Source time (seconds) shown at output time t. Holds the first/last/previous frame outside segments. */
export function sourceTimeAt(segments, t) {
  if (!segments.length) return 0;
  const first = segments[0];
  if (t < first.outStart) return first.srcStart;
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (t >= s.outStart - EPS && t < s.outEnd - EPS) {
      const k = (t - s.outStart) / (s.outEnd - s.outStart);
      return s.srcStart + (s.srcEnd - s.srcStart) * k;
    }
    const next = segments[i + 1];
    if (t >= s.outEnd - EPS && (!next || t < next.outStart - EPS)) return s.srcEnd; // hold across a gap or after the end
  }
  return segments[segments.length - 1].srcEnd;
}

export function sourceFrameIndex(segments, t, frameCount, fps = FPS) {
  const idx = Math.floor(sourceTimeAt(segments, t) * fps + 1e-6);
  return Math.max(0, Math.min(frameCount - 1, idx));
}

/** Segments that carry original audio (forward, normal speed, audio=play), for the FFmpeg audio graph. */
export function audioSegments(segments) {
  return segments.filter((s) => s.audio === 'play' && s.srcEnd > s.srcStart + EPS);
}

/** True when the segment at output time t plays the source forward at normal speed (preview can just play()). */
export function isRealtimeAt(segments, t) {
  const s = segments.find((x) => t >= x.outStart - EPS && t < x.outEnd - EPS);
  return !!s && Math.abs((s.srcEnd - s.srcStart) / (s.outEnd - s.outStart) - 1) < 0.01;
}
