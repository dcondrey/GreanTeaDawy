// Reference cases for the DSP kernels that run in WebAssembly (packages/dsp). Their outputs were recorded from the
// former JavaScript implementation (goldens.json.gz, written by `node packages/core/test/dsp/record.mjs`), so the Rust
// port is checked against the behaviour it replaced. Every signal is generated from a fixed seed.
// Cases take the core module so the same definitions can be recorded from another checkout (record.mjs).

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 - 0.5; };
}

const SR = 44100;

function noise(n, amp, seed) { const r = rng(seed); return Float32Array.from({ length: n }, () => amp * 2 * r()); }

function tone(n, hz, amp = 0.5, sr = SR) { return Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / sr)); }

function mix(...xs) { const out = new Float32Array(xs[0].length); for (const x of xs) for (let i = 0; i < out.length; i++) out[i] += x[i]; return out; }

// a sung-like line: harmonic tone gliding between notes with vibrato
function voice(n, notes, sr = SR, seed = 7) {
  const r = rng(seed);
  const out = new Float32Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const seg = notes[Math.min(notes.length - 1, Math.floor((i / n) * notes.length))];
    const hz = 440 * 2 ** ((seg - 69) / 12) * (1 + 0.006 * Math.sin((2 * Math.PI * 5.5 * i) / sr));
    ph += (2 * Math.PI * hz) / sr;
    let v = 0;
    for (let h = 1; h <= 8; h++) v += Math.sin(h * ph) / h;
    out[i] = 0.3 * v + 0.002 * r();
  }
  return out;
}

// a 120 bpm kick + hat pattern (onsets, tempo)
function drums(sec, sr = SR, seed = 40) {
  const r = rng(seed);
  const n = Math.round(sec * sr);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = (i % (sr / 2)) / sr;
    const h = (i % (sr / 4)) / sr;
    out[i] = 0.8 * Math.exp(-t * 18) * Math.sin(2 * Math.PI * 55 * t * (1 + 2 * Math.exp(-t * 40))) + 0.25 * Math.exp(-h * 60) * 2 * r();
  }
  return out;
}

function square(n, hz, amp, sr = SR) { return Float32Array.from({ length: n }, (_, i) => ((i * hz) / sr) % 1 < 0.5 ? amp : -amp); }

function withClicks(x, at) { const y = x.slice(); for (const [p, v] of at) { y[p] += v; y[p + 1] -= v * 0.6; } return y; }

export const makeCases = ({
  stftProcess, spectralAttenuate, noiseProfile, reduceNoise, repairClicks, makeClip, applyEdit,
  trackPitch, psola, timeStretch, pitchShiftClip, analyzeMelody, autotune, analyzeAudio, createLevelMeter, fft,
  resampleChannels, envelopeTimes, findNotes, correctionCurve, snapNotes, holdEdges, correctedPitch, noteCenter
}) => ({
  'stft identity 2048': () => stftProcess(mix(tone(10000, 440), noise(10000, 0.1, 1)), 2048),
  'stft identity 256 short': () => stftProcess(noise(300, 0.3, 2), 256),
  'stft identity length 1': () => stftProcess(Float32Array.of(0.25), 512),
  'fft 1024': () => { const re = Float64Array.from(noise(1024, 1, 4)); const im = new Float64Array(1024); fft(re, im); return { re, im }; },
  'spectral attenuate': () => spectralAttenuate(mix(tone(30000, 3000), tone(30000, 200), noise(30000, 0.05, 5)), SR, { start: 8000, end: 20000, fLow: 2500, fHigh: 3500, db: 30 }),
  'spectral attenuate small': () => spectralAttenuate(noise(6000, 0.3, 6), 22050, { start: 100, end: 900, fLow: 0, fHigh: 11025, db: 12, size: 512, softMs: 2 }),
  'noise profile selection': () => noiseProfile(null, 2048, noise(8192, 0.05, 8)),
  'noise profile auto': () => noiseProfile(mix(tone(40000, 330, 0.4), noise(40000, 0.02, 9)).map((v, i) => (i < 12000 ? v * 0.01 : v)), 1024),
  'reduce noise': () => {
    const x = mix(tone(40000, 440, 0.3), noise(40000, 0.05, 10));
    const profile = noiseProfile(null, 2048, noise(8192, 0.05, 11));
    return reduceNoise(x, SR, { profile, strength: 0.8, start: 5000, end: 30000 });
  },
  'repair clicks': () => repairClicks(withClicks(mix(tone(20000, 500, 0.3), tone(20000, 1300, 0.1), noise(20000, 0.002, 12)), [[3000, 0.6], [9001, -0.5], [15000, 0.4]]), SR),
  'repair clicks clean': () => repairClicks(tone(8000, 700, 0.3), SR, { sensitivity: 1 }),
  'track pitch': () => trackPitch(voice(44100, [60, 64, 67, 72]), SR),
  'track pitch silence': () => trackPitch(new Float32Array(5000), SR),
  'time stretch slower': () => timeStretch([voice(30000, [62, 65])], SR, 0.75),
  'time stretch faster stereo': () => timeStretch([mix(tone(30000, 220), noise(30000, 0.05, 13)), noise(30000, 0.2, 14)], SR, 1.6),
  'psola': () => {
    const x = voice(30000, [57, 60]);
    const track = trackPitch(x, SR);
    const shifts = Float64Array.from({ length: track.hz.length }, (_, i) => (i % 40 < 20 ? 1.5 : -0.75));
    return psola([x], SR, track, shifts);
  },
  'pitch shift voice': () => pitchShiftClip(makeClip([voice(40000, [64, 67])], SR), 2000, 36000, 3),
  'pitch shift mix': () => pitchShiftClip(makeClip([mix(tone(30000, 261.6), tone(30000, 329.6), tone(30000, 392)), noise(30000, 0.1, 15)], SR), 0, 30000, -2),
  'analyze melody': () => analyzeMelody(makeClip([voice(60000, [60, 61.7, 64.2, 65])], SR), { key: 'C', scale: 'major' }),
  'autotune': () => autotune(makeClip([voice(60000, [60, 61.7, 64.2, 65])], SR), { key: 'C', scale: 'major', amount: 1, speedMs: 20 }),
  'edit stretch': () => applyEdit(makeClip([voice(20000, [69])], SR), { op: 'stretch', start: 0.02, end: 0.35, rate: 1.3 }),
  'edit denoise': () => applyEdit(makeClip([mix(tone(20000, 300, 0.3), noise(20000, 0.04, 16))], SR), { op: 'denoise', strength: 0.5 }),
  'analyze audio': () => analyzeAudio({ channels: [mix(voice(88200, [60, 64]), noise(88200, 0.01, 17)), mix(tone(88200, 110, 0.3), noise(88200, 0.01, 18))], sampleRate: SR }),
  'analyze audio mono short': () => analyzeAudio({ channels: [noise(3000, 0.2, 19)], sampleRate: 48000 }),
  'level meter': () => {
    const m = createLevelMeter(SR, { truePeak: true });
    const l = mix(voice(132300, [55, 59, 62]), noise(132300, 0.02, 20));
    const r = mix(tone(132300, 82.4, 0.4), noise(132300, 0.02, 21));
    for (let i = 0; i < l.length; i += 8192) m.push([l.subarray(i, i + 8192), r.subarray(i, i + 8192)]);
    return m.result();
  },
  'resample up stereo': () => resampleChannels([voice(9000, [60, 67]), noise(9000, 0.2, 41)], 9000 * 1.5 + 0.4),
  'resample up 4x': () => resampleChannels([mix(tone(3000, 2000), noise(3000, 0.05, 42))], 12000),
  'resample down': () => resampleChannels([mix(tone(20000, 300), tone(20000, 15000, 0.2), noise(20000, 0.05, 43))], 12000),
  'resample down steep stereo': () => resampleChannels([noise(20000, 0.3, 44), tone(20000, 900)], 4000),
  'resample square overshoot up': () => resampleChannels([square(8000, 441, 0.99), square(8000, 220, 0.5)], 11000),
  'resample square overshoot down': () => resampleChannels([square(8000, 1000, 0.995)], 5000),
  'resample nan and tiny': () => [resampleChannels([Float32Array.of(0.1, NaN, 0.3, 0.2, -0.4, 0.5, 0, 0.1)], 5),
    resampleChannels([Float32Array.of(0.5)], 7), resampleChannels([Float32Array.of(0.5, -0.5)], 1), resampleChannels([tone(100, 500)], 100)],
  'analyze drum loop': () => analyzeAudio({ channels: [drums(8), drums(8, SR, 41)], sampleRate: SR }),
  'analyze drum loop 48k segments': () => analyzeAudio({ channels: [drums(6, 48000)], sampleRate: 48000 }, { segmentSeconds: 2, segmentLabel: '1 bar', maxTempoSeconds: 4 }),
  'analyze one-shot pitched': () => analyzeAudio({ channels: [Float32Array.from({ length: 35000 }, (_, i) => 0.7 * Math.exp(-i / 15000) * Math.sin((2 * Math.PI * 110 * i) / SR))], sampleRate: SR }),
  'analyze tonal loop key': () => analyzeAudio({ channels: [mix(voice(4 * SR, [57, 60, 64, 69, 64, 60]), tone(4 * SR, 110, 0.2))], sampleRate: SR }),
  'analyze lite': () => analyzeAudio({ channels: [mix(drums(3), tone(3 * SR, 440, 0.2)), drums(3, SR, 45)], sampleRate: SR }, { lite: true, segmentSeconds: 0.5 }),
  'analyze silence and invalid': () => [analyzeAudio({ channels: [new Float32Array(20000)], sampleRate: SR }),
    analyzeAudio({ channels: [Float32Array.from(tone(9000, 300), (v, i) => (i % 1000 === 5 ? NaN : i === 7 ? Infinity : v)), new Float32Array(9000)], sampleRate: SR }),
    analyzeAudio({ channels: [Float32Array.of(0.5, -0.2)], sampleRate: 8000 })],
  'level meter mono small chunks': () => {
    const m = createLevelMeter(48000, { spectrumHopSeconds: 0.1 });
    const x = mix(drums(2, 48000), noise(96000, 0.01, 46));
    x[500] = NaN;
    for (let i = 0; i < x.length; i += 3000) m.push([x.subarray(i, i + 3000)]);
    return m.result();
  },
  'envelope times': () => [envelopeTimes({ channels: [drums(0.5), drums(0.5, SR, 47)], sampleRate: SR }), envelopeTimes({ channels: [new Float32Array(100)], sampleRate: SR }),
    envelopeTimes({ channels: [Float32Array.from({ length: 30000 }, (_, i) => Math.min(1, i / 2000) * Math.exp(-i / 4000) * Math.sin(i / 7))], sampleRate: SR })],
  'notes and correction': () => {
    const x = voice(3 * SR, [57, 57.4, 60, 64, 63.6, 67, 65, 65]).map((v, i) => (i > 1.4 * SR && i < 1.5 * SR ? 0 : v));
    const track = trackPitch(x, SR);
    const notes = findNotes(track);
    const snapped = snapNotes(notes, 'A', 'minor');
    const shifts = correctionCurve(track, snapped, { amount: 0.7, speedMs: 30, flatten: 0.4 });
    return { notes, snapped, shifts, held: holdEdges(track).hz, corrected: correctedPitch(track, shifts), center: noteCenter(track, notes[0].start, notes[0].end, { slideIn: true }) };
  },
  'notes vibrato and leaps': () => {
    const sr = 22050;
    const n = 4 * sr;
    const r = rng(48);
    let ph = 0;
    const x = Float32Array.from({ length: n }, (_, i) => {
      const t = i / sr;
      const base = t < 1.5 ? 62 : t < 2.2 ? 69 + 0.8 * Math.sin(2 * Math.PI * 6 * t) : t < 3 ? 55 : 74 - 3 * (t - 3);
      ph += (2 * Math.PI * 440 * 2 ** ((base + (t < 1.5 ? 1.1 * Math.sin(2 * Math.PI * 4.5 * t) : 0) - 69) / 12)) / sr;
      return 0.3 * (Math.sin(ph) + 0.5 * Math.sin(2 * ph) + 0.25 * Math.sin(3 * ph)) + 0.003 * r();
    });
    const track = trackPitch(x, sr);
    return { notes: findNotes(track), loose: findNotes(track, { minSec: 0.03, splitSemis: 0.25, mergeSemis: 0.2 }) };
  },
  // other sample rates take other rounding branches (decimation factor, WSOLA steps, frame sizes)
  ...Object.fromEntries([16000, 22050, 48000, 96000].flatMap((sr) => [
    [`track pitch ${sr}`, () => trackPitch(voice(sr, [57, 64, 69], sr), sr)],
    [`time stretch ${sr}`, () => timeStretch([voice(Math.round(0.7 * sr), [60, 62], sr), noise(Math.round(0.7 * sr), 0.1, 30)], sr, 1.37)],
    [`pitch shift ${sr}`, () => pitchShiftClip(makeClip([voice(sr, [62, 65], sr)], sr), Math.round(0.05 * sr), Math.round(0.9 * sr), -4)],
    [`autotune ${sr}`, () => autotune(makeClip([voice(sr, [60, 61.6, 64.3], sr)], sr), { key: 'C', scale: 'major', amount: 0.8 })],
    [`declick ${sr}`, () => repairClicks(withClicks(tone(Math.round(0.5 * sr), 600, 0.3, sr), [[Math.round(0.2 * sr), 0.5]]), sr)]
  ]))
});
