// Speaker timelines: merging, naming clusters from labelled spans, overlap detection, snapping marked boundaries to quiet
// frames and cutting speaker-isolated stems. Segments are { speaker, start, end } in seconds. Pure JS (Node and browser).
import { parseScript } from './transcript.js';

const EPS = 1e-6;
const byStart = (a, b) => a.start - b.start || a.end - b.end;

/** Same-speaker segments closer than `gap` seconds become one; segments shorter than `min` go. Returns a new sorted list. */
export function mergeSegments(segments, { gap = 0.3, min = 0 } = {}) {
  const last = new Map();
  const out = [];
  for (const s of [...segments].sort(byStart)) {
    const prev = last.get(s.speaker);
    if (prev && s.start - prev.end <= gap) prev.end = Math.max(prev.end, s.end);
    else {
      const copy = { ...s };
      last.set(s.speaker, copy);
      out.push(copy);
    }
  }
  return out.filter((s) => s.end - s.start >= Math.max(min, EPS));
}

/** Seconds each speaker talks (overlapping turns of one speaker counted once), most talkative first. */
export function speakerStats(segments) {
  const per = new Map();
  for (const s of segments) (per.get(s.speaker) ?? per.set(s.speaker, []).get(s.speaker)).push(s);
  return [...per].map(([speaker, list]) => ({ speaker, seconds: mergeSegments(list, { gap: 0 }).reduce((t, s) => t + s.end - s.start, 0), turns: list.length }))
    .sort((a, b) => b.seconds - a.seconds);
}

/** Stretches where two or more speakers talk at once: [{ start, end, speakers }]. A sweep over the boundaries. */
export function overlapRegions(segments) {
  const events = [];
  for (const s of segments) { events.push([s.start, 1, s.speaker], [s.end, -1, s.speaker]); }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const active = new Map();
  const out = [];
  let from = 0;
  for (const [t, d, speaker] of events) {
    if (active.size > 1 && t - from > EPS) {
      const speakers = [...active.keys()];
      const prev = out[out.length - 1];
      if (prev && Math.abs(prev.end - from) < EPS && prev.speakers.join() === speakers.join()) prev.end = t;
      else out.push({ start: from, end: t, speakers });
    }
    const n = (active.get(speaker) || 0) + d;
    if (n > 0) active.set(speaker, n); else active.delete(speaker);
    from = t;
  }
  return out;
}

/**
 * Names for anonymous clusters from labelled spans: each cluster takes the name whose spans it overlaps most, every name
 * is used once (the strongest pairs first) and a pair needs at least `minOverlap` seconds. Returns Map(cluster → name);
 * clusters with no match are missing from it.
 */
export function matchSpeakers(clusters, labelled, { minOverlap = 0.3 } = {}) {
  const a = [...clusters].sort(byStart);
  const b = [...labelled].sort(byStart);
  const sums = new Map();
  let from = 0;
  for (const x of a) {
    while (from < b.length && b[from].end <= x.start) from++;
    for (let j = from; j < b.length && b[j].start < x.end; j++) {
      const o = Math.min(x.end, b[j].end) - Math.max(x.start, b[j].start);
      if (o <= 0) continue;
      const key = `${x.speaker}\u0000${b[j].speaker}`;
      sums.set(key, (sums.get(key) || 0) + o);
    }
  }
  const pairs = [...sums].map(([k, o]) => [...k.split('\u0000'), o]).filter((p) => p[2] >= minOverlap).sort((p, q) => q[2] - p[2]);
  const names = new Map();
  const taken = new Set();
  const byId = new Map(a.map((s) => [String(s.speaker), s.speaker]));
  for (const [cluster, name] of pairs) {
    if (names.has(byId.get(cluster)) || taken.has(name)) continue;
    names.set(byId.get(cluster), name);
    taken.add(name);
  }
  return names;
}

/** RMS level in dB for consecutive `hop`-second frames of the first channel (-120 for silence). */
export function levelEnvelope(channel, sampleRate, hop = 0.01) {
  const size = Math.max(1, Math.round(hop * sampleRate));
  const frames = Math.ceil(channel.length / size);
  const env = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    const end = Math.min(channel.length, (f + 1) * size);
    for (let i = f * size; i < end; i++) sum += channel[i] * channel[i];
    env[f] = sum > 0 ? 10 * Math.log10(sum / (end - f * size)) : -120;
  }
  return env;
}

/** The quietest moment within `radius` seconds of `t` (the nearest one among those within 2 dB of the minimum). */
function quietestNear(env, hop, t, radius) {
  const centre = Math.round(t / hop);
  const lo = Math.max(0, centre - Math.round(radius / hop));
  const hi = Math.min(env.length - 1, centre + Math.round(radius / hop));
  if (hi < lo) return t;
  const smooth = (i) => (env[Math.max(0, i - 1)] + env[i] + env[Math.min(env.length - 1, i + 1)]) / 3;
  let min = Infinity;
  for (let i = lo; i <= hi; i++) min = Math.min(min, smooth(i));
  let best = lo;
  for (let i = lo; i <= hi; i++) if (smooth(i) <= min + 2 && Math.abs(i - centre) < Math.abs(best - centre)) best = i;
  return (best + 0.5) * hop;
}

/**
 * Marked times are approximate: move every boundary to the quietest frame within `radius` seconds so a cut falls between
 * words, not inside one. A hand-over (one turn ends where the next starts, within `joined` seconds) moves as one cut; turns that
 * deliberately overlap keep their own edges. `env` comes from levelEnvelope with the same `hop`.
 */
export function snapSegments(segments, env, hop = 0.01, { radius = 0.35, joined = 0.6, minLength = 0.1 } = {}) {
  const segs = [...segments].sort(byStart).map((s) => ({ ...s }));
  const snap = (t) => quietestNear(env, hop, t, radius);
  const cutAlready = new Set(); // starts that moved together with the previous turn's end
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (!cutAlready.has(i)) s.start = snap(s.start);
    const next = segs[i + 1];
    if (next && next.start >= s.end - 0.05 && next.start - s.end <= joined && next.speaker !== s.speaker) {
      const cut = snap((s.end + next.start) / 2);
      s.end = cut;
      next.start = cut;
      cutAlready.add(i + 1);
    } else s.end = snap(s.end);
  }
  return segs.filter((s) => s.end - s.start >= minLength);
}

/**
 * A 0..1 gain per sample that is 1 inside the segments (widened by `pad` seconds each side) and ramps with a raised-cosine
 * fade of `fade` seconds at every edge. Segments that overlap or touch are joined first: however many marked turns cover
 * the same stretch, the audio is passed over once.
 */
export function segmentGain(length, sampleRate, segments, { fade = 0.01, pad = 0.03 } = {}) {
  const gain = new Float32Array(length);
  const f = Math.max(0, Math.round(fade * sampleRate));
  const spans = [];
  for (const s of [...segments].sort(byStart)) {
    const last = spans[spans.length - 1];
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else spans.push({ start: s.start, end: s.end });
  }
  for (const s of spans) {
    const a = Math.max(0, Math.floor((s.start - pad) * sampleRate));
    const b = Math.min(length, Math.ceil((s.end + pad) * sampleRate));
    if (b <= a) continue;
    const ramp = Math.min(f, (b - a) >> 1);
    for (let i = a; i < b; i++) {
      const edge = Math.min(i - a, b - 1 - i);
      const g = edge >= ramp ? 1 : 0.5 - 0.5 * Math.cos((Math.PI * (edge + 0.5)) / ramp);
      if (g > gain[i]) gain[i] = g;
    }
  }
  return gain;
}

/**
 * The audio of one speaker on the original timeline (same length, everything else silent), as new channels. `overlap`:
 * 'keep' leaves the stretches where others talk too in every speaker's stem, 'drop' silences them in all stems.
 */
export function isolateSpeaker(channels, sampleRate, segments, speaker, { overlap = 'keep', fade = 0.01, pad = 0.03 } = {}) {
  const length = channels[0]?.length || 0;
  const mine = segments.filter((s) => s.speaker === speaker);
  const gain = segmentGain(length, sampleRate, mine, { fade, pad });
  if (overlap === 'drop') {
    const shared = segmentGain(length, sampleRate, overlapRegions(segments), { fade, pad: 0 });
    for (let i = 0; i < length; i++) gain[i] *= 1 - shared[i];
  }
  return channels.map((c) => {
    const out = new Float32Array(length);
    for (let i = 0; i < length; i++) out[i] = c[i] * gain[i];
    return out;
  });
}

/** The models an analysis will touch, so they can be checked (and fetched) before the audio is decoded. */
export function requiredSpeechModels(options) {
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
