// Times the heavy DSP operations on synthetic audio. `node scripts/bench-dsp.mjs [path/to/core/src/index.js]`
// (default: this checkout) — point it at another checkout's core to compare implementations.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const target = process.argv[2] ? pathToFileURL(resolve(process.argv[2])).href : new URL('../packages/core/src/index.js', import.meta.url).href;
const core = await import(target);
const SR = 44100;

function voice(sec) {
  const n = Math.round(sec * SR);
  const out = new Float32Array(n);
  let ph = 0;
  let s = 1;
  for (let i = 0; i < n; i++) {
    const note = [57, 60, 64, 62, 59][Math.floor(i / (SR * 0.7)) % 5] + 0.3 * Math.sin(i / 9000);
    ph += (2 * Math.PI * 440 * 2 ** ((note - 69) / 12)) / SR;
    let v = 0;
    for (let h = 1; h <= 8; h++) v += Math.sin(h * ph) / h;
    s = (s * 1664525 + 1013904223) >>> 0;
    out[i] = 0.3 * v + 0.01 * (s / 4294967296 - 0.5);
  }
  return out;
}

const mono = voice(180);
const stereo = core.makeClip([mono, mono.map((v, i) => 0.7 * v + 0.001 * Math.sin(i))], SR);
const clip = core.makeClip([mono], SR);

const ops = {
  'autotune 3 min vocal': () => core.autotune(clip, { key: 'C', scale: 'major' }),
  'pitch shift 3 min vocal +3': () => core.applyEdit(clip, { op: 'pitch_shift', semitones: 3 }),
  'time stretch 3 min stereo x0.8': () => core.applyEdit(stereo, { op: 'stretch', rate: 0.8 }),
  'denoise 3 min stereo': () => core.applyEdit(stereo, { op: 'denoise', strength: 0.6 }),
  'declick 3 min stereo': () => core.applyEdit(stereo, { op: 'declick' }),
  'spectral attenuate 3 min': () => core.applyEdit(clip, { op: 'spectral_attenuate', start: 0, end: 180, fLow: 2000, fHigh: 4000 }),
  'analyze 3 min stereo': () => core.analyzeAudio(stereo),
  'level meter 3 min stereo': () => { const m = core.createLevelMeter(SR, { truePeak: true }); for (let i = 0; i < mono.length; i += 65536) m.push([stereo.channels[0].subarray(i, i + 65536), stereo.channels[1].subarray(i, i + 65536)]); return m.result(); },
  'resample 3 min stereo x1.5': () => core.resampleChannels(stereo.channels, mono.length * 1.5),
  'resample 3 min stereo x0.7': () => core.resampleChannels(stereo.channels, mono.length * 0.7)
};

const only = process.env.BENCH;
for (const [name, fn] of Object.entries(ops)) {
  if (only && !name.includes(only)) continue;
  fn(); // warm up
  const times = [];
  for (let i = 0; i < 3; i++) { const t = performance.now(); fn(); times.push(performance.now() - t); }
  times.sort((a, b) => a - b);
  console.log(`${name.padEnd(34)} ${times[1].toFixed(0).padStart(7)} ms (median of 3)`);
}
