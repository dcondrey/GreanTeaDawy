import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  audioWindows,
  applyOps, createDefaultProject, rippleDelete, rollEdit, slipClip, adjacentAudio, envelopeEdgePoints, copyClipSettings, pasteClipSettings,
  formatTimecode, ticksToSamples, audioRoomTicks, envelopeValueAt, MAX_ENVELOPE_POINTS, PPQ, STEP
} from '../src/index.js';

const audio = (id, track, start, length, extra = {}) => ({ id, kind: 'audio', refId: `smp_${id}`, track, start, length, offset: 0, ...extra });

function project(clips, envelopes = {}) {
  let p = createDefaultProject();
  p = applyOps(p, [{ type: 'clip/add', clips }]);
  for (const [i, env] of Object.entries(envelopes)) p = applyOps(p, [{ type: 'track/update', index: Number(i), patch: { envelopes: env } }]);
  return p;
}
const clip = (p, id) => p.playlist.clips.find((c) => c.id === id);
const starts = (p) => Object.fromEntries(p.playlist.clips.map((c) => [c.id, c.start]));

test('ripple delete closes the gap on the removed clips\' tracks only, and leaves earlier clips and other tracks alone', () => {
  const p = project([audio('a', 0, 0, 100), audio('b', 0, 100, 100), audio('c', 0, 200, 100), audio('x', 1, 150, 100)]);
  const r = rippleDelete(p, ['b']);
  const q = applyOps(p, r.ops);
  assert.deepEqual(starts(q), { a: 0, c: 100, x: 150 });
  assert.equal(r.shifted, 1);
  assert.equal(r.span, 100);
  assert.equal(clip(q, 'c').offset, 0, 'source offset untouched');
  // a plain delete leaves the gap
  assert.deepEqual(starts(applyOps(p, [{ type: 'clip/remove', ids: ['b'] }])), { a: 0, c: 200, x: 150 });
});

test('ripple delete with allTracks moves every track by the span', () => {
  const p = project([audio('a', 0, 0, 100), audio('b', 0, 100, 100), audio('x', 1, 150, 100), audio('y', 1, 400, 50)]);
  const q = applyOps(p, rippleDelete(p, ['b'], { allTracks: true }).ops);
  assert.deepEqual(starts(q), { a: 0, x: 100, y: 300 }); // x starts inside the cut: it moves by the part of the cut before it
});

test('ripple delete merges several removed clips: gaps between them are kept, overlaps counted once', () => {
  const p = project([audio('a', 0, 0, 100), audio('b', 0, 100, 100), audio('c', 0, 150, 100), audio('d', 0, 300, 100), audio('e', 0, 500, 50)]);
  // b and c overlap (100-250 together); d sits in the 250-300 gap, e after everything
  const q = applyOps(p, rippleDelete(p, ['b', 'c']).ops);
  assert.deepEqual(starts(q), { a: 0, d: 150, e: 350 });
});

test('ripple delete: a clip straddling the cut stays, one starting inside the cut meets its start', () => {
  const p = project([audio('s', 0, 0, 1000), audio('g', 0, 100, 100), audio('in', 0, 150, 200)]);
  const q = applyOps(p, rippleDelete(p, ['g']).ops);
  assert.equal(clip(q, 's').start, 0);
  assert.equal(clip(q, 'in').start, 100 + 50 - 50, 'starts 50 ticks into the removed span: moves by those 50');
});

test('ripple delete moves envelope points: after the cut shift, inside it go, on its edges collapse onto the cut', () => {
  const env = { volume: [{ t: 50, v: 0.4 }, { t: 100, v: 0.5 }, { t: 150, v: 0.6 }, { t: 200, v: 0.7 }, { t: 300, v: 0.8 }] };
  const p = project([audio('a', 0, 0, 100), audio('b', 0, 100, 100), audio('c', 0, 200, 100)], { 0: env });
  const q = applyOps(p, rippleDelete(p, ['b']).ops);
  assert.deepEqual(q.playlist.tracks[0].envelopes.volume, [{ t: 50, v: 0.4 }, { t: 100, v: 0.5 }, { t: 100, v: 0.7 }, { t: 200, v: 0.8 }]);
  // envelopes: false leaves them (a plain clip move)
  const r = applyOps(p, rippleDelete(p, ['b'], { envelopes: false }).ops);
  assert.deepEqual(r.playlist.tracks[0].envelopes.volume, env.volume);
  // a track that carries no clip of the cut is not touched unless allTracks
  const p2 = project([audio('a', 0, 0, 100), audio('b', 0, 100, 100)], { 1: { volume: [{ t: 300, v: 0.3 }] } });
  assert.deepEqual(applyOps(p2, rippleDelete(p2, ['b']).ops).playlist.tracks[1].envelopes.volume, [{ t: 300, v: 0.3 }]);
  assert.deepEqual(applyOps(p2, rippleDelete(p2, ['b'], { allTracks: true }).ops).playlist.tracks[1].envelopes.volume, [{ t: 200, v: 0.3 }]);
});

test('ripple delete keeps fine-tick positions exact and replays deterministically (undo = the same ops again from the same state)', () => {
  const p = project([audio('a', 0, 0.5, 100.25), audio('b', 0, 100.75, 50.125), audio('c', 0, 200.5, 10)]);
  const r1 = rippleDelete(p, ['b']);
  const r2 = rippleDelete(p, ['b']);
  assert.deepEqual(r1.ops, r2.ops);
  const q = applyOps(p, r1.ops);
  assert.equal(clip(q, 'c').start, 200.5 - 50.125);
  assert.deepEqual(applyOps(p, r2.ops), q);
  assert.deepEqual(rippleDelete(p, ['nope']).ops, []);
});

test('ripple delete and master-track sections: they keep playing the same take audio, or the ripple is refused', () => {
  let p = project([audio('a', 0, 0, 100), audio('b', 0, 100, 100), audio('c', 0, 200, 200)]);
  p = applyOps(p, [{ type: 'track/update', index: 2, patch: { comp: true } }]);
  p = applyOps(p, [{ type: 'clip/add', clips: [{ id: 'sec', kind: 'section', refId: p.playlist.tracks[0].id, track: 2, start: 300, length: 80, offset: 300 }] }]);
  // what the section plays: the source clip and its ticks
  const heard = (q) => audioWindows(q).filter((w) => w.section?.id === 'sec').map((w) => [w.clip.id, w.into, w.until]);
  const before = heard(p);
  assert.deepEqual(before, [['c', 100, 180]]);
  // only the source track ripples: the section stays put on the master track and still plays c's ticks 100..180
  const q = applyOps(p, rippleDelete(p, ['b']).ops);
  assert.equal(clip(q, 'sec').start, 300);
  assert.equal(clip(q, 'sec').offset, 200);
  assert.deepEqual(heard(q), before);
  // every track ripples: the section moves left with the song and still plays the same audio
  const r = applyOps(p, rippleDelete(p, ['b'], { allTracks: true }).ops);
  assert.equal(clip(r, 'sec').start, 200);
  assert.deepEqual(heard(r), before);
  // removing audio the section plays is refused (nothing changes)
  assert.throws(() => rippleDelete(p, ['c']), /master-track section/);
  // a clip straddling the cut stays put, so a section reading it after the cut would hear other audio: refused
  let w = project([audio('long', 0, 50, 350), audio('short', 1, 0, 10)]);
  w = applyOps(w, [{ type: 'clip/add', clips: [audio('cut', 0, 100, 100)] }].map((o) => ({ ...o, clips: o.clips.map((c) => ({ ...c, track: 0 })) })), { });
  w = applyOps(w, [{ type: 'track/update', index: 2, patch: { comp: true } }]);
  w = applyOps(w, [{ type: 'clip/add', clips: [{ id: 'sw', kind: 'section', refId: w.playlist.tracks[0].id, track: 2, start: 250, length: 40, offset: 250 }] }]);
  assert.throws(() => rippleDelete(w, ['cut']), /doesn't move with the cut/);
  // removing the section itself is fine
  const s2 = applyOps(p, rippleDelete(p, ['sec']).ops);
  assert.equal(s2.playlist.clips.length, 3);
});

test('roll edit: the shared edge moves, the audio under both clips keeps its time', () => {
  const a = audio('a', 0, 0, 400, { offset: 0 });
  const b = audio('b', 0, 400, 400, { offset: 100 });
  const r = rollEdit(a, b, 350);
  assert.deepEqual(r.patches, [{ id: 'a', length: 350 }, { id: 'b', start: 350, length: 450, offset: 50 }]);
  const p = project([a, b]);
  const q = applyOps(p, [{ type: 'clip/update', clips: r.patches }]);
  // source time at any tick is unchanged: b's audio at tick 500 is still offset + (500 - start) = 200
  assert.equal(clip(q, 'b').offset + (500 - clip(q, 'b').start), 200);
  assert.equal(clip(q, 'a').start + clip(q, 'a').length, clip(q, 'b').start);
  // to the right: the right clip's offset grows
  const s = rollEdit(a, b, 450);
  assert.deepEqual(s.patches[1], { id: 'b', start: 450, length: 350, offset: 150 });
});

test('roll edit bounds: 1 tick of each clip, the right source start, the left source end (limit-1, limit, limit+1)', () => {
  const a = audio('a', 0, 0, 400);
  const b = audio('b', 0, 400, 400, { offset: 30 });
  assert.equal(rollEdit(a, b, 370).x, 370, 'limit');
  assert.equal(rollEdit(a, b, 369).x, 370, 'limit+1 clamps to the right clip\'s audio start (offset 30)');
  assert.equal(rollEdit(a, b, 371).x, 371, 'limit-1');
  assert.equal(rollEdit(a, b, -50).x, 370);
  assert.equal(rollEdit(a, b, 10000).x, 799, 'right clip keeps 1 tick');
  const room = (c) => (c.id === 'a' ? 20 : Infinity);
  assert.equal(rollEdit(a, b, 419, { room }).x, 419);
  assert.equal(rollEdit(a, b, 420, { room }).x, 420);
  assert.equal(rollEdit(a, b, 421, { room }).x, 420, 'the left clip has only 20 ticks of audio left');
  assert.equal(rollEdit(a, b, 400).patches.length, 0, 'no move, no patches');
  assert.equal(rollEdit(a, b, 0).x, 370);
  const short = audio('s', 0, 0, 1);
  const t = audio('t', 0, 1, 10, { offset: 5 });
  assert.equal(rollEdit(short, t, 0).x, 1, 'a 1-tick clip is not rolled away');
});

test('roll edit needs two audio clips meeting on one track', () => {
  const a = audio('a', 0, 0, 400);
  assert.equal(rollEdit(a, audio('b', 0, 401, 100), 400), null, 'a gap');
  assert.equal(rollEdit(a, audio('b', 1, 400, 100), 400), null, 'another track');
  assert.equal(rollEdit(a, { ...audio('b', 0, 400, 100), kind: 'pattern' }, 400), null);
  const b = audio('b', 0, 400, 100);
  const c = audio('c', 1, 400, 100);
  assert.equal(adjacentAudio([a, b, c], a, 'end').id, 'b');
  assert.equal(adjacentAudio([a, b, c], b, 'start').id, 'a');
  assert.equal(adjacentAudio([a, b, c], a, 'start'), null);
  assert.equal(adjacentAudio([a, c], a, 'end'), null);
});

test('slip moves the source under a fixed clip, bounded at 0 and the source end (limit-1, limit, limit+1)', () => {
  const c = audio('a', 0, 100, 200, { offset: 50 });
  const room = () => 30;
  assert.deepEqual(slipClip(c, 10), { id: 'a', offset: 60, by: 10 });
  assert.equal(slipClip(c, -49).offset, 1);
  assert.equal(slipClip(c, -50).offset, 0);
  assert.equal(slipClip(c, -51).offset, 0, 'cannot go before the start of the source');
  assert.equal(slipClip(c, 29, { room }).offset, 79);
  assert.equal(slipClip(c, 30, { room }).offset, 80);
  assert.equal(slipClip(c, 31, { room }).offset, 80, 'cannot go past the end of the source');
  assert.equal(slipClip(c, 0.3).offset, 50.2998046875, 'fine ticks');
  assert.equal(slipClip({ ...c, kind: 'pattern' }, 5), null);
  const p = project([c]);
  const q = applyOps(p, [{ type: 'clip/update', clips: [{ id: 'a', offset: slipClip(c, 10).offset }] }]);
  assert.deepEqual([clip(q, 'a').start, clip(q, 'a').length, clip(q, 'a').offset], [100, 200, 60]);
});

test('audioRoomTicks: the source past a clip\'s end, at its rate; unknown length = unlimited', () => {
  // 120 bpm: 2 s = 1 bar... 1 s = 192 ticks
  assert.equal(audioRoomTicks({ offset: 0, length: 100, rate: 1 }, 1, 120), 92);
  assert.equal(audioRoomTicks({ offset: 0, length: 100, rate: 2 }, 1, 120), 0);
  assert.equal(audioRoomTicks({ offset: 50, length: 142, rate: 1 }, 1, 120), 0);
  assert.equal(audioRoomTicks({ offset: 50, length: 142, rate: 1 }, undefined, 120), Infinity);
});

const tracksOf = (p) => p.playlist.tracks;

test('Shift+E: four points hold the current curve, so nothing changes until one moves', () => {
  const p = project([audio('a', 0, 96, 192)], { 0: { volume: [{ t: 0, v: 0.5 }, { t: 480, v: 0.9 }] } });
  const { ops, edges } = envelopeEdgePoints(tracksOf(p), [{ track: 0, from: 96, to: 288 }]);
  const q = applyOps(p, ops);
  const before = tracksOf(p)[0].envelopes.volume;
  const after = tracksOf(q)[0].envelopes.volume;
  assert.deepEqual(after.map((x) => x.t), [0, 96 - STEP / 2, 96, 288, 288 + STEP / 2, 480]);
  for (let t = 0; t <= 480; t += 7) assert.ok(Math.abs(envelopeValueAt(before, t) - envelopeValueAt(after, t)) < 1e-5, `curve unchanged at ${t}`);
  assert.deepEqual(edges[0].ts, [96, 288]);
  assert.equal(edges[0].param, 'volume');
  // raising the two inner points leaves the outside level
  const raised = after.map((x) => (x.t === 96 || x.t === 288 ? { ...x, v: 0.9 } : x));
  assert.equal(envelopeValueAt(raised, 96 - STEP / 2), after[1].v);
  assert.equal(envelopeValueAt(raised, 200), 0.9);
});

test('Shift+E without an envelope holds the resting value; pan too; a clip at 0 gets no point before it', () => {
  const p = project([audio('a', 0, 0, 96)]);
  const { ops } = envelopeEdgePoints(tracksOf(p), [{ track: 0, from: 0, to: 96 }], ['volume', 'pan']);
  const q = applyOps(p, ops);
  const env = tracksOf(q)[0].envelopes;
  assert.deepEqual(env.volume.map((x) => x.t), [0, 96, 96 + STEP / 2]);
  assert.deepEqual(env.pan.map((x) => x.v), [0.5, 0.5, 0.5]);
  assert.equal(ops.length, 1, 'one op per track: one undo step');
});

test('Shift+E reuses a point already on an edge, keeps points inside the ramp, merges adjacent clips and counts the limit', () => {
  const p = project([audio('a', 0, 96, 96), audio('b', 0, 192, 96)], { 0: { volume: [{ t: 96, v: 0.3 }, { t: 100, v: 0.6 }] } });
  const spans = [{ track: 0, from: 96, to: 192 }, { track: 0, from: 192, to: 288 }];
  const { ops } = envelopeEdgePoints(tracksOf(p), spans);
  const pts = applyOps(p, ops).playlist.tracks[0].envelopes.volume;
  assert.deepEqual(pts.map((x) => x.t), [84, 96, 100, 288, 300], 'merged into one span 96-288; the point on 96 is reused, 100 stays');
  assert.equal(pts.find((x) => x.t === 96).v, 0.3);
  // again: everything is there already
  assert.deepEqual(envelopeEdgePoints(tracksOf(applyOps(p, ops)), spans).ops, []);
  const full = Array.from({ length: MAX_ENVELOPE_POINTS - 3 }, (_, i) => ({ t: 1000 + i, v: 0.5 }));
  const f = project([audio('a', 0, 96, 96)], { 0: { volume: full } });
  assert.throws(() => envelopeEdgePoints(tracksOf(f), [{ track: 0, from: 96, to: 192 }]), /more than/);
  assert.deepEqual(envelopeEdgePoints(tracksOf(f), [{ track: 99, from: 0, to: 10 }]).ops, [], 'unknown track');
});

test('copy / paste clip settings: gain, fades and shapes, held to the clip, crossfade ends kept', () => {
  const src = audio('s', 0, 0, 400, { gain: 1.5, fadeIn: 100, fadeOut: 200, fadeInShape: 'log', fadeOutShape: 'scurve' });
  const settings = copyClipSettings(src);
  assert.deepEqual(settings, { gain: 1.5, fadeIn: 100, fadeOut: 200, fadeInShape: 'log', fadeOutShape: 'scurve' });
  assert.equal(copyClipSettings({ kind: 'pattern' }), null);
  const short = audio('t', 1, 0, 250);
  const [p1] = pasteClipSettings(settings, [short]);
  assert.deepEqual(p1, { id: 't', gain: 1.5, fadeIn: 100, fadeInShape: 'log', fadeOut: 150, fadeOutShape: 'scurve' });
  const xf = audio('u', 1, 0, 250, { fadeIn: 40, fadeInShape: 'exp' });
  const [p2] = pasteClipSettings(settings, [xf], { locked: () => ({ in: true }) });
  assert.deepEqual(p2, { id: 'u', gain: 1.5, fadeOut: 200, fadeOutShape: 'scurve' });
  assert.deepEqual(pasteClipSettings(settings, [{ ...short, kind: 'pattern' }]), []);
  assert.deepEqual(pasteClipSettings(null, [short]), []);
  const q = applyOps(project([short]), [{ type: 'clip/update', clips: [p1] }]);
  assert.equal(clip(q, 't').gain, 1.5);
});

test('fine time readout: m:ss.mmm and sample frames', () => {
  // 120 bpm: a tick is 1/192 s
  assert.equal(formatTimecode(0, 120), '0:00.000');
  assert.equal(formatTimecode(192, 120), '0:01.000');
  assert.equal(formatTimecode(192 * 61 + 96, 120), '1:01.500');
  assert.equal(formatTimecode(1, 120), '0:00.005');
  assert.equal(formatTimecode(-5, 120), '0:00.000');
  assert.equal(ticksToSamples(PPQ * 2, 120, 48000), 48000);
  assert.equal(ticksToSamples(1, 120, 44100), 230);
});
