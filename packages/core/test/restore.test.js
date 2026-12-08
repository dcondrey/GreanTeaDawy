import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stftProcess, spectralAttenuate, reduceNoise, noiseProfile, repairClicks, makeClip, applyEdit, clipLength } from '../src/index.js';

const SR = 44100;
const db = (a, b) => 20 * Math.log10(a / b);

/** Deterministic uniform/gaussian noise. */
function rng(seed) {
  let s = seed >>> 0;
  const u = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return (s + 0.5) / 4294967296; };
  return { u, g: () => Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u()) };
}
const sine = (n, hz, amp, sr = SR) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / sr));
const add = (a, b) => Float32Array.from(a, (v, i) => v + b[i]);
/** Amplitude of the `hz` component over [a, b) (single-bin DFT). */
function component(x, hz, a, b, sr = SR) {
  let re = 0; let im = 0;
  for (let i = a; i < b; i++) { const p = (2 * Math.PI * hz * i) / sr; re += x[i] * Math.cos(p); im += x[i] * Math.sin(p); }
  return (2 * Math.hypot(re, im)) / (b - a);
}
const maxAbs = (a, b) => { let m = 0; for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; };
const snr = (clean, y) => { let s = 0; let e = 0; for (let i = 0; i < clean.length; i++) { s += clean[i] ** 2; e += (y[i] - clean[i]) ** 2; } return 10 * Math.log10(s / e); };

test('STFT overlap-add reconstructs the input with unity gain (including both ends)', () => {
  const r = rng(1);
  const x = Float32Array.from({ length: 10000 }, () => r.g() * 0.2);
  for (const size of [256, 1024, 2048, 4096]) {
    const y = stftProcess(x, size);
    assert.ok(maxAbs(x, y) < 1e-6, `size ${size}: ${maxAbs(x, y)}`);
  }
  // a short clip (shorter than a window) as well
  const short = Float32Array.from({ length: 300 }, (_, i) => Math.sin(i / 7));
  assert.ok(maxAbs(short, stftProcess(short, 2048)) < 1e-6);
});

test('spectral attenuation removes a time x frequency rectangle and nothing else', () => {
  const n = SR * 2;
  const x = add(sine(n, 1000, 0.3), sine(n, 3000, 0.3));
  const y = spectralAttenuate(x, SR, { start: SR * 0.5, end: SR * 1.5, fLow: 800, fHigh: 1200, db: 30 });
  const at = (v, hz, a, b) => component(v, hz, Math.round(a * SR), Math.round(b * SR));
  // inside the rectangle the 1 kHz tone drops by about 30 dB (measured away from the soft edges)
  const drop = db(at(y, 1000, 0.7, 1.3), at(x, 1000, 0.7, 1.3));
  assert.ok(drop < -28 && drop > -32, `1 kHz drop ${drop.toFixed(2)} dB`);
  // outside the band the 3 kHz tone is untouched; outside the time range the 1 kHz tone is too
  assert.ok(Math.abs(db(at(y, 3000, 0.7, 1.3), at(x, 3000, 0.7, 1.3))) < 0.05);
  assert.ok(Math.abs(db(at(y, 1000, 0.05, 0.35), at(x, 1000, 0.05, 0.35))) < 0.05);
  assert.ok(Math.abs(db(at(y, 1000, 1.65, 1.95), at(x, 1000, 1.65, 1.95))) < 0.05);
  // far from the rectangle the samples are exactly the input
  for (const i of [0, 100, 5000, n - 1, n - 100]) assert.equal(y[i], x[i]);
  // the edges are soft: no step in the level across the time edge (no click)
  // (the removed part is a 0.3 tone whose own slope is 0.043 per sample; a hard edge would jump by up to 0.3)
  let worst = 0;
  for (let i = 1; i < n; i++) worst = Math.max(worst, Math.abs(x[i] - y[i] - (x[i - 1] - y[i - 1])));
  assert.ok(worst < 0.06, `step ${worst}`);
  // db 0 is the identity, and bad ranges are refused
  assert.deepEqual(spectralAttenuate(x, SR, { start: 0, end: 1000, fLow: 800, fHigh: 1200, db: 0 }), x);
  assert.throws(() => spectralAttenuate(x, SR, { start: 0, end: 1000, fLow: 1200, fHigh: 800, db: 6 }), /frequency range/);
  assert.throws(() => spectralAttenuate(x, SR, { start: 10, end: 10, fLow: 100, fHigh: 800, db: 6 }), /time range/);
});

test('noise reduction improves the SNR of a tone in white noise with a noise profile, grows with strength, and is the identity at 0', () => {
  const n = SR * 3;
  const r = rng(5);
  const clean = new Float32Array(n);
  // 0.6 s of noise only, then two tones with a gap: the profile comes from the first part
  const tone = add(sine(n, 440, 0.25), sine(n, 1320, 0.1));
  for (let i = Math.round(0.6 * SR); i < n; i++) clean[i] = tone[i] * (Math.sin((2 * Math.PI * 2 * i) / SR) > -0.6 ? 1 : 0);
  const noisy = Float32Array.from(clean, (v) => v + 0.04 * r.g());
  const prof = noiseProfile(noisy, 2048, noisy.subarray(0, Math.round(0.5 * SR)));
  const before = snr(clean.subarray(SR), noisy.subarray(SR));
  const gains = [0.25, 0.5, 1].map((strength) => {
    const y = reduceNoise(noisy, SR, { profile: prof, strength });
    return snr(clean.subarray(SR), y.subarray(SR)) - before;
  });
  assert.ok(gains[2] >= 6, `SNR gain at strength 1: ${gains[2].toFixed(1)} dB`);
  assert.ok(gains[0] > 1 && gains[0] < gains[1] && gains[1] < gains[2], `monotonic: ${gains.map((g) => g.toFixed(1))}`);
  assert.deepEqual(reduceNoise(noisy, SR, { profile: prof, strength: 0 }), noisy);
  // the wanted tone survives (within 1.5 dB at full strength)
  const y1 = reduceNoise(noisy, SR, { profile: prof, strength: 1 });
  const kept = db(component(y1, 440, SR, 2 * SR), component(noisy, 440, SR, 2 * SR));
  assert.ok(kept > -1.5, `tone level ${kept.toFixed(2)} dB`);
  // a region leaves the rest identical
  const part = reduceNoise(noisy, SR, { profile: prof, strength: 1, start: SR, end: 2 * SR });
  for (const i of [0, 1000, SR / 2, 3 * SR - 1]) assert.equal(part[i], noisy[i]);
  assert.ok(maxAbs(part.subarray(Math.round(1.1 * SR), Math.round(1.9 * SR)), y1.subarray(Math.round(1.1 * SR), Math.round(1.9 * SR))) < 5e-3);
  // without a selection the quietest frames stand in
  const auto = noiseProfile(noisy, 2048);
  const ya = reduceNoise(noisy, SR, { profile: auto, strength: 1 });
  assert.ok(snr(clean.subarray(SR), ya.subarray(SR)) - before > 4);
  assert.throws(() => noiseProfile(noisy, 2048, noisy.subarray(0, 1000)), /too short/);
});

/** A voice-like harmonic tone with vibrato and a little noise: realistic AR-predictable material. */
function voice(n, seed) {
  const r = rng(seed);
  let ph = 0;
  return Float32Array.from({ length: n }, (_, i) => {
    ph += (2 * Math.PI * 180 * Math.pow(2, (0.3 * Math.sin((2 * Math.PI * 5.5 * i) / SR)) / 12)) / SR;
    return 0.25 * (Math.sin(ph) + 0.5 * Math.sin(2 * ph) + 0.3 * Math.sin(3 * ph) + 0.2 * Math.sin(4 * ph)) + 0.002 * r.g();
  });
}

test('click repair finds and interpolates impulsive clicks, and leaves a clean signal bit-identical', () => {
  const n = SR * 2;
  const clean = voice(n, 3);
  const r = rng(9);
  const damaged = clean.slice();
  const spots = [];
  for (let k = 0; k < 24; k++) {
    const at = 3000 + Math.floor(((n - 6000) * (k + r.u() * 0.5)) / 24);
    const len = 1 + Math.floor(r.u() * 5); // 1..5 samples
    for (let j = 0; j < len; j++) damaged[at + j] += (r.u() > 0.5 ? 1 : -1) * (0.15 + 0.6 * r.u());
    spots.push([at, len]);
  }
  // false positives on the clean voice: none, and the output is the very same samples
  const none = repairClicks(clean, SR);
  assert.equal(none.repaired.length, 0);
  assert.deepEqual(none.samples, clean);
  const res = repairClicks(damaged, SR);
  // every click is covered by a repaired span
  for (const [at, len] of spots) {
    assert.ok(res.repaired.some((q) => q.start <= at && q.start + q.length >= at + len), `click at ${at} (${len}) not repaired`);
  }
  // error against the clean reference, over the damaged neighbourhoods: far smaller than before
  let before = 0; let after = 0;
  for (const [at, len] of spots) for (let i = at - 2; i < at + len + 2; i++) { before += (damaged[i] - clean[i]) ** 2; after += (res.samples[i] - clean[i]) ** 2; }
  const gain = 10 * Math.log10(before / after);
  assert.ok(gain > 25, `click error reduced by ${gain.toFixed(1)} dB`);
  // only the repaired spans changed
  let outside = 0;
  const inSpan = new Uint8Array(n);
  for (const q of res.repaired) for (let i = 0; i < q.length; i++) inSpan[q.start + i] = 1;
  for (let i = 0; i < n; i++) if (!inSpan[i]) outside = Math.max(outside, Math.abs(res.samples[i] - damaged[i]));
  assert.equal(outside, 0);
  assert.ok(res.repaired.reduce((a, q) => a + q.length, 0) < 24 * 14, 'repairs stay short');
  // bursts longer than maxMs are left alone (a dropout or a note onset is not a click)
  const burst = clean.slice();
  for (let i = 20000; i < 20300; i++) burst[i] += 0.3 * (2 * r.u() - 1); // 300 samples of noise: not a click
  const long = repairClicks(burst, SR, { maxMs: 3 });
  assert.ok(long.skipped >= 1);
  // a region limits the search
  const only = repairClicks(damaged, SR, { start: 0, end: 20000 });
  assert.ok(only.repaired.every((q) => q.start < 20000));
  assert.ok(only.repaired.length < res.repaired.length);
});

test('restoration ops through applyEdit: lengths, notes, strength 0 identity, and validation', () => {
  const n = SR;
  const r = rng(2);
  const x = add(sine(n, 500, 0.3), Float32Array.from({ length: n }, () => 0.03 * r.g()));
  const clip = makeClip([x, x.slice()], SR);
  const att = applyEdit(clip, { op: 'spectral_attenuate', start: 0.2, end: 0.6, fLow: 400, fHigh: 600, db: 20 });
  assert.equal(clipLength(att.clip), n);
  assert.ok(component(att.clip.channels[0], 500, Math.round(0.3 * SR), Math.round(0.5 * SR)) < 0.3 / 8);
  assert.deepEqual(att.clip.channels[1].slice(0, 100), att.clip.channels[0].slice(0, 100));
  assert.throws(() => applyEdit(clip, { op: 'spectral_attenuate', fLow: 400, fHigh: 600 }), /time range/);
  assert.throws(() => applyEdit(clip, { op: 'spectral_attenuate', start: 0.1, end: 0.2, fLow: 600 }), /frequency/);
  const nr = applyEdit(clip, { op: 'denoise', noiseStart: 0, noiseEnd: 0.2, strength: 0 });
  assert.deepEqual(nr.clip.channels[0], x);
  const nr2 = applyEdit(clip, { op: 'denoise', noiseStart: 0, noiseEnd: 0.2, strength: 0.8 });
  assert.match(nr2.note, /noise/);
  const dc = applyEdit(clip, { op: 'declick' });
  assert.match(dc.note, /click/);
  assert.equal(clipLength(dc.clip), n);
});
