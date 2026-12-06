// Who speaks when, and each speaker on their own track. Runs inside a worker thread (see worker.js); `engine` supplies the
// native models, everything else is plain JS from @greanteadawy/core.
import {
  decodeWav, encodeWav, resampleChannels, parseScript, turnsToSegments, mergeSegments, speakerStats, overlapRegions,
  matchSpeakers, levelEnvelope, snapSegments, isolateSpeaker
} from '@greanteadawy/core';

const ANALYSIS_RATE = 16000;
const HOP = 0.01;
export const MAX_SECONDS = 3 * 3600;
const WORD = /[\p{L}\p{N}']+/gu;

const fail = (message, code = 'ESPEECH') => Object.assign(new Error(message), { code });

/** Every channel averaged into one, resampled (band-limited) to the models' 16 kHz. */
function analysisSignal(channels, sampleRate) {
  const n = channels[0].length;
  let mono = channels[0];
  if (channels.length > 1) {
    mono = new Float32Array(n);
    for (const c of channels) for (let i = 0; i < n; i++) mono[i] += c[i];
    const k = 1 / channels.length;
    for (let i = 0; i < n; i++) mono[i] *= k;
  }
  return sampleRate === ANALYSIS_RATE ? mono : resampleChannels([mono], Math.round((n * ANALYSIS_RATE) / sampleRate))[0];
}

/** Speaker ids from the clustering → "Speaker 1…n" in order of first appearance (or the matched script names). */
function nameClusters(segments, names = new Map()) {
  const order = [...new Set([...segments].sort((a, b) => a.start - b.start).map((s) => s.speaker))];
  const label = new Map();
  let n = 0;
  for (const id of order) {
    let name = names.get(id);
    if (!name) { do name = `Speaker ${++n}`; while ([...names.values()].includes(name)); }
    label.set(id, name);
  }
  return segments.map((s) => ({ ...s, speaker: label.get(s.speaker) }));
}

// Sliding-window step of the segmentation model, as a share of its 10 s window. 0.2 is 1.8x faster than 0.1 with no
// measurable loss (10 min of speech: DER 25.7% vs 25.4%, real recordings give the same turns); `precise` uses 0.1.
const WINDOW_SHIFT = { fast: 0.2, precise: 0.1 };

function diarize(engine, signal, { numSpeakers, threshold, precise }) {
  const clusters = engine.diarizer(precise ? WINDOW_SHIFT.precise : WINDOW_SHIFT.fast).run(signal, { numClusters: numSpeakers > 0 ? numSpeakers : -1, threshold });
  return clusters.map((s) => ({ speaker: s.speaker, start: s.start, end: s.end }));
}

/** Script words in order, with the turn each came from. */
function scriptWords(turns) {
  const words = [];
  turns.forEach((t, i) => { for (const w of t.text.toLowerCase().match(WORD) ?? []) words.push({ word: w.replace(/^'+|'+$/g, ''), turn: i }); });
  return words.filter((w) => w.word);
}

/** Turn times from forced alignment: first word start .. last word end of each turn. */
function alignTurns(engine, signal, turns) {
  const words = scriptWords(turns);
  if (!words.length) throw fail('The script has no words to align', 'ESCRIPT');
  const aligned = engine.aligner().align(signal, words.map((w) => w.word).join(' ')).filter((w) => w.text);
  if (aligned.length !== words.length) {
    throw fail(`The aligner placed ${aligned.length} of ${words.length} script words: check the script text against the recording (extra or missing words, or a different language)`, 'ESCRIPT');
  }
  const out = turns.map((t) => ({ ...t, start: null, end: null }));
  aligned.forEach((w, i) => {
    const t = out[words[i].turn];
    t.start ??= w.start;
    t.end = w.end;
  });
  return out.filter((t) => t.start !== null);
}

/** A clustering's speech in the gaps the labelled ranges leave, named from the ranges where they overlap. */
function fillGaps(labelled, clusters) {
  const names = matchSpeakers(clusters, labelled);
  const named = nameClusters(clusters, names);
  const covered = mergeSegments(labelled.map((s) => ({ ...s, speaker: '*' })), { gap: 0 });
  const extra = [];
  for (const s of named) {
    let from = s.start;
    for (const c of covered) {
      if (c.end <= from) continue;
      if (c.start >= s.end) break;
      if (c.start > from) extra.push({ ...s, start: from, end: c.start });
      from = Math.max(from, c.end);
    }
    if (from < s.end) extra.push({ ...s, start: from, end: s.end });
  }
  return [...labelled, ...extra.filter((s) => s.end - s.start >= 0.25)];
}

/** Lines without a speaker take the cluster that talks most during them. */
function nameFromClusters(turns, clusters) {
  const named = nameClusters(clusters);
  return turns.map((t) => {
    if (t.speaker) return t;
    const tally = new Map();
    for (const c of named) {
      const o = Math.min(c.end, t.end) - Math.max(c.start, t.start);
      if (o > 0) tally.set(c.speaker, (tally.get(c.speaker) || 0) + o);
    }
    const [best] = [...tally].sort((a, b) => b[1] - a[1])[0] ?? [];
    return { ...t, speaker: best ?? 'Speaker 1' };
  });
}

/**
 * options: { script, turns, numSpeakers, threshold, precise, vocals, isolate, overlap, snap, fill, bitDepth }
 * Returns { mode, duration, sampleRate, speakers, segments, overlaps, turns?, stems: [{ speaker, wav }] }.
 */
export function analyzeSpeakers(bytes, options, engine) {
  const wav = decodeWav(bytes);
  const { sampleRate } = wav;
  const length = wav.channels[0].length;
  const duration = length / sampleRate;
  if (!length) throw fail('The sample is empty');
  if (duration > MAX_SECONDS) throw fail(`Samples over ${MAX_SECONDS / 3600} hours are not supported`);

  let channels = wav.channels;
  if (options.vocals) channels = engine.vocals(channels, sampleRate);
  const signal = analysisSignal(channels, sampleRate);
  const script = options.script ? parseScript(options.script) : null;
  const marked = options.turns?.length ? options.turns : script?.timed ? script.turns : null;
  const threshold = options.threshold ?? 0.5;
  const numSpeakers = options.numSpeakers ?? new Set((options.turns ?? script?.turns ?? []).map((t) => t.speaker).filter(Boolean)).size;
  let mode;
  let segments;
  let turns = null;

  if (marked) {
    const explicitEnds = marked.some((t) => t.end !== null && t.end !== undefined);
    const labelled = turnsToSegments(marked, duration);
    if (!labelled.length) throw fail('None of the marked turns has a speaker and a start time inside the audio', 'ESCRIPT');
    const snapped = options.snap === false ? labelled : snapSegments(labelled, levelEnvelope(signal, ANALYSIS_RATE, HOP), HOP);
    // ranges with ends can leave gaps: the speech in them is found by diarization and named from the labelled ranges
    if (explicitEnds && options.fill !== false) {
      segments = fillGaps(snapped, diarize(engine, signal, { numSpeakers, threshold, precise: !!options.precise }));
      mode = 'marked+diarized';
    } else {
      segments = snapped;
      mode = 'marked';
    }
  } else if (script && script.turns.length) {
    turns = alignTurns(engine, signal, script.turns);
    if (turns.some((t) => !t.speaker)) turns = nameFromClusters(turns, diarize(engine, signal, { numSpeakers, threshold, precise: !!options.precise }));
    segments = turns.map((t) => ({ speaker: t.speaker, start: t.start, end: t.end }));
    mode = 'aligned';
  } else {
    segments = mergeSegments(nameClusters(diarize(engine, signal, { numSpeakers, threshold, precise: !!options.precise })), { gap: 0.3, min: 0.25 });
    mode = 'diarized';
  }

  if (!segments.length) throw fail('No speech was found in this sample');
  segments.sort((a, b) => a.start - b.start || a.end - b.end);
  const found = new Set(segments.map((s) => s.speaker)).size;
  const warnings = [];
  if (options.numSpeakers && found < options.numSpeakers) warnings.push(`Asked for ${options.numSpeakers} speakers but only ${found} could be told apart: give turn times or a script with speaker labels for the rest`);
  const result = {
    mode, duration, sampleRate, segments, turns, warnings,
    speakers: speakerStats(segments),
    overlaps: overlapRegions(segments).map((o) => ({ start: o.start, end: o.end, speakers: o.speakers })),
    stems: []
  };
  if (options.isolate) {
    for (const { speaker } of result.speakers) {
      const stem = isolateSpeaker(channels, sampleRate, segments, speaker, { overlap: options.overlap === 'drop' ? 'drop' : 'keep' });
      result.stems.push({ speaker, wav: encodeWav(stem, sampleRate, { bitDepth: options.bitDepth === 16 ? 16 : 24, dither: false }) });
    }
  }
  return result;
}

/** The models an analysis will touch, so they can be checked (and fetched) before the audio is decoded. */
export function requiredModels(options) {
  const script = options.script ? parseScript(options.script) : null;
  const marked = options.turns?.length ? options.turns : script?.timed ? script.turns : null;
  const need = new Set();
  if (options.vocals) need.add('vocals');
  if (marked) {
    if (options.fill !== false && marked.some((t) => t.end !== null && t.end !== undefined)) need.add('segmentation').add('embedding');
  } else if (script?.turns.length) {
    need.add('aligner');
    if (script.turns.some((t) => !t.speaker)) need.add('segmentation').add('embedding');
  } else need.add('segmentation').add('embedding');
  return [...need];
}
