// The audio side of voice conversion (voiceConvert.js runs it in a worker thread): the passage and the voice sample
// mixed to mono at the GPU worker's rate, the voiced stretches packed into jobs, and the converted pieces put back.
// Only voiced audio travels: silence stays silence, and the voice reference is made of the voice, not of its pauses.
import { resampleChannels } from '@greanteadawy/core';

/** Seed-VC's singing model works at 44.1 kHz. */
export const RATE = 44100;
const FRAME = Math.round(0.02 * RATE);
const EDGE = Math.round(0.01 * RATE);

/** All channels mixed to one, at RATE. */
export function toMono44k({ sampleRate, channels }) {
  const n = channels[0]?.length || 0;
  const m = new Float32Array(n);
  for (const c of channels) for (let i = 0; i < n; i++) m[i] += c[i] / channels.length;
  return sampleRate === RATE || !n ? m : resampleChannels([m], Math.round((n * RATE) / sampleRate))[0];
}

/** RMS level (dBFS) of each 20 ms frame. */
function frameLevels(x) {
  const db = new Float32Array(Math.ceil(x.length / FRAME));
  for (let f = 0; f < db.length; f++) {
    const a = f * FRAME;
    const b = Math.min(x.length, a + FRAME);
    let s = 0;
    for (let i = a; i < b; i++) s += x[i] * x[i];
    db[f] = 10 * Math.log10(s / (b - a) + 1e-12);
  }
  return db;
}

/**
 * Where someone sings or talks: frames within `rangeDb` of the loudest one and above `floorDb`, pauses shorter than
 * `gap` seconds bridged, `pad` seconds kept on each side, clicks shorter than `min` seconds ignored.
 * Returns [{ start, end }] in samples, in order and apart.
 */
export function voicedRegions(x, { floorDb = -55, rangeDb = 40, gap = 0.35, pad = 0.08, min = 0.06 } = {}) {
  const db = frameLevels(x);
  let top = -Infinity;
  for (const v of db) if (v > top) top = v;
  const on = Math.max(floorDb, top - rangeDb);
  const gapFrames = Math.round((gap * RATE) / FRAME);
  const runs = [];
  for (let f = 0; f < db.length; f++) {
    if (db[f] < on) continue;
    const last = runs[runs.length - 1];
    if (last && f - last.last - 1 <= gapFrames) last.last = f;
    else runs.push({ first: f, last: f });
  }
  const padSamples = Math.round(pad * RATE);
  const out = [];
  for (const r of runs) {
    if ((r.last - r.first + 1) * FRAME < min * RATE) continue;
    const start = Math.max(0, r.first * FRAME - padSamples);
    const end = Math.min(x.length, (r.last + 1) * FRAME + padSamples);
    const prev = out[out.length - 1];
    if (prev && start <= prev.end) prev.end = end;
    else out.push({ start, end });
  }
  return out;
}

/** The middle of the quietest 20 ms frame in [a, b). */
function quietest(x, a, b) {
  let best = a;
  let low = Infinity;
  for (let f = a; f + FRAME <= b; f += FRAME) {
    let s = 0;
    for (let i = f; i < f + FRAME; i++) s += x[i] * x[i];
    if (s < low) { low = s; best = f + (FRAME >> 1); }
  }
  return best;
}

/**
 * Pack voiced regions into GPU jobs of at most `maxSeconds` of audio, `gap` seconds of silence between pieces. A region
 * longer than a job is cut at its quietest moment in the last `search` seconds before the limit, and the two pieces
 * overlap by `overlap` seconds for a crossfade. Returns [{ length, pieces: [{ from, to, at, fadeIn, fadeOut }] }]:
 * a piece is passage samples [from, to) at `at` in its job's audio; fades are in samples (0 = a short edge fade).
 */
export function planJobs(x, regions, { maxSeconds = 30, gap = 0.25, overlap = 0.4, search = 6 } = {}) {
  const max = Math.round(maxSeconds * RATE);
  const gapSamples = Math.round(gap * RATE);
  const half = Math.round((overlap * RATE) / 2);
  const pieces = [];
  for (const r of regions) {
    let from = r.start;
    let fadeIn = 0;
    while (r.end - from > max) {
      const cut = quietest(x, from + max - Math.round(search * RATE), from + max - half);
      pieces.push({ from, to: cut + half, fadeIn, fadeOut: 2 * half });
      from = cut - half;
      fadeIn = 2 * half;
    }
    pieces.push({ from, to: r.end, fadeIn, fadeOut: 0 });
  }
  const jobs = [];
  for (const p of pieces) {
    let job = jobs[jobs.length - 1];
    if (!job || job.length + gapSamples + (p.to - p.from) > max) jobs.push((job = { length: 0, pieces: [] }));
    else job.length += gapSamples;
    job.pieces.push({ ...p, at: job.length });
    job.length += p.to - p.from;
  }
  return jobs;
}

/** A job's audio: its pieces of the passage in place, silence between them. */
export function jobAudio(x, job) {
  const a = new Float32Array(job.length);
  for (const p of job.pieces) a.set(x.subarray(p.from, p.to), p.at);
  return a;
}

/**
 * Up to `seconds` of the voice: its voiced stretches back to back, `gap` seconds apart. `voiced` is how many seconds
 * of it are voice.
 */
export function buildReference(x, regions, { seconds = 15, gap = 0.1 } = {}) {
  const max = Math.round(seconds * RATE);
  const gapSamples = Math.round(gap * RATE);
  const parts = [];
  let length = 0;
  let voiced = 0;
  for (const r of regions) {
    // the gaps count too: Seed-VC drops whatever is past 25 s, and the reference shares the model's 30 s window
    const room = max - length - (parts.length ? gapSamples : 0);
    if (room <= 0) break;
    const take = Math.min(r.end - r.start, room);
    parts.push(x.subarray(r.start, r.start + take));
    length += take + (parts.length > 1 ? gapSamples : 0);
    voiced += take;
  }
  const audio = new Float32Array(parts.reduce((n, p) => n + p.length, 0) + gapSamples * Math.max(0, parts.length - 1));
  let at = 0;
  for (const p of parts) {
    audio.set(p, at);
    at += p.length + gapSamples;
  }
  return { audio, voiced: voiced / RATE };
}

/** Equal-sum (cos²) fade weight at position i of n: 0 → 1. */
const rise = (i, n) => Math.sin((Math.PI / 2) * ((i + 0.5) / n)) ** 2;

/** Sum of squares of `x` over every piece (overlaps count twice, as they do in assemble). */
export function pieceEnergy(x, jobs) {
  let e = 0;
  for (const job of jobs) for (const p of job.pieces) for (let i = p.from; i < p.to; i++) e += x[i] * x[i];
  return e;
}

/**
 * The passage (`length` samples) with each job's converted audio (`outputs[j]`, laid out like jobAudio) back in place:
 * crossfaded where a region was cut, faded in and out against the silence around it, and as loud as the source's voice
 * was (`energy` = pieceEnergy of the source; within ±12 dB, peaks at most -0.3 dBFS). Outside the pieces: silence.
 */
export function assemble(length, jobs, outputs, energy) {
  const y = new Float32Array(length);
  jobs.forEach((job, j) => {
    const out = outputs[j];
    for (const p of job.pieces) {
      const n = p.to - p.from;
      const fi = Math.min(n, p.fadeIn || EDGE);
      const fo = Math.min(n, p.fadeOut || EDGE);
      for (let i = 0; i < n; i++) {
        let g = 1;
        if (i < fi) g *= rise(i, fi);
        if (i >= n - fo) g *= rise(n - 1 - i, fo);
        y[p.from + i] += g * (out[p.at + i] || 0);
      }
    }
  });
  const got = pieceEnergy(y, jobs);
  let peak = 0;
  for (let i = 0; i < length; i++) peak = Math.max(peak, Math.abs(y[i]));
  let gain = got > 0 && energy > 0 ? Math.min(4, Math.max(0.25, Math.sqrt(energy / got))) : 1;
  if (peak * gain > 0.966) gain = 0.966 / peak;
  if (gain !== 1) for (let i = 0; i < length; i++) y[i] *= gain;
  return y;
}
