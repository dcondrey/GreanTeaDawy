// Track envelopes: volume and pan keyframes for a playlist track across the whole song, edited in envelope rows under
// the track (as in Soundtrack Pro). Points are { t: song tick, v: 0..1 }. They shape the audio clips on that track
// only: pattern notes play through their channel's mixer insert, which automation clips control.
import { num, fineTick } from './constants.js';

export const TRACK_ENVELOPE_PARAMS = ['volume', 'pan'];
export const MAX_ENVELOPE_POINTS = 1024;

// v maps linearly to dB, so a drag moves the level evenly and a ramp between two points glides in dB.
// v = 0 is silence; 0.1 of travel = 6 dB, with 0 dB at 0.9.
export const ENVELOPE_DB_MIN = -54;
export const ENVELOPE_DB_MAX = 6;
const DB_RANGE = ENVELOPE_DB_MAX - ENVELOPE_DB_MIN;

/** Level in dB of a volume envelope value (-Infinity at 0). */
export function envelopeDb(v) {
  return v > 0 ? ENVELOPE_DB_MIN + DB_RANGE * Math.min(1, v) : -Infinity;
}

/** Linear gain of a volume envelope value: 1 at 0 dB, 0 at v = 0. */
export function envelopeGain(v) {
  return v > 0 ? 10 ** (envelopeDb(v) / 20) : 0;
}

/** Envelope value for a level in dB: ENVELOPE_DB_MIN or lower is silence, above ENVELOPE_DB_MAX is clamped. */
export function dbToEnvelope(db) {
  if (!(db > ENVELOPE_DB_MIN)) return 0;
  return Math.min(1, (db - ENVELOPE_DB_MIN) / DB_RANGE);
}

/** 0 dB: the level of a track without an envelope. */
export const ENVELOPE_UNITY = dbToEnvelope(0);

/** Pan position of a pan envelope value: -1 (left) .. 1 (right), 0 at v = 0.5. */
export function envelopePan(v) {
  return Math.max(-1, Math.min(1, 2 * v - 1));
}

/** Pan envelope value for a position -1 (left) .. 1 (right). */
export function panToEnvelope(pan) {
  return (Math.max(-1, Math.min(1, pan)) + 1) / 2;
}

/** Where each envelope rests without points: 0 dB, centre. */
export const ENVELOPE_DEFAULTS = { volume: ENVELOPE_UNITY, pan: 0.5 };

/** "0 dB", "-7.5 dB", "+3 dB" or "silent". */
export function formatEnvelopeDb(v) {
  const db = envelopeDb(v);
  if (db === -Infinity) return 'silent';
  const r = Math.round(db * 10) / 10 || 0;
  return `${r > 0 ? '+' : ''}${r} dB`;
}

/** "C", "L 40%" or "R 100%". */
export function formatEnvelopePan(v) {
  const pct = Math.round(envelopePan(v) * 100);
  return pct ? `${pct < 0 ? 'L' : 'R'} ${Math.abs(pct)}%` : 'C';
}

/** A value as people read it: dB for volume, L/C/R for pan. */
export function formatEnvelopeValue(param, v) {
  return param === 'pan' ? formatEnvelopePan(v) : formatEnvelopeDb(v);
}

/** Whole ticks >= 0, values 0..1, sorted by time (stable, so a vertical step keeps its order), at most MAX_ENVELOPE_POINTS. */
export function sanitizeEnvelope(points, param = 'volume') {
  if (!Array.isArray(points)) return [];
  const rest = ENVELOPE_DEFAULTS[param] ?? ENVELOPE_UNITY;
  return points.slice(0, MAX_ENVELOPE_POINTS)
    .filter((p) => p && typeof p === 'object')
    .map((p) => ({ t: Math.max(0, fineTick(num(p.t, 0))), v: Math.round(num(p.v, rest, 0, 1) * 1e6) / 1e6 }))
    .sort((a, b) => a.t - b.t);
}

/** A track's envelopes with only known params that have points, or null when none is left. */
export function normalizeEnvelopes(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const param of TRACK_ENVELOPE_PARAMS) {
    const pts = sanitizeEnvelope(raw[param], param);
    if (pts.length) out[param] = pts;
  }
  return Object.keys(out).length ? out : null;
}

/** Value at a song tick: linear between points, the first/last point's value before/after them, `rest` without points. */
export function envelopeValueAt(points, tick, rest = ENVELOPE_UNITY) {
  if (!points?.length) return rest;
  if (tick <= points[0].t) return points[0].v;
  const last = points.length - 1;
  if (tick >= points[last].t) return points[last].v;
  // invariant: points[lo].t < tick <= points[hi].t
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t < tick) lo = mid;
    else hi = mid;
  }
  const a = points[lo];
  const b = points[hi];
  return a.v + (b.v - a.v) * ((tick - a.t) / (b.t - a.t));
}

const r6 = (v) => Math.round(v * 1e6) / 1e6;

/** The value arriving at a tick: the first point there if there is one (a vertical step's foot), else the curve's. */
function valueBefore(points, t, rest) {
  const k = points.findIndex((p) => p.t >= t);
  return k >= 0 && points[k].t === t ? points[k].v : envelopeValueAt(points, t, rest);
}

/** The value just after a tick: the last point there if there is one (the top of a vertical step), else the curve's. */
function valueAfter(points, t, rest) {
  let k = points.length - 1;
  while (k >= 0 && points[k].t > t) k--;
  return k >= 0 && points[k].t === t ? points[k].v : envelopeValueAt(points, t, rest);
}

/** Closed spans [s, e], sorted, with overlapping or touching ones joined. */
function joinSpans(list) {
  const out = [];
  for (const [s, e] of [...list].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

/** The parts of closed spans `a` outside the spans `b`. */
function spansMinus(a, b) {
  let parts = a;
  for (const [bs, be] of b) {
    parts = parts.flatMap(([s, e]) => [s < bs && [s, Math.min(e, bs)], e > be && [Math.max(s, be), e]].filter((x) => x && x[1] > x[0]));
  }
  return parts;
}

/** Drop the points added at span edges (never the user's own, marked `own`) that don't change the curve. */
function tidy(list) {
  const pts = list.filter((p, i) => p.own || list[i - 1]?.t !== p.t || list[i + 1]?.t !== p.t); // at a tick only its first and last value count
  const eq = (a, b) => Math.abs(a - b) <= 1e-6;
  const redundant = (i) => {
    const [a, p, b] = [pts[i - 1], pts[i], pts[i + 1]];
    if ((a?.t === p.t && eq(a.v, p.v)) || (b?.t === p.t && eq(b.v, p.v))) return true;
    if (!a) return b ? (b.t === p.t ? p.t <= 0 : eq(b.v, p.v)) : false; // nothing plays before tick 0
    if (!b) return a.t < p.t && eq(a.v, p.v);
    return a.t < p.t && p.t < b.t && eq(p.v, a.v + ((b.v - a.v) * (p.t - a.t)) / (b.t - a.t));
  };
  for (let i = 0; i < pts.length;) {
    if (!pts[i].own && redundant(i)) {
      pts.splice(i, 1);
      i = Math.max(0, i - 1);
    } else i++;
  }
  return pts.map(({ t, v }) => ({ t, v }));
}

/**
 * Envelope f rebuilt around `pieces` (sorted closed spans that don't overlap): a landing piece takes its carried points,
 * a vacated one becomes a straight line to whatever follows it, and the curve stays exactly as it was everywhere else.
 */
function rebuild(f, pieces, rest) {
  const out = [];
  let from = -Infinity;
  pieces.forEach((q, k) => {
    const next = pieces[k + 1];
    const touches = next?.s === q.e;
    for (const p of f) if (p.t > from && p.t < q.s) out.push({ ...p, own: true });
    if (q.s > from) out.push({ t: q.s, v: r6(valueBefore(f, q.s, rest)) }); // the curve arriving at the piece
    if (q.points) {
      out.push(...q.points);
      if (!touches) out.push({ t: q.e, v: r6(valueAfter(f, q.e, rest)) }); // and leaving it
    } else out.push({ t: q.e, v: touches ? next.points[0].v : r6(valueAfter(f, q.e, rest)) });
    from = q.e;
  });
  for (const p of f) if (p.t > from) out.push({ ...p, own: true });
  return tidy(out);
}

/**
 * The envelope points that go with clips being moved or copied (Soundtrack Pro's "Select Envelope Points With Clips"
 * mode). `spans` are the clips' places before the edit, [{ track, start, end }] in ticks; they all move `shift` ticks
 * and `dTrack` tracks (a group moves as one). On each track and envelope, a span holding points carries the curve over
 * it (its values at both edges and the points inside) to its new place, where it replaces whatever was there; a moved
 * (not copied) span leaves a straight line between its ends behind. The curve outside the old and new spans stays
 * exactly as it was, and a span without points carries nothing. Pure: returns the track/update patches
 * [{ index, envelopes: { volume | pan: points | null } }], or null when an envelope would hold more than
 * MAX_ENVELOPE_POINTS (the points then stay where they are).
 */
export function envelopesWithClips(tracks, spans, shift, dTrack, { copy = false } = {}) {
  if (!shift && !dTrack) return [];
  const byTrack = new Map();
  for (const { track, start, end } of spans) if (end > start) byTrack.set(track, [...(byTrack.get(track) || []), [start, end]]);
  const patches = new Map();
  for (const param of TRACK_ENVELOPE_PARAMS) {
    const rest = ENVELOPE_DEFAULTS[param];
    const curve = (i) => tracks[i]?.envelopes?.[param] || [];
    const leave = new Map();
    const land = new Map();
    // all read from the envelopes as they are, so a chain (track 1 -> 2 while 2 -> 3) moves each track's own points
    for (const [track, list] of byTrack) {
      const f = curve(track);
      for (const [s, e] of joinSpans(list)) {
        if (!f.some((p) => p.t >= s && p.t <= e)) continue;
        const points = [
          { t: s + shift, v: r6(valueAfter(f, s, rest)) },
          ...f.filter((p) => p.t > s && p.t < e).map((p) => ({ t: p.t + shift, v: p.v, own: true })),
          { t: e + shift, v: r6(valueBefore(f, e, rest)) }
        ];
        if (!copy) leave.set(track, [...(leave.get(track) || []), [s, e]]);
        land.set(track + dTrack, [...(land.get(track + dTrack) || []), { s: s + shift, e: e + shift, points }]);
      }
    }
    for (const track of new Set([...leave.keys(), ...land.keys()])) {
      const f = curve(track);
      const landing = land.get(track) || [];
      const vacated = spansMinus(leave.get(track) || [], landing.map((q) => [q.s, q.e])).map(([s, e]) => ({ s, e }));
      const pts = rebuild(f, [...landing, ...vacated].sort((a, b) => a.s - b.s), rest);
      if (pts.length > MAX_ENVELOPE_POINTS) return null;
      if (pts.length === f.length && pts.every((p, i) => p.t === f[i].t && p.v === f[i].v)) continue;
      patches.set(track, { ...patches.get(track), [param]: pts.length ? pts : null });
    }
  }
  return [...patches].map(([index, envelopes]) => ({ index, envelopes }));
}

/**
 * Ticks in [from, to) where playback sets the envelope: a regular grid (so dB glides stay smooth under linear
 * gain ramps) plus every point (so corners land exactly).
 */
export function envelopeTicks(points, from, to, step) {
  const out = [];
  for (let t = Math.ceil(from / step) * step; t < to; t += step) out.push(t);
  for (const p of points || []) if (p.t >= from && p.t < to) out.push(p.t);
  return [...new Set(out)].sort((a, b) => a - b);
}
