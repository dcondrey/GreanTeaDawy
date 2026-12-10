// The Rust DSP kernels (dsp/, compiled to WebAssembly and embedded in wasm.js). Instantiated once per realm at import
// (top-level await), so the functions below are synchronous; if that fails they throw with the reason. Every call copies its input into wasm memory, runs, copies
// the result out and frees what it allocated, error paths included. Inputs are converted to float32, as the samples
// they come from (clip channels) already are.
import { WASM_BASE64 } from './wasm.js';

let module = null;
let X = null; // the current instance's exports
let loadError = null;
try {
  ({ module, instance: { exports: X } } = await WebAssembly.instantiate(Uint8Array.from(atob(WASM_BASE64), (c) => c.charCodeAt(0))));
} catch (e) {
  // the studio still opens; only the DSP that needs these kernels fails, with this reason
  loadError = e;
}

/** Bytes of wasm memory above which a fresh instance replaces the current one (linear memory never shrinks). */
const RESET_BYTES = 64 * 1024 * 1024;
let renewing = null;

/**
 * Swap in a fresh instance: after a trap (Rust's destructors didn't run, the allocator may be mid-update) or when a
 * long file left the memory large. Synchronous where allowed (workers, Node); a browser main thread may refuse a
 * synchronous instantiation, and then the swap happens as soon as the asynchronous one is ready.
 */
function renew() {
  try {
    X = new WebAssembly.Instance(module, {}).exports;
  } catch {
    renewing ??= WebAssembly.instantiate(module, {}).then((inst) => { X = inst.exports; }, () => {}).finally(() => { renewing = null; });
  }
}

/** Current wasm memory size in bytes (for tests and the benchmark). */
export const dspMemoryBytes = () => (X ? X.memory.buffer.byteLength : 0);

class Heap {
  constructor() { this.blocks = []; }
  alloc(bytes) {
    if (!bytes) return 0;
    const p = X.dsp_alloc(bytes);
    if (!p) throw new Error('not enough memory to process this much audio at once: try a shorter range');
    this.blocks.push([p, bytes]);
    return p;
  }
  f32(arr) { const p = this.alloc(arr.length * 4); if (p) new Float32Array(X.memory.buffer, p, arr.length).set(arr); return p; }
  f64(arr) { const p = this.alloc(arr.length * 8); if (p) new Float64Array(X.memory.buffer, p, arr.length).set(arr); return p; }
  /** channels (equal lengths) packed one after the other */
  planar(channels) {
    const len = channels[0].length;
    const p = this.alloc(channels.length * len * 4);
    if (p) channels.forEach((c, i) => new Float32Array(X.memory.buffer, p + i * len * 4, len).set(c));
    return p;
  }
  free() { for (const [p, b] of this.blocks) X.dsp_free(p, b); this.blocks = []; }
}

function withHeap(fn) {
  if (!X) throw new Error(`audio processing is unavailable in this browser: its WebAssembly could not be loaded (${loadError?.message || loadError})`);
  const h = new Heap();
  let trapped = false;
  try {
    return fn(h);
  } catch (e) {
    trapped = e instanceof WebAssembly.RuntimeError;
    throw trapped ? new Error(`audio processing failed (${e.message})`) : e;
  } finally {
    if (!trapped) h.free();
    if (trapped || X.memory.buffer.byteLength > RESET_BYTES) renew();
  }
}

const readF32 = (p, n) => (n ? new Float32Array(X.memory.buffer, p, n).slice() : new Float32Array(0));
const readF64 = (p, n) => (n ? new Float64Array(X.memory.buffer, p, n).slice() : new Float64Array(0));
const result = () => readF64(X.dsp_result_ptr(), X.dsp_result_len());
const readPlanar = (p, nch, len) => Array.from({ length: nch }, (_, c) => readF32(p + c * len * 4, len));

/** In-place analysis FFT (analysis.js conventions) of re/im (Float64Array, power-of-two length). */
export function fftAnalysis(re, im) {
  const n = re.length;
  withHeap((h) => {
    const pr = h.f64(re);
    const pi = h.f64(im);
    X.dsp_fft_analysis(pr, pi, n);
    re.set(readF64(pr, n));
    im.set(readF64(pi, n));
  });
}

export const stftFrames = (n, size) => X.dsp_stft_frames(n, size);

export function stftIdentity(x, size) {
  return withHeap((h) => { const px = h.f32(x); const po = h.alloc(x.length * 4); X.dsp_stft_identity(px, x.length, size, po); return readF32(po, x.length); });
}

export function spectralAttenuatePiece(x, size, { origin, start, end, tSoft, binHz, fLow, fHigh, fSoft, lin }) {
  return withHeap((h) => {
    const px = h.f32(x);
    const po = h.alloc(x.length * 4);
    X.dsp_spectral_attenuate(px, x.length, size, origin, start, end, tSoft, binHz, fLow, fHigh, fSoft, lin, po);
    return readF32(po, x.length);
  });
}

export function frameEnergies(x, size) {
  return withHeap((h) => {
    const frames = X.dsp_stft_frames(x.length, size);
    const px = h.f32(x);
    const po = h.alloc(frames * 8);
    X.dsp_stft_frame_energies(px, x.length, size, po);
    return readF64(po, frames);
  });
}

function power(x, size, call) {
  return withHeap((h) => {
    const bins = size / 2 + 1;
    const px = h.f32(x);
    const po = h.alloc(bins * 8);
    const count = call(px, po);
    return { power: readF64(po, bins), count };
  });
}

/** Summed power spectrum of the frames centred in [lo, hi]. */
export const powerCentered = (x, size, lo, hi) => power(x, size, (px, po) => X.dsp_stft_power_centered(px, x.length, size, lo, hi, po));

/** Summed power spectrum of the frames whose energy is at most `cut`. */
export const powerBelow = (x, size, cut) => power(x, size, (px, po) => X.dsp_stft_power_below(px, x.length, size, cut, po));

export function reduceNoisePiece(x, size, { origin, start, end, tSoft, noise, strength, floor }) {
  return withHeap((h) => {
    const px = h.f32(x);
    const pn = h.f64(noise);
    const po = h.alloc(x.length * 4);
    X.dsp_reduce_noise(px, x.length, size, origin, start, end, tSoft, pn, strength, floor, po);
    return readF32(po, x.length);
  });
}

export function repairClicksKernel(x, { a0, a1, k, maxLen, order }) {
  return withHeap((h) => {
    const px = h.f32(x);
    const po = h.alloc(x.length * 4);
    X.dsp_repair_clicks(px, x.length, a0, a1, k, maxLen, order, po);
    const r = result();
    const repaired = [];
    for (let i = 1; i < r.length; i += 2) repaired.push({ start: r[i], length: r[i + 1] });
    return { samples: readF32(po, x.length), repaired, skipped: r[0] };
  });
}

/** trackPitch's frames: { hz, conf, rms (Float32Array), hop (s), fs, lead, tail, gate } (gated, octave slips fixed). */
export function yinFrames(x, sampleRate, { minHz, maxHz, hopSec, threshold, gateDb }) {
  return withHeap((h) => {
    const frames = X.dsp_yin_frames(x.length, sampleRate, hopSec);
    const px = h.f32(x);
    const ph = h.alloc(frames * 4);
    const pc = h.alloc(frames * 4);
    const pr = h.alloc(frames * 4);
    X.dsp_yin(px, x.length, sampleRate, minHz, maxHz, hopSec, threshold, gateDb, ph, pc, pr);
    const [hop, fs, lead, tail, gate] = result();
    return { hz: readF32(ph, frames), conf: readF32(pc, frames), rms: readF32(pr, frames), hop, fs, lead, tail, gate };
  });
}

export function psolaKernel(channels, sampleRate, trackHop, hz, shifts) {
  const len = channels[0].length;
  return withHeap((h) => {
    const pin = h.planar(channels);
    const ph = h.f32(hz);
    const ps = h.f64(shifts);
    const po = h.alloc(channels.length * len * 4);
    X.dsp_psola(pin, channels.length, len, sampleRate, trackHop, ph, hz.length, ps, shifts.length, po);
    return readPlanar(po, channels.length, len);
  });
}

export function timeStretchKernel(channels, sampleRate, rate) {
  const len = channels[0].length;
  return withHeap((h) => {
    const outLen = X.dsp_stretch_len(len, rate);
    const pin = h.planar(channels);
    const po = h.alloc(channels.length * outLen * 4);
    X.dsp_time_stretch(pin, channels.length, len, sampleRate, rate, po);
    return readPlanar(po, channels.length, outLen);
  });
}

/** Biquad (direct form I) over x: a new Float32Array. */
export function biquadF32(x, b0, b1, b2, a1, a2) {
  return withHeap((h) => { const px = h.f32(x); const po = h.alloc(x.length * 4); X.dsp_biquad(px, x.length, b0, b1, b2, a1, a2, po); return readF32(po, x.length); });
}

/** The true-peak scan of buf (Float64Array) over [from, to), starting from `peak`; returns the new peak. */
export function truePeakScan(buf, from, to, peak) {
  if (to <= from) return peak;
  return withHeap((h) => X.dsp_true_peak(h.f64(buf), buf.length, from, to, peak));
}

/** resampleChannels' band-limited resampling of n >= 1 frames to m >= 1 frames (m !== n). */
export function resampleKernel(channels, m) {
  const n = channels[0].length;
  return withHeap((h) => {
    const pin = h.planar(channels);
    const po = h.alloc(channels.length * m * 4);
    X.dsp_resample(pin, channels.length, n, m, po);
    return readPlanar(po, channels.length, m);
  });
}

/** analyzeAudio's measurements (the field order is dsp_analyze's in dsp/src/analysis.rs). */
export function analyzeKernel(channels, sampleRate, { lite, maxT, segmentPer }) {
  return withHeap((h) => {
    X.dsp_analyze(h.planar(channels), channels.length, channels[0].length, sampleRate, lite ? 1 : 0, maxT, segmentPer);
    return result();
  });
}

/** Size of the level meter's carried state (Float64Array). */
export const METER_STATE = 34 + 4096 / 2 + 1;

/** One push of createLevelMeter: updates `state` in place; returns [invalid samples, new sub-block energies...]. */
export function meterPush(channels, sampleRate, specHop, state) {
  return withHeap((h) => {
    const ps = h.f64(state);
    X.dsp_meter_push(h.planar(channels), channels.length, channels[0].length, sampleRate, specHop, ps);
    state.set(readF64(ps, state.length));
    return result();
  });
}

/** [integrated, momentary max, short-term max, range, all, centroid numerator, bands x6, low peak Hz] (NaN = null). */
export function meterStats(e, total, binHz) {
  return withHeap((h) => {
    X.dsp_meter_stats(e.length ? h.f64(e) : 0, e.length, h.f64(total), binHz);
    return result();
  });
}

/** envelopeTimes' RMS frames (hop samples each, over all channels). */
export function envelopeFrames(channels, hop) {
  const n = channels[0]?.length || 0;
  if (!n) return new Float64Array(0);
  const frames = Math.ceil(n / hop);
  return withHeap((h) => {
    const po = h.alloc(frames * 8);
    X.dsp_envelope_frames(h.planar(channels), channels.length, n, hop, po);
    return readF64(po, frames);
  });
}

/** runningMedian over k frames (Float32Array; NaN frames skipped, a NaN centre stays NaN). */
export function runningMedianKernel(x, k) {
  if (!x.length) return new Float32Array(0);
  return withHeap((h) => { const px = h.f32(x); const po = h.alloc(x.length * 4); X.dsp_running_median(px, x.length, k, po); return readF32(po, x.length); });
}

/** mixMono of two or more channels. */
export function mixMonoKernel(channels) {
  const n = channels[0].length;
  if (!n) return new Float32Array(0);
  return withHeap((h) => { const po = h.alloc(n * 4); X.dsp_mix_mono(h.planar(channels), channels.length, n, po); return readF32(po, n); });
}

/** splice's crossfade of c into p over their m = c.length samples (see dsp_splice). */
export function spliceKernel(c, p, n, fade, fadeIn, fadeOut) {
  const m = c.length;
  if (!m) return new Float32Array(0);
  return withHeap((h) => {
    const pc = h.f32(c); const pp = h.f32(p); const po = h.alloc(m * 4);
    X.dsp_splice(pc, pp, m, n, fade, fadeIn ? 1 : 0, fadeOut ? 1 : 0, po);
    return readF32(po, m);
  });
}
