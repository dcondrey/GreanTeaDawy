// Speaker analysis of a library sample: who speaks when, optionally with each speaker's audio saved as new samples.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { httpError } from './errors.js';
import { createSlots, createJobTracker } from './longJobs.js';

const MAX_SAMPLE_BYTES = 1536 * 1024 * 1024;

function cleanTurns(turns) {
  if (turns === undefined || turns === null) return undefined;
  if (!Array.isArray(turns) || turns.length > 20000) throw httpError(400, 'turns must be a list of at most 20000 { speaker, start, end? } marks');
  return turns.map((t, i) => {
    const speaker = typeof t?.speaker === 'string' ? t.speaker.trim().slice(0, 60) : '';
    const start = Number(t?.start);
    const end = t?.end === undefined || t?.end === null ? null : Number(t.end);
    if (!speaker || !Number.isFinite(start) || start < 0) throw httpError(400, `turns[${i}] needs a speaker name and a start time in seconds`);
    if (end !== null && !(end > start)) throw httpError(400, `turns[${i}] ends before it starts`);
    return { speaker, start, end, text: '' };
  });
}

/** Validated, normalised options for core pipeline (everything optional). */
export function speakerOptions(body = {}) {
  const num = (v, name, min, max) => {
    if (v === undefined || v === null) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) throw httpError(400, `${name} must be between ${min} and ${max}`);
    return n;
  };
  if (body.script !== undefined && typeof body.script !== 'string') throw httpError(400, 'script must be text');
  return {
    script: body.script || undefined,
    turns: cleanTurns(body.turns),
    numSpeakers: num(body.numSpeakers, 'numSpeakers', 1, 32),
    threshold: num(body.threshold, 'threshold', 0.1, 0.95),
    precise: !!body.precise,
    vocals: !!body.vocals,
    isolate: !!body.isolate,
    overlap: body.overlap === 'drop' ? 'drop' : 'keep',
    snap: body.snap !== false,
    fill: body.fill !== false,
    bitDepth: body.bitDepth === 16 ? 16 : 24
  };
}

/**
 * Analyse a WAV sample. With `isolate`, each speaker becomes a new sample (same length and timeline as the original, silent
 * where they don't talk) in a folder of their own. Resolves the analysis (no audio) plus { stems: [{ speaker, sampleId }] }.
 */
export async function analyzeSampleSpeakers({ samples, speech, userId, sampleId, body }) {
  const options = speakerOptions(body);
  const item = samples.get(sampleId, userId);
  const file = samples.filePath(sampleId, userId);
  if (path.extname(file).toLowerCase() !== '.wav') {
    throw httpError(415, `"${item.name}" is not a WAV file. Open it in the wave editor and save a WAV copy, then analyse that.`);
  }
  const { size } = await fs.stat(file);
  if (size > MAX_SAMPLE_BYTES) throw httpError(413, 'This sample is too large to analyse');
  const result = await speech.analyze(await fs.readFile(file), options);
  const { stems, ...analysis } = result;
  const out = { operation: 'diarization', limitations: DIARIZATION_LIMITS, sample: { id: item.id, name: item.name }, ...analysis, stems: [] };
  if (!stems.length) return out;

  const made = [];
  let folder = null;
  try {
    folder = await samples.addFolder(userId, `Speakers · ${item.name}`, { unique: true }).catch(() => null);
    for (const s of stems) {
      // one track in memory at a time: each is as long as the original
      const added = await samples.add({
        buffer: await fs.readFile(s.file), originalName: `${item.name} - ${s.speaker}.wav`, mime: 'audio/wav', ownerId: userId,
        folderId: folder?.id ?? null, name: `${item.name} - ${s.speaker}`
      });
      made.push(added);
      out.stems.push({ speaker: s.speaker, sampleId: added.id, name: added.name });
    }
  } catch (e) {
    await samples.removeMany(made.map((m) => m.id), userId).catch(() => {});
    if (folder) await samples.removeFolder(folder.id, userId).catch(() => {});
    throw e;
  } finally {
    await Promise.all(stems.map((s) => fs.rm(s.file, { force: true })));
  }
  out.folder = folder ? { id: folder.id, name: folder.name } : null;
  return out;
}

/** What vocal/accompaniment separation is, and is not: shown in the studio and returned by the API and MCP tool. */
export const SEPARATION_LIMITS = [
  'Two stems only: vocals and accompaniment (Spleeter 2-stem, a general music model: it is not trained to tell singers apart).',
  'Every voice, however many sing at once, ends up together in the vocals stem. Overlapping singers are NOT separated (measured: scripts/eval, docs/vocal-tools.md).',
  'Stems are estimates: some vocal remains in the accompaniment and the other way round. Both are as long as the source and start where it starts.'
];
/** What speaker analysis is, and is not. */
export const DIARIZATION_LIMITS = [
  'Diarization says who is active when (pyannote segmentation + WeSpeaker embeddings). It was built for speech and can mislabel singing.',
  'A speaker\'s track is the mixed recording gated to that speaker\'s turns, not a separated voice. Where people overlap, every involved speaker\'s track keeps all of it: those stretches are unresolved, not separated. Music stays too, unless the vocals were separated first.'
];
const separationSlots = createSlots(2, 'vocal separations');

/**
 * Split a WAV sample into vocals and accompaniment, saved as two new samples in a folder of their own: same length, rate
 * and start as the source, so they line up when placed where the source plays. Resolves
 * { mode, model, limitations, duration, source, vocals, accompaniment, folder, jobId }.
 * `signal` abandons the work: the native analysis can't be interrupted, but its output is dropped and nothing is saved.
 */
export async function separateSampleVocals({ samples, speech, userId, sampleId, body = {}, signal, jobId = randomUUID() }) {
  const item = samples.get(sampleId, userId);
  const file = samples.filePath(sampleId, userId);
  if (path.extname(file).toLowerCase() !== '.wav') {
    throw httpError(415, `"${item.name}" is not a WAV file. Open it in the wave editor and save a WAV copy, then separate that.`);
  }
  if (body.bitDepth !== undefined && body.bitDepth !== 16 && body.bitDepth !== 24) throw httpError(400, 'bitDepth must be 16 or 24');
  const release = separationSlots.take(userId); // taken before the first await, so a second start sees it
  let result = null;
  try {
    const { size } = await fs.stat(file);
    if (size > MAX_SAMPLE_BYTES) throw httpError(413, 'This sample is too large to separate');
    result = await speech.separate(await fs.readFile(file), { bitDepth: body.bitDepth ?? 24 });
  } catch (e) {
    release();
    throw e;
  }
  const made = [];
  let folder = null;
  try {
    signal?.throwIfAborted();
    folder = await samples.addFolder(userId, `Vocals · ${item.name}`, { unique: true }).catch(() => null);
    const out = {};
    for (const stem of result.stems) {
      const added = await samples.add({
        buffer: await fs.readFile(stem.file), originalName: `${item.name} - ${stem.kind}.wav`, mime: 'audio/wav', ownerId: userId,
        folderId: folder?.id ?? null, name: `${item.name} - ${stem.kind}`
      });
      made.push(added);
      added.provenance = {
        kind: 'vocal-separation', mode: result.mode, model: result.model, modelLicense: 'MIT (Spleeter code and weights, see docs/vocal-tools.md)',
        jobId, createdAt: new Date().toISOString(), stem: stem.kind, source: { sampleId: item.id, name: item.name, start: 0 }, limitations: SEPARATION_LIMITS
      };
      out[stem.kind] = { sampleId: added.id, name: added.name };
    }
    if (!out.vocals || !out.accompaniment) throw new Error('The separation model did not return both vocals and accompaniment');
    await samples.save(userId);
    signal?.throwIfAborted();
    return {
      jobId, mode: result.mode, model: result.model, limitations: SEPARATION_LIMITS, duration: result.duration, sampleRate: result.sampleRate,
      source: { id: item.id, name: item.name }, vocals: out.vocals, accompaniment: out.accompaniment, folder: folder ? { id: folder.id, name: folder.name } : null
    };
  } catch (e) {
    await samples.removeMany(made.map((m) => m.id), userId).catch(() => {});
    if (folder) await samples.removeFolder(folder.id, userId).catch(() => {});
    throw e;
  } finally {
    release();
    await Promise.all(result.stems.map((s) => fs.rm(s.file, { force: true })));
  }
}

/** Vocal separation as polled jobs (see longJobs.js): minutes of work on a long recording. */
export function createSeparationJobs({ samples, speech }) {
  const tracker = createJobTracker({
    slots: separationSlots,
    discard: async (result, job) => { await samples.removeMany([result.vocals.sampleId, result.accompaniment.sampleId], job.userId); }
  });
  return {
    start(userId, sampleId, body) {
      samples.get(sampleId, userId); // 404 for a foreign sample, before anything is queued
      return tracker.start(userId, 'separation', ({ jobId, signal }) => separateSampleVocals({ samples, speech, userId, sampleId, body, signal, jobId }));
    },
    get: (id, userId) => tracker.get(id, userId),
    list: (userId) => tracker.list(userId, 'separation'),
    cancel: (id, userId) => tracker.cancel(id, userId)
  };
}
