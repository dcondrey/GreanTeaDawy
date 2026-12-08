// Audio clips landing on other audio clips of their track, as in Soundtrack Pro's overlap modes. A crossfade is not an
// object of its own: it is two clips overlapping partly, the earlier one's fade-out and the later one's fade-in both
// spanning the overlap (so it plays, renders and exports like any two fades).

const end = (c) => c.start + c.length;
const isAudio = (c) => c?.kind === 'audio' || c?.kind === 'section'; // sections crossfade like audio clips

export const OVERLAP_MODES = ['crossfade', 'truncate', 'mix'];

/** The crossfade between two clips, or null: audio on one track, overlapping partly, both fades spanning the overlap. */
export function crossfadeBetween(a, b) {
  if (!isAudio(a) || !isAudio(b) || a.id === b.id || a.track !== b.track) return null;
  const [l, r] = a.start <= b.start ? [a, b] : [b, a];
  if (!(l.start < r.start && r.start < end(l) && end(l) < end(r))) return null;
  const len = end(l) - r.start;
  return l.fadeOut === len && r.fadeIn === len ? { left: l, right: r, start: r.start, end: end(l) } : null;
}

/** Every crossfade among these clips, in track and time order. */
export function crossfadesOf(clips) {
  const tracks = new Map();
  for (const c of clips) if (isAudio(c)) tracks.set(c.track, [...(tracks.get(c.track) || []), c]);
  const out = [];
  for (const t of [...tracks.keys()].sort((a, b) => a - b)) {
    const list = tracks.get(t).sort((a, b) => a.start - b.start);
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length && list[j].start < end(list[i]); j++) {
        const x = crossfadeBetween(list[i], list[j]);
        if (x) out.push(x);
      }
    }
  }
  return out;
}

/**
 * What an edit of audio clips does to the audio clips of their tracks, by the playlist's overlap mode:
 * - crossfade: a partial overlap becomes a crossfade (a new one gets `shape`, a re-made one keeps its shapes);
 * - truncate: the overlapped part of the clip underneath is cut;
 * - mix: both play.
 * In crossfade and truncate a clip landing inside another splits it around itself, and one covering another removes
 * it. In every mode a crossfade whose two clips no longer overlap the same way loses its fades. A clip's fades never
 * add up to more than the clip: a new crossfade shortens the fade at the clip's other end if it must.
 *   before: every clip before the edit; after: the clips the edit changed or added, as they will be;
 *   newId(): an id for each piece a split makes.
 * Pure: returns { update: Map(id → patch), add: [clips], remove: [ids] } for the caller to dispatch with the edit
 * itself (one undo step); `update` may patch the edited clips too.
 */
export function resolveOverlaps(before, after, mode, { newId, shape = 'log' } = {}) {
  const movers = new Set(after.map((c) => c.id));
  const prev = new Map(before.map((c) => [c.id, c]));
  const now = new Map(before.map((c) => [c.id, { ...c }]));
  for (const c of after) now.set(c.id, { ...c });
  const update = new Map();
  const added = new Map();
  const removed = new Set();
  const remade = new Set(); // "left|right" pairs that were crossfades before the edit
  const touch = (c, patch) => {
    Object.assign(c, patch);
    if (!added.has(c.id)) update.set(c.id, { ...update.get(c.id), ...patch });
  };
  const room = (c, len, side) => {
    // a new crossfade of `len` at one end leaves at most the rest of the clip for the fade at the other end
    const other = side === 'out' ? 'fadeIn' : 'fadeOut';
    return (c[other] || 0) > c.length - len ? { [other]: Math.max(0, c.length - len) } : {};
  };

  // crossfades the edit pulled apart lose their fades (a crossfade re-made below keeps its shapes)
  for (const m of after) {
    const old = prev.get(m.id);
    if (!isAudio(old)) continue;
    for (const o of before) {
      const x = crossfadeBetween(old, o);
      if (!x || crossfadeBetween(now.get(m.id), now.get(o.id))) continue;
      const l = now.get(x.left.id);
      const r = now.get(x.right.id);
      touch(l, { fadeOut: 0 });
      touch(r, { fadeIn: 0 });
      remade.add(`${l.id}|${r.id}`);
    }
  }
  if (mode !== 'crossfade' && mode !== 'truncate') return { update, add: [], remove: [] };

  const crossfade = (l, r) => {
    const len = end(l) - r.start;
    const kept = remade.has(`${l.id}|${r.id}`) || !!crossfadeBetween(prev.get(l.id), prev.get(r.id));
    touch(l, { fadeOut: len, ...(!kept && { fadeOutShape: shape }), ...room(l, len, 'out') });
    touch(r, { fadeIn: len, ...(!kept && { fadeInShape: shape }), ...room(r, len, 'in') });
  };
  for (const id of movers) {
    const m = now.get(id);
    if (!isAudio(m)) continue;
    for (const s of [...now.values(), ...added.values()]) {
      if (movers.has(s.id) || removed.has(s.id) || !isAudio(s) || s.track !== m.track) continue;
      if (Math.min(end(m), end(s)) <= Math.max(m.start, s.start)) continue; // no overlap
      if (m.start <= s.start && end(m) >= end(s)) {
        // covered: gone
        if (added.has(s.id)) added.delete(s.id);
        else { removed.add(s.id); update.delete(s.id); }
      } else if (s.start < m.start && end(m) < end(s)) {
        // landed inside: the part after it becomes a clip of its own
        const tail = { ...s, id: newId(), start: end(m), length: end(s) - end(m), offset: s.offset + (end(m) - s.start), fadeIn: 0 };
        added.set(tail.id, tail);
        touch(s, { length: m.start - s.start, fadeOut: 0, ...room({ ...s, length: m.start - s.start }, 0, 'out') });
      } else if (s.start < m.start) {
        // on its end
        if (mode === 'crossfade') crossfade(s, m);
        else touch(s, { length: m.start - s.start, fadeOut: 0, ...room({ ...s, length: m.start - s.start }, 0, 'out') });
      } else if (mode === 'crossfade') {
        crossfade(m, s); // on its start
      } else {
        const d = end(m) - s.start;
        touch(s, { start: s.start + d, offset: s.offset + d, length: s.length - d, fadeIn: 0, ...room({ ...s, length: s.length - d }, 0, 'in') });
      }
    }
  }
  return { update, add: [...added.values()], remove: [...removed] };
}
