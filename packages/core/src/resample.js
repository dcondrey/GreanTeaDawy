// Band-limited resampling shared by the wave editor (speed changes, sample-rate conversion on paste) and pitch shifting
// (resample + time-stretch for chords and drums). Shrinking low-passes first, so nothing above the new Nyquist folds
// back as an alias. The filtering runs in WebAssembly (dsp/src/resample.rs).

import { resampleKernel } from './dsp/index.js';

/**
 * Resample channels to `outLen` frames (output frame i reads input position i × n / outLen). Shrinking low-passes
 * and interpolates; stretching interpolates with a windowed sinc, so no mirror images of the original appear above it.
 * The result never clips where the input didn't.
 */
export function resampleChannels(channels, outLen) {
  const n = channels[0].length;
  const m = Math.max(1, Math.round(outLen));
  if (m === n) return channels.map((c) => c.slice());
  if (!n) return channels.map(() => new Float32Array(m));
  return resampleKernel(channels, m);
}
