// Timeline edits on recorded audio, as pure functions that return ops (or clip patches) for the caller to dispatch:
// ripple delete, roll edit, slip, envelope points at clip edges (Shift+E), fine-time readouts, copy/paste of clip settings.
// A batch of these ops is one undo step and replays deterministically (no ids or randomness are involved).
import { PPQ, STEP, FINE_TICKS, fineTick, ticksToSeconds } from './constants.js';
import { TRACK_ENVELOPE_PARAMS, ENVELOPE_DEFAULTS, MAX_ENVELOPE_POINTS, envelopeValueAt } from './envelopes.js';
import { sectionSource } from './comp.js';

const FINE_KINDS = ['audio', 'section'];
/** Audio and section clips sit on fine ticks (1/1024 tick); every other kind stays on whole ticks. */
const quant = (c, v) => (FINE_KINDS.includes(c.kind) ? fineTick(v) : Math.round(v));
const r6 = (v) => Math.round(v * 1e6) / 1e6;

// ---------------------------------------------------------------- source room

/**
 * How many ticks of source audio lie past the end of an audio clip (0 when the clip already plays to the end of its
 * file; Infinity when the file's length is unknown). `offset` and `length` are in timeline ticks at the clip's rate.
 */
export function audioRoomTicks(clip, durationSeconds, bpm) {
  if (!(durationSeconds > 0)) return Infinity;
  const total = (durationSeconds * (bpm / 60) * PPQ) / (clip.rate || 1);
  return Math.max(0, Math.floor((total - clip.offset - clip.length) * FINE_TICKS) / FINE_TICKS);
}

// ---------------------------------------------------------------- ripple delete

/** Sorted, merged [start, end) intervals. */
function mergeIntervals(list) {
  const out = [];
  for (const [s, e] of [...list].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}
/** How much of the removed intervals lies before tick t: how far something at t moves left. */
const cutBefore = (iv, t) => iv.reduce((n, [s, e]) => n + Math.max(0, Math.min(t, e) - s), 0);
const insideCut = (iv, t) => iv.some(([s, e]) => t > s && t < e);

/**
 * Ripple delete: remove clips `ids` and close the gap they leave, as one batch of ops.
 *
 * Scope (one rule): by default only the tracks the removed clips were on ripple; `allTracks` ripples every track
 (the master comp track too) by the span of all the removed clips together.
 * On a track the removed spans are merged; a remaining clip starting at t moves left by the length of the removed
 * spans before t, so the clips after a cut keep their spacing. A clip that starts before a removed span and ends after
 * it (it straddles the cut) stays where it is. Audio source offsets are untouched: the audio under a clip does not
 * change, only where the clip sits. Master-track sections keep playing the same take audio: their source position
 * follows their source track's ripple, and a ripple removing audio a section plays is refused (throws). Envelope points on the rippled tracks move the same way (`envelopes`); points
 * strictly inside a removed span go with it, those on its edges collapse onto the cut.
 *
 * Returns { ops, removed (count), shifted (count of clips moved), span (ticks closed on the first affected track) }.
 */
export function rippleDelete(project, ids, { allTracks = false, envelopes = true } = {}) {
  const gone = new Set(ids);
  const clips = project.playlist.clips;
  const removed = clips.filter((c) => gone.has(c.id));
  if (!removed.length) return { ops: [], removed: 0, shifted: 0, span: 0 };
  const tracks = project.playlist.tracks;
  const spans = (list) => mergeIntervals(list.map((c) => [c.start, c.start + c.length]));
  const cuts = new Map(); // track index -> merged intervals
  if (allTracks) {
    const iv = spans(removed);
    tracks.forEach((_, i) => cuts.set(i, iv));
  } else {
    for (const t of new Set(removed.map((c) => c.track))) cuts.set(t, spans(removed.filter((c) => c.track === t)));
  }

  const updates = [];
  for (const c of clips) {
    if (gone.has(c.id)) continue;
    if (c.kind === 'section') {
      // a section plays its source track's ticks [offset, offset + length): it follows that audio when the source
      // track ripples, and its own place moves with the master track's cut
      const src = cuts.get(sectionSource(project, c));
      if (src?.some(([x, y]) => x < c.offset + c.length && y > c.offset)) {
        throw new Error(`Ripple delete would remove audio that master-track section at tick ${c.start} plays: re-comp or remove that section first`);
      }
      const shift = src ? cutBefore(src, c.offset) : 0;
      // the take audio under the section must all move by that shift: a clip straddling a cut stays put
      if (src && shift > 0) {
        const si = sectionSource(project, c);
        // a remaining clip moves by the cut before its start (one straddling a cut stays put)
        const stuck = clips.some((x) => x.track === si && x.kind === 'audio' && !gone.has(x.id)
          && x.start < c.offset + c.length && x.start + x.length > c.offset && cutBefore(src, x.start) !== shift);
        if (stuck) throw new Error(`Ripple delete would change the audio master-track section at tick ${c.start} plays (a clip under it doesn't move with the cut): re-comp or remove that section first`);
      }
      const offset = Math.max(0, quant(c, c.offset - shift));
      const own = cuts.get(c.track);
      const start = Math.max(0, quant(c, c.start - (own ? cutBefore(own, c.start) : 0)));
      if (offset !== c.offset || start !== c.start) updates.push({ id: c.id, start, offset });
      continue;
    }
    const iv = cuts.get(c.track);
    if (!iv) continue;
    const shift = cutBefore(iv, c.start);
    if (shift <= 0) continue;
    const start = Math.max(0, quant(c, c.start - shift));
    if (start !== c.start) updates.push({ id: c.id, start });
  }

  const ops = [{ type: 'clip/remove', ids: removed.map((c) => c.id) }];
  if (updates.length) ops.push({ type: 'clip/update', clips: updates });
  if (envelopes) {
    for (const [index, iv] of cuts) {
      const patch = {};
      for (const param of TRACK_ENVELOPE_PARAMS) {
        const pts = tracks[index]?.envelopes?.[param];
        if (!pts?.length) continue;
        const next = pts.filter((p) => !insideCut(iv, p.t)).map((p) => ({ t: Math.max(0, fineTick(p.t - cutBefore(iv, p.t))), v: p.v }));
        if (next.length !== pts.length || next.some((p, k) => p.t !== pts[k].t)) patch[param] = next;
      }
      if (Object.keys(patch).length) ops.push({ type: 'track/update', index, patch: { envelopes: patch } });
    }
  }
  const first = cuts.values().next().value;
  return { ops, removed: removed.length, shifted: updates.length, span: first ? first.reduce((n, [s, e]) => n + e - s, 0) : 0 };
}

// ---------------------------------------------------------------- roll edit

/** The audio clip meeting `clip` on its track at its 'end' (the next clip starts there) or 'start' (the previous one ends there). */
export function adjacentAudio(clips, clip, side = 'end') {
  if (clip?.kind !== 'audio') return null;
  const edge = side === 'end' ? clip.start + clip.length : clip.start;
  return clips.find((x) => x.id !== clip.id && x.kind === 'audio' && x.track === clip.track
    && Math.abs((side === 'end' ? x.start : x.start + x.length) - edge) < 1 / FINE_TICKS) || null;
}

/**
 * Roll edit: move the boundary shared by two adjacent audio clips (`left` ends where `right` starts) to tick `to`.
 * The left clip is trimmed or extended at its end, the right one at its start, with its source offset moved by as much,
 * so the audio under both stays where it was in time and the pair still butts exactly. The boundary is held to
 * at least 1 tick of each clip, to the start of the right clip's source (offset 0) and, when `room(left)` is finite,
 * to the end of the left clip's source. Returns { x, min, max, patches } with the clamped boundary, or null when the
 * clips are not two audio clips meeting on one track.
 */
export function rollEdit(left, right, to, { room = () => Infinity } = {}) {
  if (!left || !right || left.kind !== 'audio' || right.kind !== 'audio' || left.track !== right.track) return null;
  const edge = left.start + left.length;
  if (Math.abs(edge - right.start) >= 1 / FINE_TICKS) return null;
  const end = right.start + right.length;
  const min = Math.min(edge, Math.max(left.start + 1, right.start - right.offset));
  const max = Math.max(edge, Math.min(end - 1, edge + room(left)));
  const x = Math.min(max, Math.max(min, fineTick(Number.isFinite(to) ? to : edge)));
  const patches = x === edge ? [] : [
    { id: left.id, length: x - left.start },
    { id: right.id, start: x, length: end - x, offset: fineTick(right.offset + (x - right.start)) }
  ];
  return { x, min, max, patches };
}

// ---------------------------------------------------------------- slip

/**
 * Slip: move the source audio inside an audio clip without moving the clip. `by` ticks later plays the source `by`
 * ticks further in (the audio shifts left under the clip; negative the other way). The offset stays at 0 or more and
 * at most `room(clip)` ticks past where it is (the end of the source, when known). Returns { id, offset, by } with the
 * clamped shift, or null for anything but an audio clip.
 */
export function slipClip(clip, by, { room = () => Infinity } = {}) {
  if (clip?.kind !== 'audio') return null;
  const shift = Math.min(room(clip), Math.max(-clip.offset, Number.isFinite(by) ? by : 0));
  const offset = Math.max(0, fineTick(clip.offset + shift));
  return { id: clip.id, offset, by: offset - clip.offset };
}

// ---------------------------------------------------------------- envelope points at clip edges (Shift+E)

/**
 * Shift+E: add envelope points at the edges of spans (clips or a Timeslice selection) so a phrase can be raised or
 * lowered without moving the automation around it. Each span gets four points on every param: just outside each
 * edge (`ramp` ticks away) and on the edge itself, all on the curve as it is now, so the sound does not change until
 * a point is moved; move the two inner ones and the outer ones keep the surrounding level. A point already at a tick
 * is reused. Spans of one track closer than two ramps merge (adjacent clips share their meeting edge).
 *
 * spans: [{ track, from, to }]; params: envelope params. Returns { ops, edges: [{ track, param, ts, points }] } where
 * ts are the inner edge ticks (to select) and points the resulting envelope; throws when an envelope would exceed
 * MAX_ENVELOPE_POINTS.
 */
export function envelopeEdgePoints(tracks, spans, params = ['volume'], { ramp = STEP / 2 } = {}) {
  const byTrack = new Map();
  for (const s of spans) {
    if (!tracks[s.track] || !(s.to > s.from)) continue;
    byTrack.set(s.track, [...(byTrack.get(s.track) || []), [fineTick(s.from), fineTick(s.to)]]);
  }
  const ops = [];
  const edges = [];
  for (const [track, list] of [...byTrack].sort((a, b) => a[0] - b[0])) {
    const merged = [];
    for (const [a, b] of list.sort((x, y) => x[0] - y[0])) {
      const last = merged[merged.length - 1];
      if (last && a - last[1] < 2 * ramp) last[1] = Math.max(last[1], b);
      else merged.push([a, b]);
    }
    const patch = {};
    for (const param of params) {
      if (!TRACK_ENVELOPE_PARAMS.includes(param)) continue;
      const old = tracks[track].envelopes?.[param] || [];
      const rest = ENVELOPE_DEFAULTS[param];
      const have = new Set(old.map((p) => p.t));
      const add = [];
      const inner = [];
      for (const [a, b] of merged) {
        inner.push(a, b);
        for (const t of [a - ramp, a, b, b + ramp].map(fineTick)) {
          if (t < 0 || have.has(t)) continue;
          have.add(t);
          add.push({ t, v: r6(envelopeValueAt(old, t, rest)) });
        }
      }
      if (!add.length) continue;
      const points = [...old, ...add].sort((p, q) => p.t - q.t); // stable: a point that was there stays first
      if (points.length > MAX_ENVELOPE_POINTS) throw new Error(`The ${param} envelope of track ${track + 1} would hold more than ${MAX_ENVELOPE_POINTS} points`);
      patch[param] = points;
      edges.push({ track, param, ts: inner, points });
    }
    if (Object.keys(patch).length) ops.push({ type: 'track/update', index: track, patch: { envelopes: patch } });
  }
  return { ops, edges };
}

// ---------------------------------------------------------------- clip settings copy / paste

/** The settings of an audio clip or section that Paste Settings carries: gain, fade lengths and shapes. */
export function copyClipSettings(clip) {
  if (!clip || !FINE_KINDS.includes(clip.kind)) return null;
  return {
    gain: clip.gain ?? 1,
    fadeIn: clip.fadeIn || 0,
    fadeOut: clip.fadeOut || 0,
    fadeInShape: clip.fadeInShape || 'linear',
    fadeOutShape: clip.fadeOutShape || 'linear'
  };
}

/**
 * clip/update patches that give `clips` the copied settings. Fade lengths are held to the clip (the fade-in at most
 * its length, the fade-out at most what is left). `locked(clip)` -> { in, out } marks the ends that belong to a
 * crossfade: they keep their fade, so a paste never leaves half a crossfade.
 */
export function pasteClipSettings(settings, clips, { locked = () => ({}) } = {}) {
  if (!settings) return [];
  const out = [];
  for (const c of clips) {
    if (!FINE_KINDS.includes(c.kind)) continue;
    const lock = locked(c) || {};
    const patch = { id: c.id, gain: settings.gain };
    const fadeIn = lock.in ? Math.min(c.fadeIn || 0, c.length) : Math.min(settings.fadeIn, c.length);
    const fadeOut = lock.out ? c.fadeOut || 0 : Math.min(settings.fadeOut, Math.max(0, c.length - fadeIn));
    if (!lock.in) { patch.fadeIn = fadeIn; patch.fadeInShape = settings.fadeInShape; }
    if (!lock.out) { patch.fadeOut = fadeOut; patch.fadeOutShape = settings.fadeOutShape; }
    out.push(patch);
  }
  return out;
}

// ---------------------------------------------------------------- fine time readout

/** "m:ss.mmm" for a tick position at a tempo (rounded to the millisecond; never negative). */
export function formatTimecode(ticks, bpm) {
  const ms = Math.max(0, Math.round(ticksToSeconds(ticks, bpm) * 1000));
  const m = Math.floor(ms / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${m}:${String(s).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
}

/** The sample frame at a tick position at a tempo and sample rate. */
export function ticksToSamples(ticks, bpm, sampleRate) {
  return Math.max(0, Math.round(ticksToSeconds(ticks, bpm) * sampleRate));
}
