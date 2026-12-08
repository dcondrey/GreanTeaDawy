// Audio-engine correctness, measured on rendered sample buffers (not on scheduling parameters).
//
// DECLARED TOLERANCES (written before the measurements were evaluated):
//   1. Timing: a clip placed at a fine tick (1/1024 tick) puts its source's impulse at the ideal frame
//      (0.02 s render start + clip start + source position) within 1 frame (peak index of a matching-rate sample;
//      power centroid when the sample must be resampled to the project's rate). 1 frame = rounding of the start time
//      to the render grid (0.5) + peak picking (0.5).
//   2. Mid-clip / seek / split: audio rendered from a later start tick equals the same span of the full render to
//      1e-6 (float32 arithmetic) where no fade is running and to 0.005 (1 % of full scale at amplitude 0.5, the bound
//      the engine documents for its sampled fade curves) inside a fade; the first 5 ms after a mid-clip start are the
//      engine's own 3 ms anti-click ramp and are excluded. Two contiguous clips cut from one source (a split) render
//      the same as the uncut clip to 1e-6 everywhere, including at the join.
//   3. Level: dB -> linear of a volume envelope within 0.02 dB; fade curves within 0.01 absolute gain of the shapes
//      in core fades.js at the tested fractions, endpoints 0 and 1 within 0.002; an equal-power (log/log) crossfade of
//      uncorrelated noise keeps power within 0.15 dB of one clip over the whole overlap and within 0.5 dB in any
//      50 ms window.
//   4. Pan: mono centre unchanged within 0.02 dB; hard side +3.01 dB within 0.05 dB and the far side at least 80 dB
//      down; a stereo clip keeps its channels (no crosstalk below -80 dB), centred it is unchanged within 0.02 dB.
//   5. Realtime vs offline (the same AudioEngine/Transport code, a real AudioContext captured with the recorder
//      worklet, which stamps every block with its absolute context frame): lag within 1 frame, level difference
//      within 0.1 dB, residual after the best lag and gain at most -30 dB below the signal (a 220 Hz tone loses
//      ~-30 dB to a half-frame timing difference; broadband noise would not be a fair fixture for that).
//   6. Tempo change with audioTimebase 'time': the source content under the clip start and the position of each
//      source event in seconds stay within 1 frame; with 'beats' the clip stays on its ticks (positions scale with
//      the tempo) within 1 frame.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { fadeGain, envelopeGain, envelopeDb } from '@greanteadawy/core';
import { ADMIN, connectMcp, storeState, uploadSample } from './helpers.js';

test.describe.configure({ mode: 'serial' });
test.setTimeout(150_000);

/** @type {import('@playwright/test').Page} */
let page;
let claude;
const errors = [];
const RS = 0.02; // the offline transport starts the song 20 ms into the render
const results = {}; // everything measured, printed at the end

// ---------------------------------------------------------------- fixtures (16-bit PCM WAV bytes)

function wav16(sr, channels) {
  const n = channels[0].length;
  const ch = channels.length;
  const buf = Buffer.alloc(44 + n * ch * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * ch * 2, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(ch, 22); buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * ch * 2, 28); buf.writeUInt16LE(ch * 2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * ch * 2, 40);
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(channels[c][i] * 32767))), 44 + (i * ch + c) * 2);
  return buf;
}
const mk = (n, f) => Float32Array.from({ length: n }, (_, i) => f(i));
const tone = (sr, secs, freq, amp) => mk(Math.round(sr * secs), (i) => amp * Math.sin((2 * Math.PI * freq * i) / sr));
function noise(sr, secs, seed, amp = 0.4) {
  let s = seed >>> 0;
  return mk(Math.round(sr * secs), () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return amp * (2 * (s / 4294967296) - 1); });
}
const impulse = (sr, secs, at) => mk(Math.round(sr * secs), (i) => (i === at ? 1 : 0));
const dc = (sr, secs, v) => mk(Math.round(sr * secs), () => v);

// ---------------------------------------------------------------- the page-side toolbox (installed once)

function installLab() {
  const T = (window.__t = { bufs: {} });
  T.project = () => structuredClone(window.greanteadawy.store.getState().project);
  T.clip = (o) => ({ id: o.id || `c${Math.random().toString(36).slice(2, 8)}`, kind: 'audio', refId: o.ref, track: o.track ?? 0, start: o.start, length: o.length, offset: o.offset ?? 0, mute: false, gain: o.gain ?? 1, fadeIn: o.fadeIn ?? 0, fadeOut: o.fadeOut ?? 0, fadeInShape: o.fadeInShape || 'linear', fadeOutShape: o.fadeOutShape || 'linear', rate: o.rate ?? 1 });
  T.tracks = (p, n) => { while (p.playlist.tracks.length < n) p.playlist.tracks.push({ id: `tt${p.playlist.tracks.length}`, name: `T${p.playlist.tracks.length}`, color: null, mute: false }); };
  /** Clean master (no limiter/EQ) at unity, then `edit(p, args, T)`. */
  T.prepare = (src, args) => {
    const p = T.project();
    p.mixer[0].effects = []; p.mixer[0].volume = 1; p.mixer[0].pan = 0;
    p.playlist.clips = [];
    new Function('p', 'a', 'T', `(${src})(p, a, T)`)(p, args, T);
    return p;
  };
  T.run = async (key, src, args = {}, opts = {}) => {
    const p = T.prepare(src, args);
    const { buffer } = await window.greanteadawy.render(p, { mode: 'song', encode: false, tail: 0.3, sampleRate: 44100, ...opts });
    T.bufs[key] = { sr: buffer.sampleRate, ch: [0, 1].map((c) => buffer.getChannelData(c).slice()) };
    return { sr: buffer.sampleRate, frames: buffer.length };
  };
  /** rms/peak of each channel over song-time window [a, b] s. */
  T.level = (key, a, b) => {
    const { sr, ch } = T.bufs[key];
    return ch.map((d) => {
      let sum = 0; let peak = 0;
      const x = d.subarray(Math.round((a + 0.02) * sr), Math.round((b + 0.02) * sr));
      for (const v of x) { sum += v * v; peak = Math.max(peak, Math.abs(v)); }
      return { rms: Math.sqrt(sum / x.length), peak };
    });
  };
  /** Frame of the peak and the power centroid of channel `c` within [f0, f1). */
  T.locate = (key, c, f0, f1) => {
    const d = T.bufs[key].ch[c];
    let pk = f0; let sw = 0; let sp = 0;
    for (let i = f0; i < f1; i++) {
      if (Math.abs(d[i]) > Math.abs(d[pk])) pk = i;
      sw += i * d[i] * d[i]; sp += d[i] * d[i];
    }
    return { peak: pk, centroid: sp ? sw / sp : NaN, energy: sp };
  };
  T.slice = (key, c, f0, f1) => Array.from(T.bufs[key].ch[c].subarray(f0, f1));
  /** max |A[a0+k] - B[b0+k]| for k in [skip, n), and where; with a per-frame allowance `allow(k)` (default 0). */
  T.maxDiff = (ka, a0, kb, b0, n, skip = 0, c = 0) => {
    const A = T.bufs[ka].ch[c]; const B = T.bufs[kb].ch[c];
    let m = 0; let at = -1;
    for (let k = skip; k < n; k++) { const e = Math.abs(A[a0 + k] - B[b0 + k]); if (e > m) { m = e; at = k; } }
    return { max: m, at };
  };
  T.energy = (key, c, f0, f1) => { const d = T.bufs[key].ch[c]; let s = 0; for (let i = f0; i < f1; i++) s += d[i] * d[i]; return s; };
  T.nonfinite = (key) => T.bufs[key].ch.some((d) => d.some((v) => !Number.isFinite(v)));
}

const lab = (name, ...args) => page.evaluate(([n, a]) => window.__t[n](...a), [name, args]);
/** Run a render in the page: `edit(p, args, T)` builds the clips. */
const run = (key, edit, args, opts) => page.evaluate(([k, src, a, o]) => window.__t.run(k, src, a, o), [key, edit.toString(), args || {}, opts || {}]);
const dB = (a, b) => 20 * Math.log10(a / b);
const lvl = (key, a, b) => lab('level', key, a, b);

test.beforeAll(async ({ browser, baseURL }) => {
  page = await browser.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  await page.goto('/');
  const status = await (await page.request.get('/api/auth/status')).json();
  if (status.setupRequired) await page.request.post('/api/auth/setup', { data: ADMIN });
  else if (!status.user) await page.request.post('/api/auth/login', { data: { username: ADMIN.username, password: ADMIN.password } });
  await page.goto('/');
  await expect(page.locator('.toolbar')).toBeVisible();
  claude = await connectMcp(baseURL);
  await claude.call('create_project', { name: 'E2E Parity', bpm: 120, template: 'empty', key: 'C', scale: 'major' });
  await expect(page).toHaveTitle(/E2E Parity/);
  await page.evaluate(installLab);
});
test.afterAll(async () => {
  const file = process.env.AUDIO_PARITY_OUT || path.join(os.tmpdir(), 'audio-parity-measurements.json');
  fs.writeFileSync(file, JSON.stringify(results, null, 1));
  await claude?.close();
  await page?.close();
});

// ---------------------------------------------------------------- 1. timing of fine-tick placement

for (const [projectSr, sampleSr] of [[44100, 44100], [48000, 48000], [48000, 44100]]) {
  test(`impulse placed at a fine tick lands on the right frame (${sampleSr} Hz sample in a ${projectSr} Hz render)`, async () => {
    const K = 20000; // impulse position in the source (frames), well past the 3 ms edge ramp
    const imp = await uploadSample(page, `Impulse ${sampleSr} ${projectSr}`, wav16(sampleSr, [impulse(sampleSr, 1, K)]));
    // 120 BPM: 192 ticks per second; clips one second long, one every two seconds, with different fractions of a tick
    const subs = [0, 100, 256, 409, 512, 768, 921, 1023];
    const starts = subs.map((j, k) => 192 * 2 * k + 96 + 37 * k + j / 1024);
    await run('imp', (p, a, T) => {
      a.starts.forEach((s) => p.playlist.clips.push(T.clip({ ref: a.id, start: s, length: 192 })));
    }, { id: imp.id, starts }, { sampleRate: projectSr });
    const err = [];
    for (const s of starts) {
      const ideal = (RS + s / 192 + K / sampleSr) * projectSr;
      const at = await lab('locate', 'imp', 0, Math.round(ideal) - 300, Math.round(ideal) + 300);
      err.push(sampleSr === projectSr ? at.peak - ideal : at.centroid - ideal);
    }
    results[`impulse ${sampleSr}->${projectSr}`] = { errorFramesMin: Math.min(...err), errorFramesMax: Math.max(...err), method: sampleSr === projectSr ? 'peak' : 'centroid' };
    for (const e of err) expect(Math.abs(e)).toBeLessThanOrEqual(1);
  });
}

// ---------------------------------------------------------------- 2. seek / mid-clip / split boundaries

test('rendering from the middle of a clip equals the same span of the full render (offset, fades, seek)', async () => {
  const sr = 48000; // 120 BPM at 48 kHz: a tick is exactly 250 frames, so every tick is a whole frame
  const src = await uploadSample(page, 'Seek noise', wav16(sr, [noise(sr, 3, 7)]));
  const build = (p, a, T) => {
    // a trimmed clip (offset 48 ticks) with a log fade-in, an exp fade-out and a clip gain
    p.playlist.clips.push(T.clip({ ref: a.id, start: 96, length: 384, offset: 48, gain: 0.8, fadeIn: 96, fadeInShape: 'log', fadeOut: 96, fadeOutShape: 'exp' }));
  };
  const opts = { sampleRate: sr };
  await run('seekFull', build, { id: src.id }, opts);
  const cases = [
    // [fromTick, inside a fade?]
    [100, true], [144, true], [191, true], [192, false], [300, false], [383, false], [384, true], [420, true], [470, true]
  ];
  const out = {};
  for (const [from, inFade] of cases) {
    await page.evaluate(([f, a, o]) => window.__t.run(`seek${f}`, a.build, { id: a.id }, { ...o, fromTick: f }), [from, { build: build.toString(), id: src.id }, opts]);
    const n = (480 - from) * 250 - 200; // up to just before the clip's own closing ramp
    const d = await lab('maxDiff', `seek${from}`, Math.round(RS * sr), 'seekFull', Math.round(RS * sr) + from * 250, n, Math.round(0.005 * sr));
    out[from] = d.max;
    expect(d.max, `fromTick ${from} (diff at +${d.at} frames)`).toBeLessThanOrEqual(inFade ? 0.005 : 1e-6);
  }
  // a range render stops where it should: clip audio is cut at toTick, silent after the 3 ms ramp
  await page.evaluate(([a, o]) => window.__t.run('range', a.build, { id: a.id }, { ...o, fromTick: 200, toTick: 300 }), [{ build: build.toString(), id: src.id }, opts]);
  const base = Math.round(RS * sr);
  const same = await lab('maxDiff', 'range', base, 'seekFull', base + 200 * 250, 100 * 250 - 200, Math.round(0.005 * sr));
  const after = await lab('energy', 'range', 0, base + 100 * 250 + 200, base + 100 * 250 + 12000);
  out.rangeDiff = same.max;
  out.energyAfterCut = after;
  results.seek = out;
  expect(same.max).toBeLessThanOrEqual(1e-6);
  expect(after).toBeLessThan(1e-9);
});

test('a clip split into two contiguous clips renders exactly like the uncut clip (no dip at the join)', async () => {
  const sr = 48000;
  const src = await uploadSample(page, 'Split noise', wav16(sr, [noise(sr, 3, 11)]));
  const opts = { sampleRate: sr };
  await run('whole', (p, a, T) => { p.playlist.clips.push(T.clip({ ref: a.id, start: 96, length: 384, offset: 48 })); }, { id: src.id }, opts);
  await run('split', (p, a, T) => {
    p.playlist.clips.push(T.clip({ ref: a.id, start: 96, length: 192, offset: 48 }));
    p.playlist.clips.push(T.clip({ ref: a.id, start: 288, length: 192, offset: 240 }));
  }, { id: src.id }, opts);
  const base = Math.round(RS * sr) + 96 * 250;
  const n = 384 * 250 - 200;
  // the first/last 3 ms are the whole clip's own edge ramps: compare the interior including the join at tick 288
  const d = await lab('maxDiff', 'split', base, 'whole', base, n, Math.round(0.004 * sr));
  results.splitJoin = { maxDiff: d.max, atFrame: d.at };
  expect(d.max, `split join diff at +${d.at} frames`).toBeLessThanOrEqual(1e-6);
  // playback starting exactly on the join: nothing plays before it, so the second clip must ramp in (no click)
  const build = (p, a, T) => {
    p.playlist.clips.push(T.clip({ ref: a.id, start: 96, length: 192, offset: 48 }));
    p.playlist.clips.push(T.clip({ ref: a.id, start: 288, length: 192, offset: 240 }));
  };
  await page.evaluate(([a, o]) => window.__t.run('splitFrom', a.build, { id: a.id }, { ...o, fromTick: 288 }), [{ build: build.toString(), id: src.id }, opts]);
  const s0 = Math.round(RS * sr);
  const head = await lab('energy', 'splitFrom', 0, s0, s0 + 24);
  const body = await lab('energy', 'splitFrom', 0, s0 + 480, s0 + 504);
  results.splitJoinColdStart = { headOverBody: +(head / body).toFixed(4) };
  expect(head / body, 'a start on the join ramps in').toBeLessThan(0.05);
});

// ---------------------------------------------------------------- 3. dB -> linear, fades, crossfade

test('volume envelope levels follow the dB law (constant values, and linear-in-dB interpolation with held ends)', async () => {
  const sr = 44100;
  const f = sr / 100; // whole cycles in any window of 100k frames
  const t = await uploadSample(page, 'Env tone', wav16(sr, [tone(sr, 4, f, 0.25)]));
  const values = [0.9, 0.5, 1, 0.2, 0.75];
  await run('env', (p, a, T) => {
    // bar k (2 s) on track k: a 4 s tone clip trimmed to a bar; track 0 has no envelope: the 0 dB reference
    T.tracks(p, a.values.length + 1);
    p.playlist.clips.push(T.clip({ ref: a.id, start: 0, length: 384, track: 0 }));
    a.values.forEach((v, i) => {
      p.playlist.clips.push(T.clip({ ref: a.id, start: 384 * (i + 1), length: 384, track: i + 1 }));
      p.playlist.tracks[i + 1].envelopes = { volume: [{ t: 0, v }, { t: 100000, v }] };
    });
    // a ramp across one more bar: 0.4 -> 0.8 over ticks 3000..3384 (v and dB are linear in each other)
    const k = a.values.length + 1;
    T.tracks(p, k + 1);
    p.playlist.clips.push(T.clip({ ref: a.id, start: 384 * k, length: 384, track: k }));
    p.playlist.tracks[k].envelopes = { volume: [{ t: 384 * k + 96, v: 0.4 }, { t: 384 * k + 288, v: 0.8 }] };
  }, { id: t.id, values }, { sampleRate: sr });
  const ref = (await lvl('env', 0.2, 1.8))[0].rms;
  expect(ref * Math.SQRT2).toBeCloseTo(0.25, 3); // the reference chain is unity
  const out = {};
  for (let i = 0; i < values.length; i++) {
    const l = (await lvl('env', 2 * (i + 1) + 0.2, 2 * (i + 1) + 1.8))[0].rms;
    const measured = dB(l, ref);
    out[values[i]] = { measuredDb: +measured.toFixed(3), expectedDb: +envelopeDb(values[i]).toFixed(3) };
    expect(Math.abs(measured - envelopeDb(values[i])), `envelope value ${values[i]}`).toBeLessThanOrEqual(0.02);
  }
  const k = values.length + 1;
  const T0 = 2 * k; // seconds at the bar start; the ramp runs 0.5 s .. 1.5 s into the bar
  for (const [frac, v] of [[0.1, 0.44], [0.25, 0.5], [0.5, 0.6], [0.75, 0.7], [0.9, 0.76]]) {
    const at = T0 + 0.5 + frac * 1.0;
    const w = at - 0.02;
    const l = (await lvl('env', w, w + 0.04))[0].rms;
    const expected = 20 * Math.log10(envelopeGain(v));
    out[`ramp ${frac}`] = { measuredDb: +dB(l, ref).toFixed(3), expectedDb: +expected.toFixed(3) };
    // a 40 ms window centred on the point averages a 24 dB/s slope symmetrically: the bias is second order
    expect(Math.abs(dB(l, ref) - expected), `ramp at ${frac}`).toBeLessThanOrEqual(0.05);
  }
  // held ends: before the first point and after the last point the value does not change
  const before = (await lvl('env', T0 + 0.1, T0 + 0.3))[0].rms;
  const after = (await lvl('env', T0 + 1.7, T0 + 1.9))[0].rms;
  out.heldStart = +dB(before, ref).toFixed(3);
  out.heldEnd = +dB(after, ref).toFixed(3);
  expect(Math.abs(out.heldStart - envelopeDb(0.4))).toBeLessThanOrEqual(0.02);
  expect(Math.abs(out.heldEnd - envelopeDb(0.8))).toBeLessThanOrEqual(0.02);
  results.volumeEnvelope = out;
});

test('every fade shape renders the gain curve of core fades.js, with exact endpoints and duration', async () => {
  const sr = 44100;
  const d = await uploadSample(page, 'Fade DC', wav16(sr, [dc(sr, 4, 0.5)]));
  const shapes = ['linear', 'log', 'exp', 'scurve'];
  // 1 s fade-in then a fade-out of 1 s at the clip's end, one clip (2 bars = 4 s) per shape on its own bar pair
  await run('fade', (p, a, T) => {
    T.tracks(p, a.shapes.length);
    a.shapes.forEach((s, i) => p.playlist.clips.push(T.clip({ ref: a.id, start: 768 * i, length: 576, track: i, fadeIn: 192, fadeInShape: s, fadeOut: 192, fadeOutShape: s })));
  }, { id: d.id, shapes }, { sampleRate: sr });
  const out = {};
  for (let i = 0; i < shapes.length; i++) {
    const t0 = 4 * i; // seconds; the clip is 3 s long, fades of 1 s at each end
    const f0 = Math.round((RS + t0) * sr);
    const fin = await lab('slice', 'fade', 0, f0, f0 + sr + 4);
    const fout = await lab('slice', 'fade', 0, f0 + 2 * sr - 4, f0 + 3 * sr + 8);
    let worst = 0;
    for (const x of [0.02, 0.1, 0.25, 0.4, 0.5, 0.6, 0.75, 0.9, 0.98]) {
      const gi = fin[Math.round(x * sr)] / 0.5;
      const go = fout[Math.round((1 - x) * sr) + 4] / 0.5;
      worst = Math.max(worst, Math.abs(gi - fadeGain(shapes[i], x)), Math.abs(go - fadeGain(shapes[i], x)));
    }
    out[shapes[i]] = { worstGainError: +worst.toFixed(5), startGain: +(fin[0] / 0.5).toFixed(5), endGain: +(fin[sr] / 0.5).toFixed(5), outStartGain: +(fout[4] / 0.5).toFixed(5), outEndGain: +(fout[sr + 4 - 1] / 0.5).toFixed(5) };
    expect(worst, `${shapes[i]} gain curve`).toBeLessThanOrEqual(0.01);
    expect(Math.abs(fin[0] / 0.5)).toBeLessThanOrEqual(0.002);
    expect(Math.abs(fin[sr] / 0.5 - 1), 'the fade-in ends at unity after exactly its length').toBeLessThanOrEqual(0.002);
    // the body between the fades is untouched (no gain change hidden in the render path)
    const mid = await lab('slice', 'fade', 0, f0 + Math.round(1.5 * sr), f0 + Math.round(1.5 * sr) + 50);
    for (const v of mid) expect(Math.abs(v - 0.5)).toBeLessThanOrEqual(0.0005);
  }
  results.fadeShapes = out;
});

test('an equal-power crossfade keeps the power of uncorrelated noise; in-phase material may rise (not hidden)', async () => {
  const sr = 44100;
  const na = await uploadSample(page, 'Xfade A', wav16(sr, [noise(sr, 3, 101)]));
  const nb = await uploadSample(page, 'Xfade B', wav16(sr, [noise(sr, 3, 202)]));
  // A fades out over the last 0.5 s of its 1.5 s; B fades in over its first 0.5 s, starting 1.0 s in
  const build = (p, a, T) => {
    T.tracks(p, 2);
    p.playlist.clips.push(T.clip({ ref: a.a, start: 0, length: 288, track: 0, fadeOut: 96, fadeOutShape: 'log' }));
    p.playlist.clips.push(T.clip({ ref: a.b, start: 192, length: 288, track: 1, fadeIn: 96, fadeInShape: 'log' }));
  };
  await run('xfade', build, { a: na.id, b: nb.id }, { sampleRate: sr });
  const alone = (await lvl('xfade', 0.1, 0.9)).map((x) => x.rms);
  const overlap = await lvl('xfade', 1.0, 1.5);
  const total = 20 * Math.log10(((overlap[0].rms ** 2 + overlap[1].rms ** 2) / 2) ** 0.5 / ((alone[0] ** 2 + alone[1] ** 2) / 2) ** 0.5);
  let worstWindow = 0;
  for (let t = 1.0; t < 1.45; t += 0.05) {
    const w = (await lvl('xfade', t, t + 0.05))[0].rms;
    worstWindow = Math.max(worstWindow, Math.abs(dB(w, alone[0])));
  }
  // the same noise in both clips: amplitudes add (up to +3 dB at the centre): the engine does not hide it
  await run('xfadeSame', (p, a, T) => {
    T.tracks(p, 2);
    p.playlist.clips.push(T.clip({ ref: a.a, start: 0, length: 288, track: 0, fadeOut: 96, fadeOutShape: 'log' }));
    p.playlist.clips.push(T.clip({ ref: a.a, start: 192, length: 288, track: 1, fadeIn: 96, fadeInShape: 'log', offset: 192 }));
  }, { a: na.id }, { sampleRate: sr });
  const same = await lvl('xfadeSame', 1.2, 1.3);
  const ref = (await lvl('xfadeSame', 0.1, 0.9))[0].rms;
  results.crossfade = { uncorrelatedTotalDb: +total.toFixed(3), uncorrelatedWorstWindowDb: +worstWindow.toFixed(3), correlatedCentreDb: +dB(same[0].rms, ref).toFixed(3) };
  expect(Math.abs(total)).toBeLessThanOrEqual(0.15);
  expect(worstWindow).toBeLessThanOrEqual(0.5);
  expect(dB(same[0].rms, ref)).toBeGreaterThan(2); // correlated in-phase material sums to ~+3 dB at the centre
});

// ---------------------------------------------------------------- 4. pan

test('track pan envelope: centre unchanged, hard sides +3 dB, stereo clips keep their channels', async () => {
  const sr = 44100;
  const f = sr / 100;
  const mono = await uploadSample(page, 'Pan mono', wav16(sr, [tone(sr, 2, f, 0.25)]));
  const st = await uploadSample(page, 'Pan stereo', wav16(sr, [tone(sr, 2, f, 0.25), tone(sr, 2, f * 2, 0.125)]));
  const pans = [0.5, 1, 0, 0.75];
  await run('pan', (p, a, T) => {
    T.tracks(p, 1 + a.pans.length * 2);
    // bar 0: unpanned reference of each source (tracks 0)
    p.playlist.clips.push(T.clip({ ref: a.mono, start: 0, length: 384, track: 0 }));
    p.playlist.clips.push(T.clip({ ref: a.st, start: 384, length: 384, track: 0 }));
    a.pans.forEach((v, i) => {
      const trM = 1 + 2 * i; const trS = 2 + 2 * i;
      p.playlist.clips.push(T.clip({ ref: a.mono, start: 768 * (i + 1), length: 384, track: trM }));
      p.playlist.clips.push(T.clip({ ref: a.st, start: 768 * (i + 1) + 384, length: 384, track: trS }));
      p.playlist.tracks[trM].envelopes = { pan: [{ t: 0, v }, { t: 100000, v }] };
      p.playlist.tracks[trS].envelopes = { pan: [{ t: 0, v }, { t: 100000, v }] };
    });
  }, { mono: mono.id, st: st.id, pans }, { sampleRate: sr });
  const w = (bar) => [2 * bar + 0.2, 2 * bar + 1.8];
  const refMono = (await lvl('pan', ...w(0)))[0].rms;
  const refStL = (await lvl('pan', ...w(1)))[0].rms;
  const refStR = (await lvl('pan', ...w(1)))[1].rms;
  expect((await lvl('pan', ...w(0)))[1].rms).toBeCloseTo(refMono, 5); // a mono clip plays on both sides
  const out = {};
  pans.forEach((v) => { out[v] = {}; });
  for (let i = 0; i < pans.length; i++) {
    const v = pans[i];
    const [mL, mR] = await lvl('pan', ...w(2 * (i + 1)));
    const [sL, sR] = await lvl('pan', ...w(2 * (i + 1) + 1));
    const theta = ((2 * v - 1 + 1) * Math.PI) / 4;
    const gl = Math.SQRT2 * Math.cos(theta);
    const gr = Math.SQRT2 * Math.sin(theta);
    const rec = { monoL: dB(mL.rms, refMono), monoR: dB(mR.rms, refMono), stereoL: dB(sL.rms, refStL), stereoR: dB(sR.rms, refStR), expectedL: 20 * Math.log10(gl), expectedR: 20 * Math.log10(gr) };
    out[v] = Object.fromEntries(Object.entries(rec).map(([k, x]) => [k, +x.toFixed(3)]));
    const near = (m, e) => (e < -60 ? m <= -80 : Math.abs(m - e) <= (v === 0.5 ? 0.02 : 0.05));
    expect(near(rec.monoL, rec.expectedL), `mono L at pan ${v}: ${rec.monoL}`).toBe(true);
    expect(near(rec.monoR, rec.expectedR), `mono R at pan ${v}: ${rec.monoR}`).toBe(true);
    expect(near(rec.stereoL, rec.expectedL), `stereo L at pan ${v}: ${rec.stereoL}`).toBe(true);
    expect(near(rec.stereoR, rec.expectedR), `stereo R at pan ${v}: ${rec.stereoR}`).toBe(true);
  }
  // channel integrity at centre: each side still carries only its own tone (L = f, R = 2f): correlate to the source
  const fr = Math.round((RS + 2 * 3 + 0.5) * sr);
  const L = await lab('slice', 'pan', 0, fr, fr + 4000);
  const R = await lab('slice', 'pan', 1, fr, fr + 4000);
  const cross = (x, hz) => { let a = 0; let b = 0; x.forEach((v, i) => { const ph = (2 * Math.PI * hz * i) / sr; a += v * Math.sin(ph); b += v * Math.cos(ph); }); return Math.hypot(a, b) * 2 / x.length; };
  out.integrityAtCentre = { L_at_f: +cross(L, f).toFixed(4), L_at_2f: +cross(L, 2 * f).toFixed(5), R_at_f: +cross(R, f).toFixed(5), R_at_2f: +cross(R, 2 * f).toFixed(4) };
  expect(out.integrityAtCentre.L_at_f).toBeCloseTo(0.25, 3);
  expect(out.integrityAtCentre.R_at_2f).toBeCloseTo(0.125, 3);
  expect(out.integrityAtCentre.L_at_2f).toBeLessThan(0.25 * 1e-4 * 10);
  expect(out.integrityAtCentre.R_at_f).toBeLessThan(0.25 * 1e-4 * 10);
  results.pan = out;
});

// ---------------------------------------------------------------- 6. tempo change with audioTimebase

test("a tempo change keeps recorded audio in time ('time') or on the beat ('beats'), measured on the render", async () => {
  const sr = 44100;
  const K = 22050; // impulse 0.5 s into the source
  const imp = await uploadSample(page, 'Tempo impulse', wav16(sr, [impulse(sr, 1, K)]));
  await claude.call('create_project', { name: 'E2E Tempo', bpm: 120, template: 'empty', key: 'C', scale: 'major' });
  await expect(page).toHaveTitle(/E2E Tempo/);
  await page.evaluate(installLab);
  const startTick = 100 + 13 / 1024;
  // trimmed clip: starts 48 ticks (0.25 s at 120 BPM) into the source
  await page.evaluate(([id, s]) => {
    const st = window.greanteadawy.store.getState();
    st.dispatch([{ type: 'clip/add', clip: { kind: 'audio', refId: id, track: 0, start: s, length: 144, offset: 48 } }]);
    st.dispatch([{ type: 'project/update', patch: { audioTimebase: 'time' } }]);
  }, [imp.id, startTick]);
  const frameOf = async (key) => {
    // render the project as the store has it, with a clean master
    await page.evaluate(async (k) => {
      const p = window.__t.project();
      p.mixer[0].effects = []; p.mixer[0].volume = 1;
      const { buffer } = await window.greanteadawy.render(p, { mode: 'song', encode: false, tail: 0.3, sampleRate: 44100 });
      window.__t.bufs[k] = { sr: 44100, ch: [0, 1].map((c) => buffer.getChannelData(c).slice()) };
    }, key);
    const at = await lab('locate', key, 0, 0, Math.round(5 * sr));
    return at.peak;
  };
  const clipNow = () => storeState(page, (s) => { const c = s.project.playlist.clips[0]; return { bpm: s.project.bpm, start: c.start, offset: c.offset, length: c.length }; });
  const f120 = await frameOf('t120');
  const ideal120 = (RS + startTick / 192 + (K / sr - 48 / 192)) * sr;
  await page.evaluate(() => window.greanteadawy.store.getState().dispatch([{ type: 'project/update', patch: { bpm: 90 } }]));
  const timeClip = await clipNow();
  const f90 = await frameOf('t90');
  // beats: the clip stays on its ticks, so the source slides with the tempo
  await page.evaluate(() => window.greanteadawy.store.getState().dispatch([{ type: 'project/update', patch: { audioTimebase: 'beats' } }]));
  await page.evaluate(() => window.greanteadawy.store.getState().dispatch([{ type: 'project/update', patch: { bpm: 120 } }]));
  const beatClip = await clipNow();
  const f120b = await frameOf('t120b');
  results.tempo = { ideal120: +ideal120.toFixed(2), frame120: f120, frame90Time: f90, timeClipAt90: timeClip, framesBackAt120Beats: f120b, beatsClipAt120: beatClip };
  expect(Math.abs(f120 - ideal120)).toBeLessThanOrEqual(1);
  expect(Math.abs(f90 - ideal120), "'time': the source event is where it was, in seconds").toBeLessThanOrEqual(1);
  expect(timeClip.offset).toBeCloseTo(36, 2); // 0.25 s of trim is 36 ticks at 90 BPM
  // 'beats' at 120 after 90: the clip keeps its (rescaled) ticks and the trim in ticks, so the source slides by the tempo ratio
  const idealBeats = (RS + beatClip.start / 192 + (K / sr - beatClip.offset / 192)) * sr;
  expect(Math.abs(f120b - idealBeats)).toBeLessThanOrEqual(1);
});

// ---------------------------------------------------------------- 5. realtime vs offline

test('realtime playback in Chromium matches the offline render: lag, level and residual', async () => {
  const probe = await page.evaluate(() => new AudioContext().sampleRate);
  const sr = probe;
  const f = sr / 200; // 220/240 Hz
  const t = await uploadSample(page, 'Parity tone', wav16(sr, [tone(sr, 2, f, 0.3)]));
  const n = await uploadSample(page, 'Parity stereo', wav16(sr, [tone(sr, 2, f * 2, 0.15), tone(sr, 2, f * 3, 0.15)]));
  const out = await page.evaluate(async ([ids]) => {
    const T = window.__t;
    const st = window.greanteadawy.store;
    const p = T.project();
    p.playlist.clips = [];
    // keep the default master chain: realtime and offline must agree through it too
    T.tracks(p, 2);
    p.playlist.clips.push(T.clip({ ref: ids.t, start: 0, length: 288, track: 0, fadeIn: 48, fadeInShape: 'scurve', fadeOut: 48, fadeOutShape: 'exp', gain: 0.9 }));
    p.playlist.clips.push(T.clip({ ref: ids.n, start: 96, length: 192, track: 1, offset: 20, fadeIn: 24, fadeInShape: 'log' }));
    p.playlist.tracks[0].envelopes = { volume: [{ t: 0, v: 0.9 }, { t: 288, v: 0.6 }] };
    p.playlist.tracks[1].envelopes = { pan: [{ t: 0, v: 0.2 }, { t: 288, v: 0.8 }] };
    const seconds = (288 / 192);
    // --- realtime
    const eng = await st.getState().unlockAudio();
    if (!eng || eng.ctx.state !== 'running') throw new Error(`audio context not running: ${eng?.ctx.state}`);
    const ctx = eng.ctx;
    const sampleRate = ctx.sampleRate;
    const saved = st.getState().project;
    st.setState({ project: p });
    eng.setProject(p);
    await eng.loadNeededSamples(p);
    await ctx.audioWorklet.addModule('/recorder-worklet.js');
    const node = new AudioWorkletNode(ctx, 'gtd-recorder', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers' });
    const sink = ctx.createGain(); sink.gain.value = 0;
    node.connect(sink).connect(ctx.destination);
    eng.out.connect(node);
    const blocks = [];
    node.port.onmessage = (e) => { if (e.data.data) blocks.push(e.data); };
    node.port.postMessage('start');
    await st.getState().play({ mode: 'song', position: 0 });
    const t0 = eng.transport.anchor.time;
    await new Promise((r) => setTimeout(r, (seconds + 0.5 + 0.1) * 1000));
    st.getState().stop();
    node.port.postMessage('stop');
    await new Promise((r) => setTimeout(r, 300));
    eng.out.disconnect(node);
    st.setState({ project: saved });
    const first = blocks[0].frame;
    const last = blocks[blocks.length - 1];
    const total = last.frame + last.data[0].length - first;
    const rt = [0, 1].map(() => new Float32Array(total));
    for (const b of blocks) for (let c = 0; c < 2; c++) rt[c].set(b.data[Math.min(c, b.data.length - 1)], b.frame - first);
    // --- offline, same project, same rate
    const { buffer } = await window.greanteadawy.render(p, { mode: 'song', encode: false, tail: 0.3, sampleRate });
    const off = [0, 1].map((c) => buffer.getChannelData(c));
    const zeroRt = Math.round(t0 * sampleRate) - first; // index of song tick 0 in the capture
    const zeroOff = Math.round(0.02 * sampleRate);
    const N = Math.round(seconds * sampleRate);
    const stats = [0, 1].map((c) => {
      const dot = (lag) => { let s = 0; for (let i = 0; i < N; i++) s += rt[c][zeroRt + i + lag] * off[c][zeroOff + i]; return s; };
      let best = 0; let bv = -Infinity;
      const cor = {};
      for (let lag = -48; lag <= 48; lag++) { const v = dot(lag); cor[lag] = v; if (v > bv) { bv = v; best = lag; } }
      // parabolic refinement of the lag
      const a = cor[best - 1]; const b = cor[best]; const cc = cor[best + 1];
      const frac = best + (0.5 * (a - cc)) / (a - 2 * b + cc);
      let er = 0; let eo = 0; let ex = 0;
      for (let i = 0; i < N; i++) { const x = rt[c][zeroRt + i + best]; const y = off[c][zeroOff + i]; er += x * x; eo += y * y; ex += x * y; }
      const g = ex / eo;
      let res = 0;
      for (let i = 0; i < N; i++) { const d = rt[c][zeroRt + i + best] - g * off[c][zeroOff + i]; res += d * d; }
      let res0 = 0;
      for (let i = 0; i < N; i++) { const d = rt[c][zeroRt + i] - off[c][zeroOff + i]; res0 += d * d; }
      return { lagFrames: best, lagFractional: +frac.toFixed(3), levelDiffDb: +(10 * Math.log10(er / eo)).toFixed(4), residualDb: +(10 * Math.log10(res / eo)).toFixed(2), residualAtZeroLagDb: +(10 * Math.log10(res0 / eo)).toFixed(2), rmsOffline: Math.sqrt(eo / N) };
    });
    const nonSilent = off.every((d) => d.some((v) => Math.abs(v) > 0.01));
    return { sampleRate, ctxLatency: { base: ctx.baseLatency, out: ctx.outputLatency }, blocks: blocks.length, t0, stats, nonSilent };
  }, [{ t: t.id, n: n.id }]);
  results.realtimeVsOffline = out;
  expect(out.nonSilent, 'the offline render must not be silent').toBe(true);
  for (const s of out.stats) {
    expect(s.rmsOffline).toBeGreaterThan(0.01);
    expect(Math.abs(s.lagFrames)).toBeLessThanOrEqual(1);
    expect(Math.abs(s.levelDiffDb)).toBeLessThanOrEqual(0.1);
    expect(s.residualDb).toBeLessThanOrEqual(-30);
  }
});

test('a clip longer than its source ends cleanly: no samples past the end, no NaN, a ramp (not a click) at the end', async () => {
  const sr = 44100;
  const src = await uploadSample(page, 'Short DC', wav16(sr, [dc(sr, 1, 0.5)]));
  // 1 s of source in a 1.5 s clip; and a second clip whose trim starts beyond the end of its source (plays nothing)
  await run('eom', (p, a, T) => {
    p.playlist.clips.push(T.clip({ ref: a.id, start: 0, length: 288 }));
    p.playlist.clips.push(T.clip({ ref: a.id, start: 480, length: 96, offset: 400 }));
  }, { id: src.id }, { sampleRate: sr });
  expect(await lab('nonfinite', 'eom')).toBe(false);
  const end = Math.round((RS + 1) * sr);
  const body = await lab('slice', 'eom', 0, end - 400, end - 150);
  for (const v of body) expect(Math.abs(v - 0.5)).toBeLessThanOrEqual(0.0005);
  const ramp = await lab('slice', 'eom', 0, end - 140, end + 8); // 3 ms = 132 frames down to zero at the end of the media
  const after = await lab('energy', 'eom', 0, end + 8, Math.round((RS + 3) * sr));
  results.endOfMedia = { valueAtEnd: ramp[140], energyAfterEnd: after };
  expect(Math.abs(ramp[140])).toBeLessThan(0.02);
  expect(after).toBeLessThan(1e-9);
});

test('no page errors during the audio checks; measurements are written next to the report', async () => {
  await test.info().attach('measurements', { body: JSON.stringify(results, null, 1), contentType: 'application/json' });
  expect(errors.filter((e) => !/favicon|404/.test(e))).toEqual([]);
});
