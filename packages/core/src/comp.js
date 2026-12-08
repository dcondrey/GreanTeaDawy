// The master (comp) track, as in Soundtrack Pro's Multitake Editor but across playlist tracks: a section on it plays a
// time range of another track's audio clips, and that range goes silent on the source track. Sections are clips
// (kind 'section'): refId = the source track's id, start/length = where it plays, offset = the source time its content
// starts at (offset === start keeps it in time), plus gain and fades. Crossfaded neighbours overlap like audio clips.
//
// Muting silences only the thing muted: a muted section or master track is silent but keeps its source range silent;
// a muted source track still plays through its sections (comping usually mutes the takes); a muted audio clip is
// silent everywhere. The master track's strip and envelopes shape its sections; the source track's do not.

import { crossfadesOf } from './overlaps.js';

/** The master (comp) track's index, or -1. */
export function compTrackIndex(project) {
  return project.playlist.tracks.findIndex((t) => t.comp);
}

/** Ops that add a master track after the last track (it gets index = the current track count). */
export function newMasterTrackOps(project, id) {
  return [
    { type: 'track/add', ids: [id], track: { name: 'Master track' } },
    { type: 'track/update', index: project.playlist.tracks.length, patch: { comp: true } }
  ];
}

const SECTION_GEOMETRY = ['start', 'length', 'offset', 'fadeIn', 'fadeOut', 'fadeInShape', 'fadeOutShape'];

/**
 * A comp, as ops: `regions` ([{ refId: a take's track id, start }] in time order, each running until the next one
 * starts and the last until `until`) become sections on master track `comp` that play their takes in time, replacing
 * what the master track played in that span.
 * The master track reads as regions meeting at boundaries (a crossfade's boundary is its centre): the span takes the
 * regions it covers and cuts back the ones at its edges. At each boundary the edit makes, a take meeting itself (same
 * slip, gain and mute) joins into one section, and anything else crossfades over `xf` ticks centred on the boundary:
 * two takes with `shape`, a take with itself linear (equal gain: no bump on the same audio). Boundaries the edit
 * leaves alone keep their crossfades.
 * Pure: returns { ops, ids: the section that plays each region, crossfades: how many it made, short: whether one had
 * to be shorter than xf (a region shorter than the crossfade) }.
 */
export function compOps(project, comp, regions, until, { xf = 0, shape = 'log', newId }) {
  const from = regions[0].start;
  const old = project.playlist.clips.filter((c) => c.kind === 'section' && c.track === comp);
  const nominal = new Map(old.map((c) => [c.id, { ns: c.start, ne: c.start + c.length }]));
  for (const x of crossfadesOf(old)) {
    const mid = x.start + Math.floor((x.end - x.start) / 2);
    nominal.get(x.left.id).ne = mid;
    nominal.get(x.right.id).ns = mid;
  }
  // a row is a region of the master track: its nominal span and its two edges, as they were (orig) or to be made
  const kept = (c, side) => (side === 'in'
    ? { orig: true, at: c.start, fade: c.fadeIn, shape: c.fadeInShape }
    : { orig: true, at: c.start + c.length, fade: c.fadeOut, shape: c.fadeOutShape });
  const made = (s) => ({ orig: false, fade: 0, shape: s });
  const row = (c, id, ns, ne, left, right) => ({ id, src: c, refId: c.refId, slip: c.offset - c.start, gain: c.gain, mute: !!c.mute, ns, ne, left, right });
  const rows = [];
  for (const c of old) {
    const { ns, ne } = nominal.get(c.id);
    if (ne <= from || ns >= until) {
      rows.push(row(c, c.id, ns, ne, kept(c, 'in'), kept(c, 'out')));
      continue;
    }
    if (ns < from) rows.push(row(c, c.id, ns, from, kept(c, 'in'), made(c.fadeOutShape)));
    if (ne > until) rows.push(row(c, ns < from ? newId() : c.id, until, ne, made(c.fadeInShape), kept(c, 'out')));
  }
  const pieces = [];
  const pieceOf = regions.map((r, i) => {
    const ne = i + 1 < regions.length ? regions[i + 1].start : until;
    const last = pieces[pieces.length - 1];
    if (last?.refId === r.refId) last.ne = ne;
    else pieces.push({ id: newId(), src: null, refId: r.refId, slip: 0, gain: 1, mute: false, ns: r.start, ne, left: made(shape), right: made(shape) });
    return pieces[pieces.length - 1];
  });

  const sameAudio = (a, b) => a.refId === b.refId && a.slip === b.slip;
  const meets = (a, b) => a.ne === b.ns && !(a.right.orig && b.left.orig); // a boundary this edit makes
  const joined = new Map(); // id of a row joined into its left neighbour -> that neighbour
  const list = [];
  for (const r of [...rows, ...pieces].sort((a, b) => a.ns - b.ns || a.ne - b.ne)) {
    const a = list[list.length - 1];
    if (a && meets(a, r) && sameAudio(a, r) && a.gain === r.gain && a.mute === r.mute) {
      a.ne = r.ne;
      a.right = r.right;
      joined.set(r.id, a);
    } else list.push(r);
  }
  let crossfades = 0;
  let short = false;
  for (let k = 1; k < list.length; k++) {
    const [a, b] = [list[k - 1], list[k]];
    if (!meets(a, b)) continue;
    // as long as the fades a and b keep at their other ends leave room for, and b can't start before its take does
    const keepIn = a.left.orig ? Math.max(0, a.left.at + a.left.fade - a.ns) : 0;
    const keepOut = b.right.orig ? Math.max(0, b.ne - (b.right.at - b.right.fade)) : 0;
    const want = Math.max(0, Math.min(xf, a.ne - a.ns - keepIn, b.ne - b.ns - keepOut));
    const early = Math.min(Math.floor(want / 2), b.ns + b.slip);
    const late = want - Math.floor(want / 2);
    const x = early + late;
    const s = sameAudio(a, b) ? 'linear' : shape;
    a.right = { orig: false, at: a.ne + late, fade: x, shape: s };
    b.left = { orig: false, at: b.ns - early, fade: x, shape: s };
    if (x > 0) crossfades++;
    if (x < xf) short = true;
  }

  const was = new Map(old.map((c) => [c.id, c]));
  const stay = new Set(list.map((r) => r.id));
  const remove = old.filter((c) => !stay.has(c.id)).map((c) => c.id);
  const update = [];
  const add = [];
  for (const r of list) {
    const start = r.left.at ?? r.ns;
    const length = (r.right.at ?? r.ne) - start;
    const fadeIn = Math.min(r.left.fade, length);
    const g = {
      start, length, offset: start + r.slip, fadeIn, fadeOut: Math.min(r.right.fade, length - fadeIn),
      fadeInShape: r.left.shape, fadeOutShape: r.right.shape
    };
    const c = was.get(r.id);
    if (!c) add.push({ ...r.src, id: r.id, kind: 'section', refId: r.refId, track: comp, gain: r.gain, mute: r.mute, ...g });
    else {
      const patch = Object.fromEntries(SECTION_GEOMETRY.filter((k) => c[k] !== g[k]).map((k) => [k, g[k]]));
      if (Object.keys(patch).length) update.push({ id: r.id, ...patch });
    }
  }
  const ops = [];
  if (remove.length) ops.push({ type: 'clip/remove', ids: remove });
  if (update.length) ops.push({ type: 'clip/update', clips: update });
  if (add.length) ops.push({ type: 'clip/add', clips: add });
  return { ops, ids: pieceOf.map((p) => (joined.get(p.id) || p).id), crossfades, short };
}

/** Index of the track a section takes its audio from, or -1 (missing, or the master track itself). */
export function sectionSource(project, section) {
  const i = project.playlist.tracks.findIndex((t) => t.id === section.refId);
  return i >= 0 && !project.playlist.tracks[i].comp ? i : -1;
}

/** [a, b) minus a sorted, merged list of ranges: the parts left, in order. */
function subtract(a, b, ranges) {
  const out = [];
  let at = a;
  for (const [x, y] of ranges) {
    if (y <= at) continue;
    if (x >= b) break;
    if (x > at) out.push([at, x]);
    at = Math.max(at, y);
  }
  if (at < b) out.push([at, b]);
  return out;
}

function merge(ranges) {
  const sorted = ranges.slice().sort((p, q) => p[0] - q[0]);
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else out.push([...r]);
  }
  return out;
}

const cache = new WeakMap();

/**
 * Every stretch of audio the song plays, for the engine: `{ clip, start, into, until, track, section }` plays the
 * audio clip's ticks [into, until) from song tick `start` through `track`'s strip; `section` (when set) is the master
 * track section it plays in, whose own gain and fades apply on top of the clip's. Projects are immutable, so the
 * list is computed once per project object.
 */
export function audioWindows(project) {
  let list = cache.get(project);
  if (list) return list;
  list = [];
  const { tracks, clips } = project.playlist;
  const comp = compTrackIndex(project);
  const sections = comp < 0 ? [] : clips.filter((c) => c.kind === 'section' && c.track === comp);
  const taken = new Map(); // source track index -> source tick ranges its sections play instead
  const sources = sections.map((s) => {
    const src = sectionSource(project, s);
    if (src >= 0) taken.set(src, [...(taken.get(src) || []), [s.offset, s.offset + s.length]]);
    return src;
  });
  for (const [k, ranges] of taken) taken.set(k, merge(ranges));
  for (const c of clips) {
    if (c.kind !== 'audio' || c.mute || tracks[c.track]?.mute || c.track === comp) continue;
    for (const [a, b] of subtract(c.start, c.start + c.length, taken.get(c.track) || [])) {
      list.push({ clip: c, start: a, into: a - c.start, until: b - c.start, track: c.track, section: null });
    }
  }
  if (comp >= 0 && !tracks[comp].mute) {
    sections.forEach((s, k) => {
      if (s.mute || sources[k] < 0) return;
      for (const c of clips) {
        if (c.kind !== 'audio' || c.mute || c.track !== sources[k]) continue;
        const a = Math.max(c.start, s.offset);
        const b = Math.min(c.start + c.length, s.offset + s.length);
        if (b > a) list.push({ clip: c, start: s.start + (a - s.offset), into: a - c.start, until: b - c.start, track: comp, section: s });
      }
    });
  }
  cache.set(project, list);
  return list;
}

/** Windows that start in [from, to). */
export function audioWindowsInRange(project, from, to) {
  return audioWindows(project).filter((w) => w.start >= from && w.start < to);
}

/** Windows sounding at tick t that started earlier (playback starting mid-window). */
export function audioWindowsCovering(project, t) {
  return audioWindows(project).filter((w) => w.start < t && w.start + (w.until - w.into) > t);
}

/**
 * What the engine plays of window `w` when playback reaches it at song tick `from` (at or after its start) and stops
 * at song tick `end` (the loop end): the clip's ticks [into, until), and the section-local tick at `into` (a section's
 * fades are counted from its own start). Null when nothing is left to play.
 */
export function windowSpan(w, from, end) {
  const skip = Math.max(0, from - w.start);
  const into = w.into + skip;
  const until = Math.min(w.until, w.into + (end - w.start));
  return until > into ? { into, until, sectionAt: w.section ? w.start - w.section.start + skip : 0 } : null;
}
