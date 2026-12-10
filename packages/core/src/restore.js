// Audio restoration on plain sample arrays (no dependencies): spectral attenuation of a time x frequency rectangle,
// noise reduction from a noise profile, and click repair. Every function returns NEW arrays and never touches its input;
// samples outside the region being repaired are copied unchanged. Used by the wave editor (through applyEdit), by
// edit_sample and by the tests.
//
// Method notes, so nothing here is oversold:
//  - the STFT is a Hann window analysed and synthesised at 75 % overlap (weighted overlap-add); with no spectral change
//    it reconstructs the input to float precision (tested), so untouched regions are not coloured.
//  - spectral attenuation scales the bins of a rectangle by a gain with raised-cosine edges. Its time resolution is
//    the window (default 2048 samples), so a very short event can't be removed without touching its neighbourhood.
//  - noise reduction is a Wiener-style gain from a noise power profile (average of a noise-only selection) with
//    decision-directed smoothing of the a-priori SNR and a 3-bin frequency smoothing of the gain. It reduces steady
//    broadband noise; it can leave "musical noise" at high strengths and cannot separate noise that resembles the wanted sound.
//  - click repair detects impulsive outliers in the residual of a local autoregressive model (robust threshold: a
//    multiple of the median absolute residual) and replaces only those samples by the least-squares AR interpolation
//    (Janssen / Godsill & Rayner). Nothing else is changed, so a signal without clicks comes back identical.

import { stftIdentity, spectralAttenuatePiece, frameEnergies, powerCentered, powerBelow, reduceNoisePiece, repairClicksKernel } from './dsp/index.js';

function checkSize(size) {
  if (!Number.isInteger(size) || size < 256 || size > 16384 || (size & (size - 1))) throw new Error('fft size must be a power of two from 256 to 16384');
}

/** The STFT analysis/synthesis round trip of x (Hann, 75 % overlap): the identity to float precision. */
export function stftProcess(x, size) {
  checkSize(size);
  return stftIdentity(x, size);
}

/**
 * Process the part of `x` around [from, to) and splice the result back, so the rest is copied exactly. `margin` is how
 * far the processing can reach beyond the range (window + soft edges); `context` (default the same) is how much
 * more audio around it is processed for state to settle. process(piece, origin) gets the piece of x
 * starting at index `origin` and returns a processed piece of the same length.
 */
function spliced(x, from, to, margin, process, context = margin) {
  const n = x.length;
  const a = Math.max(0, from - margin);
  const b = Math.min(n, to + margin);
  if (b <= a) return x.slice();
  const p0 = Math.max(0, a - context);
  const p1 = Math.min(n, b + context);
  const piece = process(x.subarray(p0, p1), p0);
  const out = x.slice();
  out.set(piece.subarray(a - p0, b - p0), a);
  return out;
}

// ------------------------------------------------------------------ 1. spectral attenuation of a rectangle

/**
 * Attenuate frames [start, end) x frequencies [fLow, fHigh] Hz by `db` (positive = quieter), with raised-cosine edges
 * `softMs` in time and `softHz` in frequency (default: a tenth of the band, at least 3 bins). db 0 returns a copy.
 */
export function spectralAttenuate(x, sampleRate, { start, end, fLow, fHigh, db = 24, softMs = 15, softHz, size = 2048 }) {
  checkSize(size);
  if (!(fHigh > fLow) || fLow < 0 || fHigh > sampleRate / 2) throw new Error(`frequency range must satisfy 0 <= low < high <= ${sampleRate / 2} Hz`);
  if (!(db >= 0 && db <= 90)) throw new Error('attenuation must be between 0 and 90 dB');
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error('select a time range');
  if (db === 0) return x.slice();
  const binHz = sampleRate / size;
  const fSoft = softHz ?? Math.max(3 * binHz, 0.1 * (fHigh - fLow));
  const tSoft = Math.round((softMs / 1000) * sampleRate);
  const lin = Math.pow(10, -db / 20);
  return spliced(x, start, end, size + tSoft, (piece, origin) =>
    spectralAttenuatePiece(piece, size, { origin, start, end, tSoft, binHz, fLow, fHigh, fSoft, lin }));
}

// ------------------------------------------------------------------ 2. noise reduction

/**
 * A noise power profile: the mean power spectrum of `noise` (a noise-only recording). Without it the quietest tenth of
 * the frames of `x` stand in (so it also works when the sample has no noise-only part, at a cost in accuracy).
 */
export function noiseProfile(x, size = 2048, noise = null) {
  checkSize(size);
  if (noise) {
    if (noise.length < size * 2) throw new Error(`the noise selection is too short: select at least ${size * 2} samples of noise only`);
    const { power, count } = powerCentered(noise, size, size / 2, noise.length - size / 2);
    if (!count) throw new Error('the noise selection is too short');
    for (let k = 0; k < power.length; k++) power[k] /= count;
    return { power, source: 'selection' };
  }
  const sorted = frameEnergies(x, size).sort();
  const cut = sorted[Math.max(0, Math.min(sorted.length - 1, Math.floor(sorted.length * 0.1)))];
  const { power, count } = powerBelow(x, size, cut);
  for (let k = 0; k < power.length; k++) power[k] /= Math.max(1, count);
  return { power, source: 'quietest 10 %' };
}

/**
 * Reduce steady noise in x[start, end) given a noise profile (see noiseProfile). strength 0..1: 0 changes nothing,
 * 1 removes as much as the model allows (at most `maxDb` dB per bin). Returns a new array.
 */
export function reduceNoise(x, sampleRate, { profile, strength = 0.6, start = 0, end = x.length, maxDb = 30, size = 2048, softMs = 20 }) {
  checkSize(size);
  if (!(strength >= 0 && strength <= 1)) throw new Error('strength must be between 0 and 1');
  if (!profile || profile.power.length !== size / 2 + 1) throw new Error('noise profile does not match the analysis size');
  if (strength === 0) return x.slice();
  const floor = Math.pow(10, -maxDb / 20);
  const tSoft = Math.round((softMs / 1000) * sampleRate);
  // over-subtraction: a stronger setting assumes the noise a little louder than the profile
  const noise = Float64Array.from(profile.power, (p) => Math.max(p, 1e-18) * (1 + strength));
  return spliced(x, start, end, size + tSoft, (piece, origin) =>
    reduceNoisePiece(piece, size, { origin, start, end, tSoft, noise, strength, floor }),
  16384); // the decision-directed SNR needs a few dozen frames to settle before the range
}

// ------------------------------------------------------------------ 3. click repair (AR residual detection + LSAR)

/**
 * Find and repair clicks in x[start, end): short impulsive outliers (up to `maxMs` long) in the residual of a local
 * AR model. sensitivity 0..1 maps to a threshold of 12..4 times the robust residual deviation. Returns
 * { samples, repaired: [{ start, length }], skipped } where `skipped` counts bursts longer than maxMs (left alone).
 */
export function repairClicks(x, sampleRate, { sensitivity = 0.5, maxMs = 3, start = 0, end = x.length, order = 32 } = {}) {
  if (!(sensitivity >= 0 && sensitivity <= 1)) throw new Error('sensitivity must be between 0 and 1');
  const k = 12 - 8 * sensitivity;
  const maxLen = Math.max(1, Math.min(256, Math.round((maxMs / 1000) * sampleRate)));
  const n = x.length;
  const a0 = Math.max(0, Math.round(start));
  const a1 = Math.min(n, Math.round(end));
  return repairClicksKernel(x, { a0, a1: Math.max(a0, a1), k, maxLen, order });
}
