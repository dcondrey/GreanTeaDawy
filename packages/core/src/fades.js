// Fade shapes, as in Soundtrack Pro's Fade Selector: shared by playlist clip fades (played live and rendered) and the
// wave editor's fade edits. A curve maps x, 0..1 through a fade-in, to a gain; a fade-out plays its curve backwards.

export const FADE_CURVES = {
  linear: (x) => x,
  // starts quickly, then tapers off; against a log fade-out over the same span the power stays constant
  // (√x² + √(1-x)² = 1): the equal-power "+3 dB" crossfade
  log: (x) => Math.sqrt(x),
  exp: (x) => x * x, // starts slowly, then rises quickly: a natural-sounding fade for most material
  scurve: (x) => 0.5 - 0.5 * Math.cos(Math.PI * x)
};

/** The shapes in Soundtrack Pro's order, with its names. */
export const FADE_SHAPES = ['linear', 'log', 'exp', 'scurve'];
export const FADE_SHAPE_LABELS = { linear: 'Linear', log: 'Logarithmic', exp: 'Exponential', scurve: 'S-curve' };
export const FADE_SHAPE_HINT = 'shape of a fade-in (a fade-out mirrors it): linear | log (starts fast, then tapers off; ' +
  'log against log over the same span is the equal-power "+3 dB" crossfade, right for different recordings) | ' +
  'exp (starts slowly, then rises fast) | scurve (eases in and out; like linear, right between two parts of one recording)';

/**
 * Where a curved fade is sampled, as fractions of it: closer together at both ends, where a log fade is steepest. Linear
 * ramps through them (the engine's gain automation, a drawn curve) stay within 1 % of full scale of the curve.
 */
export const FADE_FRACTIONS = Array.from({ length: 49 }, (_, k) => (1 - Math.cos((Math.PI * k) / 48)) / 2);

/** A known shape, else linear (how every fade played before shapes existed). */
export const fadeShape = (s) => (FADE_SHAPES.includes(s) ? s : 'linear');

/** Gain x (0..1) of the way through a fade-in of this shape; a fade-out at x is fadeGain(shape, 1 - x). */
export function fadeGain(shape, x) {
  return FADE_CURVES[fadeShape(shape)](Math.min(1, Math.max(0, x)));
}

/** A clip's fades as they play (ticks): the fade-in at most the clip, the fade-out at most what is left of it. */
export function clipFadeLengths(clip) {
  const fadeIn = Math.max(0, Math.min(clip.fadeIn || 0, clip.length));
  return { fadeIn, fadeOut: Math.max(0, Math.min(clip.fadeOut || 0, clip.length - fadeIn)) };
}

/** The gain of a clip's fades `tick` ticks into the clip: 1 between them. */
export function clipFadeGain(clip, tick) {
  const { fadeIn, fadeOut } = clipFadeLengths(clip);
  const fin = fadeIn ? fadeGain(clip.fadeInShape, tick / fadeIn) : 1;
  const fout = fadeOut ? fadeGain(clip.fadeOutShape, (clip.length - tick) / fadeOut) : 1;
  return fin * fout;
}
