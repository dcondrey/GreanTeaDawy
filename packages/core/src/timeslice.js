// Edits across a Timeslice selection (Soundtrack Pro's Timeslice tool): the ticks [from, to) on some playlist tracks.
// They work on clips with fades of their own: audio clips and master track sections.

import { crossfadeBetween } from './overlaps.js';

const end = (c) => c.start + c.length;
const hasFades = (c) => c.kind === 'audio' || c.kind === 'section';
const sameAudio = (a, b) => a.kind === 'section' && b.kind === 'section' && a.refId === b.refId && a.offset - a.start === b.offset - b.start;

/** The selected tracks' clips with fades, per track, in time order. */
function byTrack(clips, tracks) {
  const out = new Map();
  for (const c of clips) if (hasFades(c) && tracks.has(c.track)) out.set(c.track, [...(out.get(c.track) || []), c]);
  for (const list of out.values()) list.sort((a, b) => a.start - b.start || end(a) - end(b));
  return out;
}

/**
 * Crossfade across the selection (Soundtrack Pro's F): on each selected track, two neighbouring clips that meet inside
 * [from, to) (one ending where, or after, the other starts) crossfade over exactly that stretch: the earlier one runs on
 * to `to`, the later one starts at `from`, both fading over it. Each must reach past the selection on its own side,
 * and have audio to cover it: `room(c)` says how far c's audio goes on past its end (sections: as far as their take).
 * An existing crossfade keeps its shapes; a new one gets `shape`, or linear between two stretches of one take.
 * Pure: returns the clip/update patches ([{ id, ...fields }]).
 */
export function crossfadeAcross(clips, tracks, from, to, { shape = 'log', room = () => Infinity } = {}) {
  const x = to - from;
  const patches = [];
  if (x <= 0) return patches;
  for (const list of byTrack(clips, tracks).values()) {
    for (let i = 0; i + 1 < list.length; i++) {
      const [a, b] = [list[i], list[i + 1]];
      if (!(a.start < from && end(a) >= from && b.start <= to && end(b) > to && end(a) < end(b))) continue;
      if (to - end(a) > room(a) || b.offset - (b.start - from) < 0) continue; // no audio to cover the stretch
      const kept = crossfadeBetween(a, b);
      const s = sameAudio(a, b) ? 'linear' : shape;
      const aLen = to - a.start;
      const bLen = end(b) - from;
      patches.push(
        { id: a.id, length: aLen, fadeOut: x, fadeOutShape: kept ? a.fadeOutShape : s, fadeIn: Math.min(a.fadeIn || 0, aLen - x) },
        { id: b.id, start: from, offset: b.offset + (from - b.start), length: bLen, fadeIn: x, fadeInShape: kept ? b.fadeInShape : s, fadeOut: Math.min(b.fadeOut || 0, bLen - x) }
      );
      i++; // b's start is taken: it can't also crossfade into the next one across the same stretch
    }
  }
  return patches;
}

/**
 * Trim to the selection (Soundtrack Pro's Option-Z): the selected tracks' clips that reach into [from, to) keep only
 * that part; a fade on a side that is cut away goes with it. Pure: returns the clip/update patches.
 */
export function trimAcross(clips, tracks, from, to) {
  const patches = [];
  for (const list of byTrack(clips, tracks).values()) {
    for (const c of list) {
      const s = Math.max(c.start, from);
      const e = Math.min(end(c), to);
      if (e <= s || (s === c.start && e === end(c))) continue;
      const length = e - s;
      const fadeIn = s > c.start ? 0 : Math.min(c.fadeIn || 0, length);
      patches.push({ id: c.id, start: s, offset: c.offset + (s - c.start), length, fadeIn, fadeOut: e < end(c) ? 0 : Math.min(c.fadeOut || 0, length - fadeIn) });
    }
    // a crossfade that loses one side's fade loses the other's too: a lone half would fade against nothing
    const patch = new Map(patches.map((q) => [q.id, q]));
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length && list[j].start < end(list[i]); j++) {
        const x = crossfadeBetween(list[i], list[j]);
        if (!x) continue;
        const l = patch.get(x.left.id);
        const r = patch.get(x.right.id);
        if (l?.fadeOut === 0 && r && r.fadeIn) r.fadeIn = 0;
        else if (r?.fadeIn === 0 && l && l.fadeOut) l.fadeOut = 0;
      }
    }
  }
  return patches;
}

/**
 * Two clips meeting at a transition point (a ends where b starts) grown into a crossfade of about `x` ticks centred on
 * it, as far as their audio allows (`room(a)`: audio past a's end; b can't start before its audio). Pure: returns the
 * clip/update patches, or [] when there is no room at all.
 */
export function centredCrossfade(a, b, x, { shape = 'log', room = () => Infinity } = {}) {
  // b starts `early` sooner and a runs on `late` longer; each clip's fades must still fit in it
  const early = Math.max(0, Math.min(Math.floor(x / 2), b.offset, a.length - (a.fadeIn || 0)));
  const late = Math.max(0, Math.min(x - Math.floor(x / 2), room(a), b.length - (b.fadeOut || 0)));
  const len = early + late;
  if (!len) return [];
  const s = sameAudio(a, b) ? 'linear' : shape;
  return [
    { id: a.id, length: a.length + late, fadeOut: len, fadeOutShape: s },
    { id: b.id, start: b.start - early, offset: b.offset - early, length: b.length + early, fadeIn: len, fadeInShape: s }
  ];
}
