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

const FFT_TABLES = new Map();

function fftTable(n) {
  let t = FFT_TABLES.get(n);
  if (t) return t;
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = Math.sin((2 * Math.PI * i) / n); }
  const rev = new Uint32Array(n);
  const bits = Math.log2(n);
  for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r; }
  t = { cos, sin, rev };
  FFT_TABLES.set(n, t);
  return t;
}

/** In-place radix-2 complex FFT (forward: e^-i; inverse: e^+i and scaled by 1/n). n must be a power of two. */
export function fft(re, im, inverse = false) {
  const n = re.length;
  if (n < 2 || (n & (n - 1))) throw new Error('fft length must be a power of two');
  const { cos, sin, rev } = fftTable(n);
  for (let i = 0; i < n; i++) {
    const j = rev[i];
    if (j > i) { const a = re[i]; re[i] = re[j]; re[j] = a; const b = im[i]; im[i] = im[j]; im[j] = b; }
  }
  const sgn = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const step = n / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0, w = 0; k < half; k++, w += step) {
        const wr = cos[w];
        const wi = sgn * sin[w];
        const a = i + k;
        const b = a + half;
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

const hannCache = new Map();
function hann(n) {
  let w = hannCache.get(n);
  if (!w) { w = Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n)); hannCache.set(n, w); }
  return w;
}

function checkSize(size) {
  if (!Number.isInteger(size) || size < 256 || size > 16384 || (size & (size - 1))) throw new Error('fft size must be a power of two from 256 to 16384');
}

/**
 * Run `fn(re, im, frame)` on every STFT frame of x (Hann, 75 % overlap) and overlap-add the result. fn edits bins
 * 0..size/2 in place (the upper half is rebuilt as the conjugate mirror, so the output is real); frame = { index,
 * center (sample index of the frame's middle), bins: size/2 + 1 }. With fn omitted this is the identity.
 */
export function stftProcess(x, size, fn) {
  checkSize(size);
  const hop = size / 4;
  const n = x.length;
  const w = hann(size);
  // the squared Hann windows of 4 frames overlap to a constant (1.5)
  let norm = 0;
  for (let k = 0; k < 4; k++) norm += w[k * hop] * w[k * hop];
  const out = new Float32Array(n);
  const acc = new Float64Array(n);
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  const half = size / 2;
  let index = 0;
  for (let s = -size + hop; s < n; s += hop, index++) {
    for (let i = 0; i < size; i++) { const p = s + i; re[i] = p >= 0 && p < n ? x[p] * w[i] : 0; im[i] = 0; }
    fft(re, im);
    if (fn) {
      fn(re, im, { index, center: s + half, bins: half + 1 });
      im[0] = 0; im[half] = 0; // DC and Nyquist stay real
      for (let k = 1; k < half; k++) { re[size - k] = re[k]; im[size - k] = -im[k]; }
    }
    fft(re, im, true);
    for (let i = 0; i < size; i++) { const p = s + i; if (p >= 0 && p < n) acc[p] += re[i] * w[i]; }
  }
  for (let i = 0; i < n; i++) out[i] = acc[i] / norm;
  return out;
}

// raised-cosine edge: 1 inside, falling to 0 over `soft` outside [a, b]
function edgeMask(v, a, b, soft) {
  if (v >= a && v <= b) return 1;
  const d = v < a ? a - v : v - b;
  if (!(soft > 0) || d >= soft) return 0;
  return 0.5 + 0.5 * Math.cos((Math.PI * d) / soft);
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
  return spliced(x, start, end, size + tSoft, (piece, origin) => stftProcess(piece, size, (re, im, f) => {
    const tm = edgeMask(f.center + origin, start, end, tSoft);
    if (tm === 0) return;
    for (let k = 0; k < f.bins; k++) {
      const fm = edgeMask(k * binHz, fLow, fHigh, fSoft);
      if (fm === 0) continue;
      const g = 1 - (1 - lin) * tm * fm;
      re[k] *= g; im[k] *= g;
    }
  }));
}

// ------------------------------------------------------------------ 2. noise reduction

/** Mean power spectrum (bins 0..size/2) of the frames of `x` whose centre lies in [from, to) (all frames by default). */
function meanPower(x, size, keep) {
  const bins = size / 2 + 1;
  const sum = new Float64Array(bins);
  let count = 0;
  stftProcess(x, size, (re, im, f) => {
    if (keep && !keep(f)) return;
    for (let k = 0; k < bins; k++) sum[k] += re[k] * re[k] + im[k] * im[k];
    count++;
  });
  return { power: sum, count };
}

/**
 * A noise power profile: the mean power spectrum of `noise` (a noise-only recording). Without it the quietest tenth of
 * the frames of `x` stand in (so it also works when the sample has no noise-only part, at a cost in accuracy).
 */
export function noiseProfile(x, size = 2048, noise = null) {
  checkSize(size);
  if (noise) {
    if (noise.length < size * 2) throw new Error(`the noise selection is too short: select at least ${size * 2} samples of noise only`);
    const { power, count } = meanPower(noise, size, (f) => f.center >= size / 2 && f.center <= noise.length - size / 2);
    if (!count) throw new Error('the noise selection is too short');
    for (let k = 0; k < power.length; k++) power[k] /= count;
    return { power, source: 'selection' };
  }
  const energies = [];
  stftProcess(x, size, (re, im, f) => {
    let e = 0;
    for (let k = 0; k < f.bins; k++) e += re[k] * re[k] + im[k] * im[k];
    energies[f.index] = e;
  });
  const sorted = [...energies].sort((a, b) => a - b);
  const cut = sorted[Math.max(0, Math.min(sorted.length - 1, Math.floor(sorted.length * 0.1)))];
  const { power, count } = meanPower(x, size, (f) => energies[f.index] <= cut);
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
  const bins = size / 2 + 1;
  const floor = Math.pow(10, -maxDb / 20);
  const tSoft = Math.round((softMs / 1000) * sampleRate);
  // over-subtraction: a stronger setting assumes the noise a little louder than the profile
  const noise = Float64Array.from(profile.power, (p) => Math.max(p, 1e-18) * (1 + strength));
  const alpha = 0.92;
  return spliced(x, start, end, size + tSoft, (piece, origin) => {
    const prevClean = new Float64Array(bins); // |clean|^2 of the previous frame, for the decision-directed SNR
    const gw = new Float64Array(bins);
    return stftProcess(piece, size, (re, im, f) => {
      const tm = edgeMask(f.center + origin, start, end, tSoft);
      for (let k = 0; k < bins; k++) {
        const pw = re[k] * re[k] + im[k] * im[k];
        const post = pw / noise[k];
        const xi = alpha * (prevClean[k] / noise[k]) + (1 - alpha) * Math.max(post - 1, 0);
        gw[k] = Math.max(floor, xi / (1 + xi));
        prevClean[k] = gw[k] * gw[k] * pw;
      }
      if (tm === 0) return;
      const s = strength * tm;
      for (let k = 0; k < bins; k++) {
        const sm = (gw[Math.max(0, k - 1)] + 2 * gw[k] + gw[Math.min(bins - 1, k + 1)]) / 4; // smooth across frequency
        const g = 1 - s * (1 - sm);
        re[k] *= g; im[k] *= g;
      }
    });
  }, 16384); // the decision-directed SNR needs a few dozen frames to settle before the range
}

// ------------------------------------------------------------------ 3. click repair (AR residual detection + LSAR)

/** AR coefficients a[0..p] (a[0] = 1) of x[from, to) by the autocorrelation method on a Hann-windowed block (Levinson-Durbin). */
function arCoefficients(x, from, to, order) {
  const n = to - from;
  const w = hann(n);
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) y[i] = x[from + i] * w[i];
  const r = new Float64Array(order + 1);
  for (let k = 0; k <= order; k++) { let s = 0; for (let i = k; i < n; i++) s += y[i] * y[i - k]; r[k] = s; }
  r[0] = r[0] * (1 + 1e-9) + 1e-12; // white-noise correction keeps the recursion stable on near-silence
  const a = new Float64Array(order + 1);
  a[0] = 1;
  let err = r[0];
  const tmp = new Float64Array(order + 1);
  for (let m = 1; m <= order; m++) {
    let acc = r[m];
    for (let i = 1; i < m; i++) acc += a[i] * r[m - i];
    const k = -acc / err;
    tmp.set(a);
    for (let i = 1; i < m; i++) a[i] = tmp[i] + k * tmp[m - i];
    a[m] = k;
    err *= 1 - k * k;
    if (!(err > 0)) break;
  }
  return a;
}

/** Residual e[n] = sum a[k] x[n-k] for n in [from, to). */
function arResidual(x, a, from, to) {
  const out = new Float64Array(to - from);
  const p = a.length - 1;
  for (let n = from; n < to; n++) {
    let s = 0;
    for (let k = 0; k <= p && n - k >= 0; k++) s += a[k] * x[n - k];
    out[n - from] = s;
  }
  return out;
}

const median = (arr) => { const s = Float64Array.from(arr).sort(); return s.length ? s[s.length >> 1] : 0; };

/** Solve the symmetric positive definite system M v = b in place (Cholesky); false when it is singular. */
function choleskySolve(M, b, m) {
  for (let i = 0; i < m; i++) {
    for (let j = 0; j <= i; j++) {
      let s = M[i * m + j];
      for (let k = 0; k < j; k++) s -= M[i * m + k] * M[j * m + k];
      if (i === j) { if (!(s > 0)) return false; M[i * m + i] = Math.sqrt(s); } else M[i * m + j] = s / M[j * m + j];
    }
  }
  for (let i = 0; i < m; i++) { let s = b[i]; for (let k = 0; k < i; k++) s -= M[i * m + k] * b[k]; b[i] = s / M[i * m + i]; }
  for (let i = m - 1; i >= 0; i--) { let s = b[i]; for (let k = i + 1; k < m; k++) s -= M[k * m + i] * b[k]; b[i] = s / M[i * m + i]; }
  return true;
}

/**
 * Least-squares AR interpolation of the unknown samples y[s, s + m): the values that minimise the energy of the AR
 * residual over the equations that involve them. Writes the result into y; false when it could not be solved.
 */
function lsarInterpolate(y, a, s, m) {
  const p = a.length - 1;
  const n = y.length;
  const M = new Float64Array(m * m);
  const rhs = new Float64Array(m);
  const nLo = Math.max(p, s);
  const nHi = Math.min(n - 1, s + m - 1 + p);
  for (let q = nLo; q <= nHi; q++) {
    // equation q: sum_k a[k] y[q-k]; the unknowns are the y[j] with s <= j < s+m, at k = q - j
    let known = 0;
    for (let k = 0; k <= p; k++) { const j = q - k; if (j < s || j >= s + m) known += a[k] * y[j]; }
    const jLo = Math.max(s, q - p);
    const jHi = Math.min(s + m - 1, q);
    for (let i = jLo; i <= jHi; i++) {
      const ci = a[q - i];
      rhs[i - s] -= ci * known;
      for (let j = jLo; j <= jHi; j++) M[(i - s) * m + (j - s)] += ci * a[q - j];
    }
  }
  let trace = 0;
  for (let i = 0; i < m; i++) trace += M[i * m + i];
  for (let i = 0; i < m; i++) M[i * m + i] += 1e-9 * trace + 1e-18;
  if (!choleskySolve(M, rhs, m)) return false;
  for (let i = 0; i < m; i++) if (!Number.isFinite(rhs[i])) return false;
  for (let i = 0; i < m; i++) y[s + i] = rhs[i];
  return true;
}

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
  const y = Float64Array.from(x);
  const block = 1024;
  const flagged = [];
  for (let c0 = a0; c0 < a1; c0 += block) {
    const c1 = Math.min(a1, c0 + block);
    const w0 = Math.max(0, c0 - 512);
    const w1 = Math.min(n, c1 + 512);
    if (w1 - w0 < order * 4) continue;
    const a = arCoefficients(x, w0, w1, order);
    const e = arResidual(x, a, Math.max(c0, order), c1);
    if (!e.length) continue;
    const sigma = 1.4826 * median(e.map(Math.abs));
    const th = Math.max(k * sigma, 3e-4); // never flag digital silence's rounding noise
    for (let i = 0; i < e.length; i++) if (Math.abs(e[i]) > th) flagged.push(Math.max(c0, order) + i);
  }
  // group flagged residual samples into bursts (flags within 16 samples belong together, so a dense run of outliers is
  // one long burst that is skipped, not repaired piece by piece); a click at m lights the residual at m..m+order, so the burst is
  // a click plus its AR "shadow": the unknown span is the strong part only (first .. last flagged), padded by one
  const bursts = [];
  for (const i of flagged) {
    const last = bursts[bursts.length - 1];
    if (last && i - last.end <= 16) last.end = i; else bursts.push({ start: i, end: i });
  }
  let skipped = 0;
  const repaired = [];
  for (const b of bursts) {
    const s = Math.max(order, b.start - 1);
    const m = Math.min(n - s, b.end - s + 2);
    if (m > maxLen) { skipped++; continue; }
    // the model for this burst, estimated on the surrounding audio with the burst smoothed out (not the click itself)
    const w0 = Math.max(0, s - 1024);
    const w1 = Math.min(n, s + m + 1024);
    const ctx = y.slice(w0, w1);
    const lo = y[s - 1];
    const hi = y[Math.min(n - 1, s + m)];
    for (let i = 0; i < m; i++) ctx[s - w0 + i] = lo + ((hi - lo) * (i + 1)) / (m + 1);
    const a = arCoefficients(ctx, 0, ctx.length, order);
    if (lsarInterpolate(y, a, s, m)) repaired.push({ start: s, length: m });
  }
  const out = new Float32Array(n);
  out.set(x);
  for (const r of repaired) for (let i = 0; i < r.length; i++) out[r.start + i] = y[r.start + i];
  return { samples: out, repaired, skipped };
}
