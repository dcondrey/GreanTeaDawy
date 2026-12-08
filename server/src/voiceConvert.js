// Voice conversion of library samples on the GPU worker (Seed-VC, docs/gpu-worker.md): a passage sung or spoken by one
// person, in the voice of another. Only the passage's bytes are read; the audio work runs in a worker thread
// (voice-worker.js), only voiced stretches go to the GPU, and the result is a new sample exactly as long as the passage.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { httpError } from './errors.js';
import { createSlots, createJobTracker } from './longJobs.js';

export const MAX_PASSAGE = 600; // seconds converted per call
const MAX_VOICE_SCAN = 600; // seconds of the voice sample searched for its voiced stretches
const MAX_READ = 512 * 1024 * 1024;
const MIN_VOICE = 1; // seconds of voice a reference needs
export const DEFAULT_STEPS = 30;
export const MAX_PADDING = 2; // seconds of extra audio converted on each side of a passage (handles for crossfades)
export const MODEL = 'Seed-VC DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2 (zero-shot, singing configuration)';
const MAX_RUNNING = 3; // conversions per user, however they were started (REST, MCP, the studio)
const slots = createSlots(MAX_RUNNING, 'voice conversions');
const NO_GPU = 'Voice conversion runs on the GPU worker, which this server is not set up for (GPU_WORKER=local or runpod: see docs/gpu-worker.md)';

function num(v, name, lo, hi, { int = false } = {}) {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi || (int && !Number.isInteger(v))) {
    throw httpError(400, `${name} must be ${int ? 'a whole number' : 'a number'} from ${lo} to ${hi}`);
  }
  return v;
}

/** Checked options for convertSampleVoice (times in seconds). */
export function voiceOptions(body) {
  const b = body && typeof body === 'object' ? body : {};
  if (typeof b.voiceSampleId !== 'string' || !b.voiceSampleId) throw httpError(400, 'voiceSampleId is required: the sample whose voice to use');
  const start = num(b.start, 'start', 0, 86400) ?? 0;
  const end = num(b.end, 'end', 0, 86400);
  if (end !== undefined && end <= start) throw httpError(400, 'end must come after start');
  const voiceStart = num(b.voiceStart, 'voiceStart', 0, 86400) ?? 0;
  const voiceEnd = num(b.voiceEnd, 'voiceEnd', 0, 86400);
  if (voiceEnd !== undefined && voiceEnd <= voiceStart) throw httpError(400, 'voiceEnd must come after voiceStart');
  if (b.autoPitch !== undefined && typeof b.autoPitch !== 'boolean') throw httpError(400, 'autoPitch must be true or false');
  if (b.bitDepth !== undefined && b.bitDepth !== 16 && b.bitDepth !== 24) throw httpError(400, 'bitDepth must be 16 or 24');
  if (b.name !== undefined && (typeof b.name !== 'string' || b.name.length > 200)) throw httpError(400, 'name must be text (at most 200 characters)');
  return {
    voiceSampleId: b.voiceSampleId,
    start,
    end,
    voiceStart,
    voiceEnd,
    pitchShift: num(b.pitchShift, 'pitchShift', -24, 24, { int: true }) ?? 0,
    autoPitch: b.autoPitch === true,
    steps: num(b.steps, 'steps', 4, 100, { int: true }) ?? DEFAULT_STEPS,
    voiceSeconds: num(b.voiceSeconds, 'voiceSeconds', 3, 25) ?? 15,
    padding: num(b.padding, 'padding', 0, MAX_PADDING) ?? 0,
    bitDepth: b.bitDepth ?? 24,
    name: typeof b.name === 'string' ? b.name.trim() : ''
  };
}

/**
 * Frames [start, end) seconds of a WAV file as a WAV of their own, reading only their bytes. Returns
 * { wav, sampleRate, duration (of the whole file), seconds (of the range) }.
 */
export async function readWavRange(file, start, end) {
  const fh = await fs.open(file, 'r');
  try {
    const { size } = await fh.stat();
    const head = Buffer.alloc(12);
    await fh.read(head, 0, 12, 0);
    if (head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE') throw httpError(415, 'Not a WAV file');
    let fmt = null;
    let data = null;
    const chunk = Buffer.alloc(8);
    for (let pos = 12; pos + 8 <= size && !(fmt && data);) {
      await fh.read(chunk, 0, 8, pos);
      const id = chunk.toString('latin1', 0, 4);
      const len = chunk.readUInt32LE(4);
      const avail = size - pos - 8;
      if (id === 'fmt ') {
        if (len < 16 || len > 256) throw httpError(415, 'This WAV file has an unusual format header');
        fmt = Buffer.alloc(len);
        await fh.read(fmt, 0, len, pos + 8);
      } else if (id === 'data') {
        data = { offset: pos + 8, bytes: len === 0 || len > avail ? avail : len }; // 0 or too long: written while streaming
      }
      pos += 8 + len + (len & 1);
    }
    if (!fmt || !data) throw httpError(415, 'This WAV file has no audio in it');
    const sampleRate = fmt.readUInt32LE(4);
    const blockAlign = fmt.readUInt16LE(12);
    if (!sampleRate || !blockAlign) throw httpError(415, 'This WAV file has an unusual format header');
    const frames = Math.floor(data.bytes / blockAlign);
    const a = Math.min(frames, Math.floor(start * sampleRate));
    const b = Math.min(frames, Math.max(a, Math.ceil(end * sampleRate)));
    if ((b - a) * blockAlign > MAX_READ) throw httpError(413, 'That stretch of audio is too large to convert at once: choose a shorter one');
    const body = Buffer.alloc((b - a) * blockAlign);
    if (body.length) await fh.read(body, 0, body.length, data.offset + a * blockAlign);
    const fmtPad = fmt.length & 1;
    const out = Buffer.alloc(12 + 8 + fmt.length + fmtPad + 8);
    out.write('RIFF', 0, 'latin1');
    out.writeUInt32LE(out.length - 8 + body.length, 4);
    out.write('WAVEfmt ', 8, 'latin1');
    out.writeUInt32LE(fmt.length, 16);
    fmt.copy(out, 20);
    out.write('data', 20 + fmt.length + fmtPad, 'latin1');
    out.writeUInt32LE(body.length, 24 + fmt.length + fmtPad);
    return { wav: Buffer.concat([out, body]), sampleRate, duration: frames / sampleRate, seconds: (b - a) / sampleRate };
  } finally {
    await fh.close();
  }
}

let queue = Promise.resolve();
/** One audio task at a time in a worker thread of its own (each holds a passage in memory). */
function runVoiceWorker(task, transferList) {
  const run = queue.catch(() => {}).then(() => new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./voice-worker.js', import.meta.url), { workerData: task, transferList });
    const timer = setTimeout(() => { worker.terminate(); reject(new Error('The audio work for voice conversion took too long')); }, 300000);
    worker.once('message', (m) => {
      clearTimeout(timer);
      worker.terminate();
      if (m.ok) resolve(m);
      else reject(httpError(422, m.error));
    });
    worker.once('error', (e) => { clearTimeout(timer); reject(e); });
    worker.once('exit', (code) => { clearTimeout(timer); if (code) reject(new Error(`The audio work for voice conversion stopped (exit ${code})`)); });
  }));
  queue = run;
  return run;
}

const own = (buf) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
const isWav = (s) => path.extname(s.file || '').toLowerCase() === '.wav';

/** What a conversion needs before any audio is read: valid options, both samples the caller's and WAV, a GPU worker. */
export function checkVoiceConversion({ samples, gpu, userId, sampleId, body }) {
  const o = voiceOptions(body);
  const item = samples.get(sampleId, userId);
  const voice = samples.get(o.voiceSampleId, userId);
  if (!gpu) throw httpError(503, NO_GPU);
  for (const s of [item, voice]) {
    if (!isWav(s)) throw httpError(415, `"${s.name}" is not a WAV file. Open it in the wave editor and save a WAV copy, then use that.`);
  }
  const end = o.end ?? (item.duration || o.start + MAX_PASSAGE);
  if (item.duration && o.start >= item.duration) throw httpError(400, `start is past the end of "${item.name}" (${item.duration.toFixed(1)} s)`);
  if (end - o.start > MAX_PASSAGE + 0.001) throw httpError(400, `Convert at most ${MAX_PASSAGE / 60} minutes at a time: give start and end (in seconds)`);
  // a range reaching past the audio would be silently shortened: refuse it, so the result is always the range asked for
  if (item.duration && end > item.duration + 0.01) throw httpError(400, `end (${end.toFixed(2)} s) is past the end of "${item.name}" (${item.duration.toFixed(2)} s)`);
  return { o, item, voice, end };
}


/**
 * Conversions that outlive the request that started them: a worker without a GPU takes minutes per part. `start` checks
 * the request and answers at once; the conversion runs on and is polled with `get`, stopped with `cancel`. A conversion
 * cancelled while it runs never becomes a result: if its sample was already saved it is removed again.
 */
export function createVoiceJobs({ samples, gpu }) {
  const tracker = createJobTracker({
    slots,
    discard: async (result, job) => { await samples.remove(result.sample.id, job.userId); }
  });
  return {
    start(userId, sampleId, body) {
      checkVoiceConversion({ samples, gpu, userId, sampleId, body });
      return tracker.start(userId, 'voice', ({ jobId, signal, onProgress }) => convertSampleVoice({ samples, gpu, userId, sampleId, body, signal, onProgress, jobId }));
    },
    get: (id, userId) => tracker.get(id, userId),
    list: (userId) => tracker.list(userId, 'voice'),
    cancel: (id, userId) => tracker.cancel(id, userId)
  };
}

/** What a finished conversion says about itself, kept with the new sample (the `provenance` field of the library item). */
function provenanceOf({ jobId, o, item, voice, span, device }) {
  return {
    kind: 'voice-conversion', jobId, model: MODEL, device: device || 'unreported', createdAt: new Date().toISOString(),
    source: { sampleId: item.id, name: item.name, start: span.start, end: span.end },
    voice: { sampleId: voice.id, name: voice.name, start: o.voiceStart, end: o.voiceEnd ?? null },
    settings: { pitchShift: o.pitchShift, autoPitch: o.autoPitch, steps: o.steps, voiceSeconds: o.voiceSeconds, padding: o.padding }
  };
}

/**
 * Convert [start, end) of a sample to the voice of another sample and save the result as a new sample (in the same
 * folder). With `padding` the sample also holds that much audio on each side (the replacement crossfades into it).
 * `onProgress({ progress, total, message })` hears each GPU part; `signal` stops it (and the GPU job). Resolves the
 * result; `start`/`end` are the seconds of the source the new sample covers, `range` what was asked for.
 */
export async function convertSampleVoice({ samples, gpu, userId, sampleId, body, onProgress, signal, jobId = randomUUID() }) {
  const { o, item, voice, end: rangeEnd } = checkVoiceConversion({ samples, gpu, userId, sampleId, body });
  const release = slots.take(userId);
  try {
    const from = Math.max(0, o.start - o.padding);
    const to = Math.min(item.duration || rangeEnd + o.padding, rangeEnd + o.padding);
    const src = await readWavRange(samples.filePath(sampleId, userId), from, to);
    if (src.seconds <= 0) throw httpError(400, 'That passage is empty');
    const ref = await readWavRange(samples.filePath(o.voiceSampleId, userId), o.voiceStart, Math.min(o.voiceEnd ?? Infinity, o.voiceStart + MAX_VOICE_SCAN));
    const [source, reference0] = [own(src.wav), own(ref.wav)];
    const prep = await runVoiceWorker({ mode: 'prepare', source, voice: reference0, voiceSeconds: o.voiceSeconds }, [source, reference0]);
    if (!prep.jobs.length) throw httpError(422, `There is no voice in that passage of "${item.name}": it is silent`);
    if (prep.voiceSeconds < MIN_VOICE) {
      throw httpError(422, `"${voice.name}" has ${prep.voiceSeconds.toFixed(1)} s of voice in it${o.voiceEnd !== undefined || o.voiceStart ? ' between voiceStart and voiceEnd' : ''}: choose a sample or stretch where that person sings or talks for a few seconds`);
    }
    const reference = Buffer.from(prep.voice).toString('base64');
    const total = prep.jobs.length;
    const outputs = [];
    let device = null;
    for (let i = 0; i < total; i++) {
      signal?.throwIfAborted();
      onProgress?.({ progress: i, total, message: `Converting part ${i + 1} of ${total}` });
      let out;
      try {
        out = await gpu.run({
          kind: 'voice-convert', audio: Buffer.from(prep.audio[i]).toString('base64'), voice: reference,
          pitchShift: o.pitchShift, autoPitch: o.autoPitch, steps: o.steps
        }, { signal });
      } catch (e) {
        if (signal?.aborted) throw e;
        if (/unknown job kind/.test(e.message)) throw httpError(502, 'The GPU worker has no voice conversion yet: rebuild its image (docs/gpu-worker.md)');
        throw httpError(502, e.message);
      }
      if (typeof out?.audio !== 'string') throw httpError(502, 'The GPU worker sent no audio back');
      if (typeof out.device === 'string') device = out.device.slice(0, 40);
      outputs.push(own(Buffer.from(out.audio, 'base64')));
      prep.audio[i] = null;
    }
    signal?.throwIfAborted();
    onProgress?.({ progress: total, total, message: 'Putting the passage back together' });
    const { wav } = await runVoiceWorker({ mode: 'assemble', length: prep.length, jobs: prep.jobs, outputs, energy: prep.energy, bitDepth: o.bitDepth }, outputs);
    signal?.throwIfAborted(); // cancelled while the audio was put together: nothing is saved
    const name = o.name || `${item.name} (as ${voice.name})`;
    const span = { start: from, end: from + src.seconds };
    const added = await samples.add({
      buffer: Buffer.from(wav), originalName: `${name}.wav`, mime: 'audio/wav', ownerId: userId, folderId: item.folderId ?? null, name
    });
    // the library keeps whatever fields an item has (its index is the items themselves): the provenance rides with the sample
    added.provenance = provenanceOf({ jobId, o, item, voice, span, device });
    await samples.save(userId);
    if (signal?.aborted) { await samples.remove(added.id, userId).catch(() => {}); signal.throwIfAborted(); }
    return {
      jobId,
      sample: { id: added.id, name: added.name, duration: added.duration },
      source: { id: item.id, name: item.name },
      voice: { id: voice.id, name: voice.name },
      start: span.start,
      end: span.end,
      range: { start: o.start, end: rangeEnd },
      parts: total,
      voicedSeconds: prep.voiced,
      voiceSeconds: prep.voiceSeconds,
      model: MODEL,
      device: device || 'unreported'
    };
  } finally {
    release();
  }
}
