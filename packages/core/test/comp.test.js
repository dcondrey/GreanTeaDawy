import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createEmptyProject, applyOps, normalizeProject, summarizeProject, audioWindows, audioWindowsInRange, audioWindowsCovering,
  windowSpan, compTrackIndex, compOps
} from '../src/index.js';

/** Tracks 1-3 hold takes (one audio clip each, bars 1-4 = ticks 0-1536), track 4 is the master track. */
function comped(sections = [], more = []) {
  let p = createEmptyProject({ name: "Comp" });
  const ids = p.playlist.tracks.map((t) => t.id);
  const take = (track) => ({ id: `take${track}`, kind: 'audio', refId: `smp${track}`, track, start: 0, length: 1536 });
  p = applyOps(p, [
    { type: 'clip/add', clips: [take(0), take(1), take(2)] },
    { type: 'track/update', index: 3, patch: { comp: true } },
    { type: 'clip/add', clips: sections.map(([id, src, start, length, extra = {}]) => ({ id, kind: 'section', refId: ids[src], track: 3, start, length, offset: start, ...extra })) },
    ...more
  ]);
  return { p, ids };
}
const spans = (p) => audioWindows(p).map((w) => [w.clip.id, w.start, w.into, w.until, w.track, w.section?.id ?? null]);

test('the master track: one per project, empty when made, holds only sections that take audio from another track', () => {
  const { p, ids } = comped();
  assert.equal(compTrackIndex(p), 3);
  assert.throws(() => applyOps(p, [{ type: 'track/update', index: 4, patch: { comp: true } }]), /already the master track/);
  assert.throws(() => applyOps(createEmptyProject(), [
    { type: 'clip/add', clip: { kind: 'audio', refId: 's', track: 2, start: 0, length: 96 } },
    { type: 'track/update', index: 2, patch: { comp: true } }
  ]), /has clips/);
  const section = { id: 's1', kind: 'section', refId: ids[0], track: 3, start: 0, length: 384, offset: 0 };
  assert.throws(() => applyOps(p, [{ type: 'clip/add', clip: { ...section, track: 1 } }]), /go on the master track \(track 4\)/);
  assert.throws(() => applyOps(p, [{ type: 'clip/add', clip: { ...section, refId: ids[3] } }]), /another playlist track/);
  assert.throws(() => applyOps(p, [{ type: 'clip/add', clip: { ...section, refId: 'nope' } }]), /another playlist track/);
  assert.throws(() => applyOps(p, [{ type: 'clip/add', clip: { kind: 'audio', refId: 's', track: 3, start: 0, length: 96 } }]), /holds only sections/);
  assert.throws(() => applyOps(p, [{ type: 'track/update', index: 3, patch: { comp: false } }, { type: 'clip/add', clip: { ...section, track: 0 } }]), /need a master track/);
  const q = applyOps(p, [{ type: 'clip/add', clip: { ...section, rate: 2, fadeOut: 24, fadeOutShape: 'log' } }]);
  const s = q.playlist.clips.find((c) => c.id === 's1');
  assert.equal(s.rate, undefined);
  assert.deepEqual([s.fadeOut, s.fadeOutShape, s.gain], [24, 'log', 1]);
  assert.throws(() => applyOps(q, [{ type: 'clip/update', clips: [{ id: 's1', track: 0 }] }]), /go on the master track/);
  assert.throws(() => applyOps(q, [{ type: 'clip/update', clips: [{ id: 'take0', track: 3 }] }]), /holds only sections/);
  assert.deepEqual(applyOps(q, [{ type: 'clip/update', clips: [{ id: 's1', fadeIn: 48, gain: 0.5 }] }]).playlist.clips.find((c) => c.id === 's1').fadeIn, 48);
  // an ordinary track again: its sections go with the flag (one op, one undo step)
  const r = applyOps(q, [{ type: 'track/update', index: 3, patch: { comp: false } }]);
  assert.equal(compTrackIndex(r), -1);
  assert.equal(r.playlist.clips.some((c) => c.kind === 'section'), false);
});

test('normalize keeps one master track, drops sections that are not on it or have no source, keeps media clips', () => {
  const { p, ids } = comped([['s1', 0, 0, 384]]);
  const raw = structuredClone(p);
  raw.playlist.tracks[5].comp = true; // a second flag
  raw.playlist.clips.push({ id: 'stray', kind: 'section', refId: ids[1], track: 2, start: 0, length: 96, offset: 0 });
  raw.playlist.clips.push({ id: 'orphan', kind: 'section', refId: 'gone', track: 3, start: 0, length: 96, offset: 0 });
  let n = normalizeProject(raw);
  assert.deepEqual(n.playlist.tracks.map((t, i) => (t.comp ? i : null)).filter((i) => i !== null), [3]);
  assert.deepEqual(n.playlist.clips.filter((c) => c.kind === 'section').map((c) => c.id), ['s1']);
  // a flagged track holding an audio clip keeps the clip and stops being the master track
  raw.playlist.clips.push({ id: 'media', kind: 'audio', refId: 'x', track: 3, start: 0, length: 96 });
  n = normalizeProject(raw);
  assert.equal(compTrackIndex(n), 5);
  assert.ok(n.playlist.clips.some((c) => c.id === 'media'));
  assert.equal(n.playlist.clips.some((c) => c.kind === 'section'), false);
});

test('playback windows: a section plays its source range on the master track and silences it on the source', () => {
  assert.deepEqual(spans(comped().p).map((w) => w.slice(0, 4)), [['take0', 0, 0, 1536], ['take1', 0, 0, 1536], ['take2', 0, 0, 1536]]);
  // bars 2-3 of take 1 move to the master track
  const { p } = comped([['s1', 0, 384, 768]]);
  assert.deepEqual(spans(p), [
    ['take0', 0, 0, 384, 0, null], ['take0', 1152, 1152, 1536, 0, null],
    ['take1', 0, 0, 1536, 1, null], ['take2', 0, 0, 1536, 2, null],
    ['take0', 384, 384, 1152, 3, 's1']
  ]);
  // crossfaded neighbours from two takes: each take is silent over its own section, overlap included
  const x = comped([['a', 0, 0, 816, { fadeOut: 96 }], ['b', 1, 720, 816, { fadeIn: 96 }]]).p;
  assert.deepEqual(spans(x), [
    ['take0', 816, 816, 1536, 0, null], ['take1', 0, 0, 720, 1, null], ['take2', 0, 0, 1536, 2, null],
    ['take0', 0, 0, 816, 3, 'a'], ['take1', 720, 720, 1536, 3, 'b']
  ]);
});

test('playback windows: a source clip starting mid-section, a slipped section, and the mute rules', () => {
  // the source clip starts at bar 3, inside a section over bars 1-4: the section plays it from its own start
  const late = comped([['s', 0, 0, 1536]], [{ type: 'clip/update', clips: [{ id: 'take0', start: 768, length: 384 }] }]).p;
  assert.deepEqual(spans(late).filter((w) => w[5]), [['take0', 768, 0, 384, 3, 's']]);
  // slipped: the section at bar 3 plays the source's bar 1 (offset 0), and bar 1 is what goes silent on the source
  const slip = comped([['s', 0, 768, 384, { offset: 0 }]]).p;
  assert.deepEqual(spans(slip).filter((w) => w[0] === 'take0'), [['take0', 384, 384, 1536, 0, null], ['take0', 768, 0, 384, 3, 's']]);
  const base = [['s', 0, 384, 768]];
  const sourceOnly = [['take0', 0, 0, 384, 0, null], ['take0', 1152, 1152, 1536, 0, null]];
  // master track muted, or the section muted: silent, and its source range stays silent
  const mutedComp = comped(base, [{ type: 'track/update', index: 3, patch: { mute: true } }]).p;
  assert.deepEqual(spans(mutedComp).filter((w) => w[0] === 'take0'), sourceOnly);
  const mutedSection = comped([['s', 0, 384, 768, { mute: true }]]).p;
  assert.deepEqual(spans(mutedSection).filter((w) => w[0] === 'take0'), sourceOnly);
  // the source track muted: its sections still play (comping mutes the takes)
  const mutedTake = comped(base, [{ type: 'track/update', index: 0, patch: { mute: true } }]).p;
  assert.deepEqual(spans(mutedTake).filter((w) => w[0] === 'take0'), [['take0', 384, 384, 1152, 3, 's']]);
  // a muted audio clip is silent everywhere
  const mutedClip = comped(base, [{ type: 'clip/update', clips: [{ id: 'take0', mute: true }] }]).p;
  assert.deepEqual(spans(mutedClip).filter((w) => w[0] === 'take0'), []);
});

test('scheduling: windows starting in a range, windows covering a tick, and the part left to play before the loop end', () => {
  const { p } = comped([['s1', 0, 384, 768, { fadeIn: 48 }]]);
  assert.deepEqual(audioWindowsInRange(p, 300, 400).map((w) => [w.clip.id, w.start]), [['take0', 384]]);
  assert.deepEqual(audioWindowsCovering(p, 500).map((w) => [w.clip.id, w.start, w.section?.id ?? null]), [['take1', 0, null], ['take2', 0, null], ['take0', 384, 's1']]);
  const w = audioWindowsCovering(p, 500).find((x) => x.section);
  // started at tick 500 (116 into the section), stopping at a loop end at tick 1000
  assert.deepEqual(windowSpan(w, 500, 1000), { into: 500, until: 1000, sectionAt: 116 });
  assert.deepEqual(windowSpan(w, 384, 4000), { into: 384, until: 1152, sectionAt: 0 });
  assert.equal(windowSpan(w, 384, 384), null);
  const own = audioWindows(p).find((x) => x.clip.id === 'take0' && x.start === 1152);
  assert.deepEqual(windowSpan(own, 1152, 1300), { into: 1152, until: 1300, sectionAt: 0 });
});

test('get_project lists the master track and what each section plays and silences', () => {
  const { p } = comped([['s1', 0, 384, 768, { fadeIn: 48, fadeInShape: 'log' }], ['s2', 1, 768, 384, { offset: 0 }]]);
  const text = summarizeProject(p);
  assert.match(text, /Track 4 \(MASTER TRACK\): section of track 1 \(silent there; log fade in 2 steps\) bars 2–3 \[s1\]; section of track 2 from its bar 1 \(silent there\) bar 3 \[s2\]/);
});

/** Apply a comp of `regions` ([take index, start]) up to `until` on comped()'s master track (track 4). */
function comp(p, ids, regions, until, xf, prefix = 'n') {
  let n = 0;
  const r = compOps(p, 3, regions.map(([take, start]) => ({ refId: ids[take], start })), until, { xf, shape: 'log', newId: () => `${prefix}${++n}` });
  return { ...r, p: applyOps(p, r.ops) };
}
const layout = (p, ids) => p.playlist.clips.filter((c) => c.kind === 'section').sort((a, b) => a.start - b.start)
  .map((c) => [c.id, ids.indexOf(c.refId), c.start, c.length, c.offset, c.fadeIn, c.fadeOut, c.fadeInShape, c.fadeOutShape]);

test('comping: regions crossfade centred on their boundaries; a re-comp on those boundaries leaves no slivers and keeps the crossfades it does not touch', () => {
  const { p: base, ids } = comped();
  // takes A B A B over bars 1-4, 8-tick crossfades
  const first = comp(base, ids, [[0, 0], [1, 384], [0, 768], [1, 1152]], 1536, 8);
  assert.deepEqual([first.ids, first.crossfades, first.short], [['n1', 'n2', 'n3', 'n4'], 3, false]);
  assert.deepEqual(layout(first.p, ids), [
    ['n1', 0, 0, 388, 0, 0, 8, 'log', 'log'],
    ['n2', 1, 380, 392, 380, 8, 8, 'log', 'log'],
    ['n3', 0, 764, 392, 764, 8, 8, 'log', 'log'],
    ['n4', 1, 1148, 388, 1148, 8, 0, 'log', 'log']
  ]);
  // bar 2 from take C with 16-tick crossfades: the bar-2 section goes, its neighbours meet C at the same boundaries,
  // and the A-B crossfade at bar 4 keeps its 8 ticks
  const again = comp(first.p, ids, [[2, 384]], 768, 16, 'm');
  assert.deepEqual(again.ops.map((o) => o.type), ['clip/remove', 'clip/update', 'clip/add']);
  assert.deepEqual(layout(again.p, ids), [
    ['n1', 0, 0, 392, 0, 0, 16, 'log', 'log'],
    ['m1', 2, 376, 400, 376, 16, 16, 'log', 'log'],
    ['n3', 0, 760, 396, 760, 16, 8, 'log', 'log'],
    ['n4', 1, 1148, 388, 1148, 8, 0, 'log', 'log']
  ]);
  // bar 2 from take A: A meets itself on both sides and continues as one section (no crossfade, no +3 dB bump)
  const joined = comp(first.p, ids, [[0, 384]], 768, 8, 'j');
  assert.deepEqual([joined.ids, joined.crossfades], [['n1'], 0]);
  assert.deepEqual(layout(joined.p, ids), [['n1', 0, 0, 1156, 0, 0, 8, 'log', 'log'], ['n4', 1, 1148, 388, 1148, 8, 0, 'log', 'log']]);
  // consecutive regions of one take are one section
  assert.deepEqual(layout(comp(base, ids, [[0, 0], [0, 384]], 768, 8).p, ids), [['n1', 0, 0, 768, 0, 0, 0, 'log', 'log']]);
});

test('comping inside a section splits it; one take at two gains crossfades linear; a short region shortens its crossfade', () => {
  const { p, ids } = comped([['s', 0, 0, 1152, { gain: 0.5 }]]);
  const r = comp(p, ids, [[0, 384]], 768, 8);
  assert.deepEqual(layout(r.p, ids), [
    ['s', 0, 0, 388, 0, 0, 8, 'linear', 'linear'],
    ['n2', 0, 380, 392, 380, 8, 8, 'linear', 'linear'],
    ['n1', 0, 764, 388, 764, 8, 0, 'linear', 'linear']
  ]);
  assert.deepEqual(r.p.playlist.clips.filter((c) => c.kind === 'section').map((c) => c.gain), [0.5, 1, 0.5]);
  const empty = comped();
  const short = comp(empty.p, empty.ids, [[0, 0], [1, 384]], 388, 8);
  assert.equal(short.short, true);
  assert.deepEqual(layout(short.p, empty.ids), [['n1', 0, 0, 386, 0, 0, 4, 'log', 'log'], ['n2', 1, 382, 6, 382, 4, 0, 'log', 'log']]);
});
