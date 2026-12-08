// Voice conversion quality measurements (mandate E3). Usage:
//   node scripts/eval/voice-eval.mjs --source src.wav --converted out.wav --reference ref.wav --pitch-shift 0 \
//        --data-dir <DATA_DIR with the WeSpeaker model> [--source-start s --source-end s] [--out file.json]
// `source` is the audio that was converted (optionally cut to [start, end) seconds), `converted` the worker's output.
//
// Acceptance criteria, fixed before the first run (2026-12-07), for a conversion with pitchShift 0:
//   length      converted length equals the passage length exactly (samples)
//   sanity      all samples finite, peak <= 0.99, RMS between 0.3x and 3x the source's
//   F0          on frames voiced in both (YIN, packages/core/src/autotune.js): median |error| <= 100 cents,
//               and >= 80% of the source's voiced frames are voiced in the output
//   onsets      voiced-run starts of the source matched to the output's: >= 80% matched within 50 ms, median |delta| <= 25 ms
//   similarity  cosine(embedding(converted), embedding(reference)) exceeds cosine(embedding(source), embedding(reference))
//               by >= 0.05. The embedding is WeSpeaker (trained on SPEECH, VoxCeleb2): it is NOT singing-aware, so this
//               is a weak automatic proxy; listening tests are a separate, subjective measurement.
// With a pitchShift of n semitones the F0 target is multiplied by 2^(n/12).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { decodeWav, trackPitch, resampleChannels } from '../../packages/core/src/index.js';
import { rms } from './metrics.mjs';

const mono = (file, start = 0, end = Infinity) => {
  const w = decodeWav(new Uint8Array(fs.readFileSync(file)));
  const n = w.channels[0].length;
  const x = w.channels.length === 1 ? w.channels[0] : Float32Array.from({ length: n }, (_, i) => w.channels.reduce((s, c) => s + c[i], 0) / w.channels.length);
  return { x: x.subarray(Math.floor(start * w.sampleRate), Math.min(n, Math.ceil(end * w.sampleRate))), rate: w.sampleRate };
};
const median = (a) => { const s = [...a].sort((p, q) => p - q); return s.length ? s[s.length >> 1] : NaN; };
const quantile = (a, q) => { const s = [...a].sort((p, q2) => p - q2); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : NaN; };

/** Starts (seconds) of voiced runs at least `minFrames` long. */
function onsets(track, minFrames = 6) {
  const out = [];
  let run = 0;
  for (let f = 0; f < track.hz.length; f++) {
    if (track.hz[f] > 0) { if (++run === minFrames) out.push((f - minFrames + 1) * track.hop); } else run = 0;
  }
  return out;
}

export function compareVoices({ source, converted, pitchShift = 0 }) {
  const ts = trackPitch(source.x, source.rate);
  const tc = trackPitch(converted.x, converted.rate);
  const n = Math.min(ts.hz.length, tc.hz.length);
  const cents = [];
  let srcVoiced = 0;
  let both = 0;
  for (let f = 0; f < n; f++) {
    if (ts.hz[f] > 0) srcVoiced++;
    if (ts.hz[f] > 0 && tc.hz[f] > 0) { both++; cents.push(1200 * Math.log2(tc.hz[f] / (ts.hz[f] * 2 ** (pitchShift / 12)))); }
  }
  const abs = cents.map(Math.abs);
  const so = onsets(ts);
  const co = onsets(tc);
  const deltas = so.map((t) => { const near = co.reduce((b, c) => (Math.abs(c - t) < Math.abs(b - t) ? c : b), Infinity); return near === Infinity ? Infinity : near - t; });
  const matched = deltas.filter((d) => Math.abs(d) <= 0.05);
  return {
    f0: { medianAbsCents: median(abs), p90AbsCents: quantile(abs, 0.9), medianSignedCents: median(cents), voicedFramesSource: srcVoiced, voicedInBoth: both, keptVoicedShare: srcVoiced ? both / srcVoiced : NaN },
    onsets: { sourceOnsets: so.length, outputOnsets: co.length, matchedWithin50ms: matched.length, matchedShare: so.length ? matched.length / so.length : NaN, medianAbsDeltaMs: median(matched.map((d) => Math.abs(d) * 1000)) }
  };
}

export function embeddingSimilarity({ dataDir, signals }) {
  const require = createRequire(import.meta.url);
  const sherpa = require('sherpa-onnx-node');
  const model = path.join(dataDir, 'models', 'embedding', 'wespeaker_en_voxceleb_resnet34_LM.onnx');
  const ex = new sherpa.SpeakerEmbeddingExtractor({ model, numThreads: 2 });
  const emb = ({ x, rate }) => {
    const x16 = rate === 16000 ? x : resampleChannels([x], Math.round((x.length * 16000) / rate))[0];
    const st = ex.createStream();
    st.acceptWaveform({ sampleRate: 16000, samples: x16 });
    return ex.compute(st, false);
  };
  const cos = (a, b) => { let [d, na, nb] = [0, 0, 0]; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] ** 2; nb += b[i] ** 2; } return d / Math.sqrt(na * nb); };
  const [s, c, r] = [emb(signals.source), emb(signals.converted), emb(signals.reference)];
  return { cosSourceToReference: cos(s, r), cosConvertedToReference: cos(c, r), cosConvertedToSource: cos(c, s) };
}

export function judge({ lengthOk, sanity, cmp, similarity }) {
  const checks = {
    length: lengthOk,
    sanity: sanity.finite && sanity.peak <= 0.99 && sanity.rmsRatio >= 0.3 && sanity.rmsRatio <= 3,
    f0Error: cmp.f0.medianAbsCents <= 100,
    f0Voiced: cmp.f0.keptVoicedShare >= 0.8,
    onsetMatch: cmp.onsets.matchedShare >= 0.8,
    onsetDelta: cmp.onsets.medianAbsDeltaMs <= 25,
    ...(similarity && { similarity: similarity.cosConvertedToReference - similarity.cosSourceToReference >= 0.05 })
  };
  return { checks, pass: Object.values(checks).every(Boolean) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
  if (!arg('--source') || !arg('--converted')) { console.error('usage: --source a.wav --converted b.wav [--reference r.wav --data-dir D --pitch-shift N --source-start s --source-end s --out f.json]'); process.exit(2); }
  const source = mono(arg('--source'), Number(arg('--source-start', 0)), Number(arg('--source-end', Infinity)));
  const converted = mono(arg('--converted'));
  const sourceAtRate = source.rate === converted.rate ? source : { x: resampleChannels([source.x], Math.round((source.x.length * converted.rate) / source.rate))[0], rate: converted.rate };
  const cmp = compareVoices({ source: sourceAtRate, converted, pitchShift: Number(arg('--pitch-shift', 0)) });
  const sanity = { finite: converted.x.every(Number.isFinite), peak: converted.x.reduce((m, v) => Math.max(m, Math.abs(v)), 0), rmsRatio: rms(converted.x) / Math.max(rms(sourceAtRate.x), 1e-9) };
  const similarity = arg('--reference') && arg('--data-dir') ? embeddingSimilarity({ dataDir: arg('--data-dir'), signals: { source, converted, reference: mono(arg('--reference')) } }) : null;
  const lengthOk = converted.x.length === Math.round((source.x.length * converted.rate) / source.rate);
  const result = { samples: { source: source.x.length, converted: converted.x.length, rate: converted.rate }, seconds: converted.x.length / converted.rate, ...cmp, sanity, similarity, ...judge({ lengthOk, sanity, cmp, similarity }) };
  if (arg('--out')) fs.writeFileSync(arg('--out'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 1));
}
