// Speaker analysis of a library sample: who speaks when, optionally with each speaker's audio saved as new samples.
import fs from 'node:fs/promises';
import path from 'node:path';
import { httpError } from './errors.js';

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
  const out = { sample: { id: item.id, name: item.name }, ...analysis, stems: [] };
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
