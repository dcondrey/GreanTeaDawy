// Separation quality evaluation (mandate D4). Usage:
//   node scripts/eval/separation-eval.mjs --fixtures <dir with VocalSet/FULL> --data-dir <DATA_DIR with speech models> [--out file.json]
//
// Fixtures: VocalSet excerpts (a cappella singers, CC BY 4.0, Wilkins/Seetharaman/Wahl/Pardo, doi:10.5281/zenodo.1193957),
// downloaded by the owner or the eval operator OUTSIDE the repository and checked below by SHA-256. Mixtures are made here
// from those clean sources, so the references are exact. The accompaniment in case "vocal+accompaniment" is a
// SYNTHETIC harmonic pad and bass (DSP-only): the vocal is real, the music is not. No real multitrack with an open
// licence was available, so results say how Spleeter separates a real singer from synthetic harmonic music, not from a
// produced song.
//
// Pass criteria, fixed before the first run (2026-12-07). A case passes only when every listed criterion holds:
//   vocal+accompaniment  (what the vocal/accompaniment feature claims)
//     vocals SI-SDRi >= 3 dB and accompaniment SI-SDRi >= 3 dB (improvement over the unprocessed mixture),
//     interference of the other source in each stem <= -6 dB, |alignment lag| <= 44 samples (1 ms at 44.1 kHz),
//     output length equal to the input length.
//   alternating singers (no overlap; what diarization routing claims)
//     each singer's isolated track SI-SDRi >= 6 dB and interference <= -10 dB, |lag| <= 44 samples.
//   overlapping singers (what multi-singer separation would claim)
//     each singer's best matching output SI-SDRi >= 6 dB and interference <= -10 dB. Anything less means
//     "overlapping singers are NOT separated", which is then what the UI/API must say.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { decodeWav, encodeWav } from '../../packages/core/src/index.js';
import { createSpeech } from '../../server/src/speech/index.js';
import { siSdr, siSdrImprovement, crosstalkDb, alignmentLag, reconstructionDb, rms } from './metrics.mjs';

export const CRITERIA = {
  vocalAccompaniment: { minSiSdri: 3, maxInterferenceDb: -6, maxLagSamples: 44 },
  alternating: { minSiSdri: 6, maxInterferenceDb: -10, maxLagSamples: 44 },
  overlapping: { minSiSdri: 6, maxInterferenceDb: -10 }
};

export const FIXTURES = {
  f1: ['female1/excerpts/straight/f1_row_straight.wav', '1f813de45396a2e8671aa3ad93248378668f14648a6a564fa4765abe07e59309'],
  f2: ['female2/excerpts/straight/f2_row_straight.wav', '9226d123d0a1d6f52fd1f406ff4da9fe0a73debb1c5363e3266f2acbe703a4c7'],
  m3: ['male3/excerpts/straight/m3_row_straight.wav', '458f0867605ed8ecbc1278263512dc43da0e891ee890b2940ae52c60c7392e9c'],
  m3dona: ['male3/excerpts/straight/m3_dona_straight.wav', '2189574f2864bfbe803fdb5e2638a85b0151f380937828f5a3b66ac203adc738'],
  f9dona: ['female9/excerpts/straight/f9_dona_straight.wav', 'cfda9ee64305dbd6feb1a606650104c7ef42072fe5e8574ce1aa3b23e90e121f']
};

function load(dir, key) {
  const [rel, sha] = FIXTURES[key];
  const file = path.join(dir, 'FULL', rel);
  const bytes = fs.readFileSync(file);
  const got = crypto.createHash('sha256').update(bytes).digest('hex');
  if (got !== sha) throw new Error(`${rel}: SHA-256 ${got} is not the pinned fixture (${sha})`);
  const w = decodeWav(new Uint8Array(bytes));
  if (w.sampleRate !== 44100 || w.channels.length !== 1) throw new Error(`${rel}: expected 44.1 kHz mono`);
  return w.channels[0];
}

const scaleTo = (x, level) => { const k = level / Math.max(rms(x), 1e-9); return Float32Array.from(x, (v) => v * k); };
const add = (a, b) => Float32Array.from({ length: Math.max(a.length, b.length) }, (_, i) => (a[i] || 0) + (b[i] || 0));

/** Deterministic harmonic pad (4 chords) plus a plucked bass: synthetic accompaniment (DSP-only). */
export function syntheticAccompaniment(length, rate = 44100) {
  const out = new Float32Array(length);
  const chords = [[48, 55, 60, 64], [45, 52, 57, 60], [41, 48, 53, 57], [43, 50, 55, 59]];
  const seg = Math.floor(rate * 3.5);
  for (let i = 0; i < length; i++) {
    const t = i / rate;
    const chord = chords[Math.floor(i / seg) % 4];
    const phase = (i % seg) / seg;
    const env = Math.min(1, phase * 12) * Math.min(1, (1 - phase) * 12);
    let v = 0;
    for (const m of chord) {
      const f = 440 * 2 ** ((m + 12 - 69) / 12);
      for (let h = 1; h <= 6; h++) v += Math.sin(2 * Math.PI * f * h * t) / h / chord.length;
    }
    const bass = 55 * 2 ** ((chord[0] - 33) / 12);
    const beat = (t * 2) % 1;
    out[i] = v * env * 0.5 + Math.sin(2 * Math.PI * bass * t) * Math.exp(-beat * 5) * 0.6;
  }
  return out;
}

const wavOf = (x) => encodeWav([x], 44100, { bitDepth: 24, dither: false });
const read = (file) => decodeWav(new Uint8Array(fs.readFileSync(file))).channels[0];

async function stemsOf(speech, mix) {
  const r = await speech.separate(Buffer.from(wavOf(mix)));
  const out = {};
  for (const s of r.stems) { out[s.kind] = read(s.file); fs.rmSync(s.file, { force: true }); }
  return out;
}

function row(est, mix, ref, other) {
  return {
    siSdr: siSdr(est, ref), siSdri: siSdrImprovement(est, mix, ref), interferenceDb: crosstalkDb(est, ref, other),
    lagSamples: alignmentLag(est, ref), lengthMatches: est.length === mix.length
  };
}
const r2 = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'number' && !Number.isInteger(v) ? Math.round(v * 100) / 100 : v]));

export async function run({ fixtures, dataDir, log = console.log }) {
  const speech = createSpeech({ dataDir });
  const cases = [];

  for (const key of ['f1', 'm3dona']) {
    const vocal = load(fixtures, key);
    const acc = scaleTo(syntheticAccompaniment(vocal.length), rms(vocal));
    const mix = add(vocal, acc);
    const t0 = Date.now();
    const st = await stemsOf(speech, mix);
    const seconds = (Date.now() - t0) / 1000;
    const v = row(st.vocals, mix, vocal, acc);
    const a = row(st.accompaniment, mix, acc, vocal);
    const c = CRITERIA.vocalAccompaniment;
    const checks = {
      vocalsSiSdri: v.siSdri >= c.minSiSdri, accompanimentSiSdri: a.siSdri >= c.minSiSdri,
      vocalsInterference: v.interferenceDb <= c.maxInterferenceDb, accompanimentInterference: a.interferenceDb <= c.maxInterferenceDb,
      lag: Math.abs(v.lagSamples) <= c.maxLagSamples && Math.abs(a.lagSamples) <= c.maxLagSamples, length: v.lengthMatches && a.lengthMatches
    };
    cases.push({
      name: `vocal+accompaniment (${key} real vocal, SYNTHETIC accompaniment, 0 dB)`, seconds: vocal.length / 44100, runtimeSeconds: seconds,
      mixtureSiSdrVocals: siSdr(mix, vocal), vocals: r2(v), accompaniment: r2(a), reconstructionDb: reconstructionDb(mix, [st.vocals, st.accompaniment]),
      checks, pass: Object.values(checks).every(Boolean)
    });
  }

  // alternating singers, no overlap: diarization routing (isolate_speakers) is the claim
  {
    const [a0, b0] = [load(fixtures, 'f1'), load(fixtures, 'm3')];
    const half = Math.floor(Math.min(a0.length, b0.length) / 2);
    const a = new Float32Array(b0.length);
    const b = new Float32Array(b0.length);
    a.set(a0.subarray(0, Math.min(half, a0.length)));
    b.set(b0.subarray(half), half);
    const level = rms(a0);
    const [sa, sb] = [scaleTo(a, level * 1.4), scaleTo(b, level * 1.4)];
    const mix = add(sa, sb);
    const r = await speech.analyze(Buffer.from(wavOf(mix)), { isolate: true, numSpeakers: 2 });
    const tracks = r.stems.map((s) => ({ speaker: s.speaker, x: read(s.file) }));
    r.stems.forEach((s) => fs.rmSync(s.file, { force: true }));
    const refs = { a: sa, b: sb };
    const pairs = Object.entries(refs).map(([k, ref]) => {
      const other = refs[k === 'a' ? 'b' : 'a'];
      const best = tracks.map((t) => ({ speaker: t.speaker, ...row(t.x, mix, ref, other) })).sort((p, q) => q.siSdri - p.siSdri)[0];
      return [k, best];
    });
    const c = CRITERIA.alternating;
    const checks = Object.fromEntries(pairs.map(([k, p]) => [k, p.siSdri >= c.minSiSdri && p.interferenceDb <= c.maxInterferenceDb && Math.abs(p.lagSamples) <= c.maxLagSamples]));
    cases.push({ name: 'alternating singers, no overlap (f1 then m3), isolate_speakers', mode: r.mode, speakersFound: r.speakers.length, tracks: Object.fromEntries(pairs.map(([k, p]) => [k, r2(p)])), checks, pass: Object.values(checks).every(Boolean) });
  }

  // overlapping singers singing the same tune: neither feature may claim separation unless this passes
  {
    const [a0, b0] = [load(fixtures, 'f1'), load(fixtures, 'm3')];
    const n = Math.min(a0.length, b0.length);
    const level = rms(a0);
    const sa = scaleTo(a0.subarray(0, n), level);
    const sb = scaleTo(b0.subarray(0, n), level);
    const mix = add(sa, sb);
    const outputs = [];
    const st = await stemsOf(speech, mix);
    outputs.push({ from: 'vocal separation: vocals stem', x: st.vocals }, { from: 'vocal separation: accompaniment stem', x: st.accompaniment });
    const r = await speech.analyze(Buffer.from(wavOf(mix)), { isolate: true, numSpeakers: 2 });
    for (const s of r.stems) { outputs.push({ from: `isolate_speakers: ${s.speaker}`, x: read(s.file) }); fs.rmSync(s.file, { force: true }); }
    const refs = { f1: sa, m3: sb };
    const best = Object.fromEntries(Object.entries(refs).map(([k, ref]) => {
      const other = refs[k === 'f1' ? 'm3' : 'f1'];
      const scored = outputs.map((o) => ({ from: o.from, ...row(o.x, mix, ref, other) })).sort((p, q) => q.siSdri - p.siSdri);
      return [k, scored[0]];
    }));
    const c = CRITERIA.overlapping;
    const checks = Object.fromEntries(Object.entries(best).map(([k, p]) => [k, p.siSdri >= c.minSiSdri && p.interferenceDb <= c.maxInterferenceDb]));
    cases.push({ name: 'overlapping singers (f1 + m3, same tune, 0 dB)', overlapsFound: r.overlaps.length, best: Object.fromEntries(Object.entries(best).map(([k, p]) => [k, r2(p)])), checks, pass: Object.values(checks).every(Boolean) });
  }

  log(JSON.stringify(cases, null, 2));
  return { criteria: CRITERIA, cases };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (n) => process.argv[process.argv.indexOf(n) + 1];
  if (!arg('--fixtures') || !arg('--data-dir')) { console.error('usage: --fixtures <dir> --data-dir <DATA_DIR> [--out file.json]'); process.exit(2); }
  const result = await run({ fixtures: arg('--fixtures'), dataDir: arg('--data-dir'), log: () => {} });
  if (process.argv.includes('--out')) fs.writeFileSync(arg('--out'), JSON.stringify(result, null, 2));
  for (const c of result.cases) console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}  ${JSON.stringify(c.checks)}`);
  console.log(JSON.stringify(result.cases, null, 1));
  process.exit(0);
}
