// Voice conversion's audio work off the main thread (a long passage would block every request for seconds):
// `prepare` cuts the passage into GPU jobs and the voice into a reference, `assemble` puts the converted jobs back.
import { parentPort, workerData } from 'node:worker_threads';
import { decodeWav, encodeWav, resampleChannels } from '@greanteadawy/core';
import { RATE, toMono44k, voicedRegions, planJobs, jobAudio, buildReference, pieceEnergy, assemble } from './voiceAudio.js';

const LENGTH_SLACK = 4096; // samples a converted job may differ by (Seed-VC works in 512-sample frames)

function wav(x, bitDepth = 16) {
  const b = encodeWav([x], RATE, { bitDepth });
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
}

function prepare({ source, voice, voiceSeconds }) {
  const x = toMono44k(decodeWav(new Uint8Array(source)));
  const v = toMono44k(decodeWav(new Uint8Array(voice)));
  const regions = voicedRegions(x);
  const jobs = planJobs(x, regions);
  const ref = buildReference(v, voicedRegions(v), { seconds: voiceSeconds });
  return {
    length: x.length,
    voiced: regions.reduce((n, r) => n + r.end - r.start, 0) / RATE,
    jobs,
    energy: pieceEnergy(x, jobs),
    audio: jobs.map((j) => wav(jobAudio(x, j))),
    voice: wav(ref.audio),
    voiceSeconds: ref.voiced
  };
}

/** A converted job as mono at RATE, exactly as long as the job (the worker may round to its frame size). */
function converted(bytes, job, j) {
  const d = decodeWav(new Uint8Array(bytes));
  const n = d.channels[0]?.length || 0;
  let x = d.channels.length === 1 ? d.channels[0] : toMono44k({ sampleRate: RATE, channels: d.channels });
  if (d.sampleRate !== RATE) x = resampleChannels([x], Math.round((n * RATE) / d.sampleRate))[0];
  if (Math.abs(x.length - job.length) > LENGTH_SLACK) {
    throw new Error(`The GPU worker sent part ${j + 1} back ${(x.length / RATE).toFixed(2)} s long instead of ${(job.length / RATE).toFixed(2)} s`);
  }
  if (x.length === job.length) return x;
  const out = new Float32Array(job.length);
  out.set(x.subarray(0, job.length));
  return out;
}

function assembleTask({ length, jobs, outputs, energy, bitDepth }) {
  const y = assemble(length, jobs, outputs.map((b, j) => converted(b, jobs[j], j)), energy);
  return { wav: wav(y, bitDepth) };
}

try {
  const r = workerData.mode === 'prepare' ? prepare(workerData) : assembleTask(workerData);
  const transfer = [...(r.audio || []), ...(r.voice ? [r.voice] : []), ...(r.wav ? [r.wav] : [])];
  parentPort.postMessage({ ok: true, ...r }, transfer);
} catch (e) {
  parentPort.postMessage({ ok: false, error: e.message });
}
