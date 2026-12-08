// Separation metrics (no dependencies): SI-SDR, SI-SDR improvement, interference ("crosstalk") and alignment lag.
// Signals are Float32Array/number arrays of equal rate. Definitions follow Le Roux et al. 2019 (SI-SDR) and the
// zero-lag projection form of BSS-Eval (Vincent et al. 2006), the latter without the filter taps.

const dot = (a, b, n = Math.min(a.length, b.length)) => { let s = 0; for (let i = 0; i < n; i++) s += a[i] * b[i]; return s; };
const db = (x) => 10 * Math.log10(Math.max(x, 1e-30));

/** Scale-invariant SDR of `est` against `ref`, in dB (higher is better). */
export function siSdr(est, ref) {
  const n = Math.min(est.length, ref.length);
  const alpha = dot(est, ref, n) / Math.max(dot(ref, ref, n), 1e-30);
  let target = 0;
  let noise = 0;
  for (let i = 0; i < n; i++) {
    const t = alpha * ref[i];
    target += t * t;
    noise += (est[i] - t) ** 2;
  }
  return db(target / Math.max(noise, 1e-30));
}

/** SI-SDR of the separated estimate minus SI-SDR of the unprocessed mixture, both against the same reference. */
export const siSdrImprovement = (est, mix, ref) => siSdr(est, ref) - siSdr(mix, ref);

/**
 * Interference of `other` in `est`: est ~ a*target + b*other (least squares), result 10log10(|b*other|^2 / |a*target|^2).
 * Lower is better (-20 dB: the other source is 100x weaker in power than the wanted one).
 */
export function crosstalkDb(est, target, other) {
  const n = Math.min(est.length, target.length, other.length);
  const [tt, oo, to, et, eo] = [dot(target, target, n), dot(other, other, n), dot(target, other, n), dot(est, target, n), dot(est, other, n)];
  const det = tt * oo - to * to;
  if (Math.abs(det) < 1e-30) return Number.NaN;
  const a = (et * oo - eo * to) / det;
  const b = (eo * tt - et * to) / det;
  return db((b * b * oo) / Math.max(a * a * tt, 1e-30));
}

function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const [wr, wi] = [Math.cos(ang), Math.sin(ang)];
    for (let i = 0; i < n; i += len) {
      let [cr, ci] = [1, 0];
      for (let k = 0; k < len / 2; k++) {
        const [a, b] = [i + k, i + k + len / 2];
        const [xr, xi] = [re[b] * cr - im[b] * ci, re[b] * ci + im[b] * cr];
        [re[b], im[b]] = [re[a] - xr, im[a] - xi];
        [re[a], im[a]] = [re[a] + xr, im[a] + xi];
        [cr, ci] = [cr * wr - ci * wi, cr * wi + ci * wr];
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

/**
 * Samples by which `est` lags `ref` (positive: est is late), from the peak of their cross-correlation within
 * +-maxLag. 0 means aligned.
 */
export function alignmentLag(est, ref, maxLag = 4410) {
  const n = Math.min(est.length, ref.length);
  let size = 1;
  while (size < 2 * n) size <<= 1;
  const [ar, ai, br, bi] = [new Float64Array(size), new Float64Array(size), new Float64Array(size), new Float64Array(size)];
  for (let i = 0; i < n; i++) { ar[i] = est[i]; br[i] = ref[i]; }
  fft(ar, ai);
  fft(br, bi);
  for (let i = 0; i < size; i++) { // A * conj(B)
    const [r, im] = [ar[i] * br[i] + ai[i] * bi[i], ai[i] * br[i] - ar[i] * bi[i]];
    ar[i] = r;
    ai[i] = im;
  }
  fft(ar, ai, true);
  let [best, lag] = [-Infinity, 0];
  for (let l = -maxLag; l <= maxLag; l++) {
    const v = ar[(l + size) % size];
    if (v > best) { best = v; lag = l; }
  }
  return lag;
}

/** Residual of reconstructing the mix from the stems, in dB relative to the mix (more negative = closer to exact). */
export function reconstructionDb(mix, stems) {
  const n = Math.min(mix.length, ...stems.map((s) => s.length));
  let [err, tot] = [0, 0];
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (const s of stems) sum += s[i];
    err += (mix[i] - sum) ** 2;
    tot += mix[i] ** 2;
  }
  return db(err / Math.max(tot, 1e-30));
}

export const rms = (x) => Math.sqrt(dot(x, x) / Math.max(1, x.length));
