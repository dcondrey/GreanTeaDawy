import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyProject, applyOps, crossfadesOf, PPQ } from '@greanteadawy/core';
import { planReplacement, planStemPlacement, replacementIds } from '../src/replacePlan.js';

const BPM = 120;
const TPS = (BPM / 60) * PPQ; // ticks per second
const project = (clip = {}) => applyOps(createEmptyProject({ bpm: BPM }), [{
  type: 'clip/add', clips: [{ id: 'c1', kind: 'audio', refId: 'SRC', track: 0, start: 100, length: Math.round(10 * TPS), offset: 0, gain: 0.8, fadeIn: 5, fadeOut: 7, ...clip }]
}]);
const job = (range, span = { start: range.start - 0.05, end: range.end + 0.05 }, extra = {}) => ({ jobId: 'job-1', sourceId: 'SRC', sampleId: 'CONV', range, span, ...extra });
const audible = (p) => p.playlist.clips.filter((c) => c.kind === 'audio' && !c.mute).sort((a, b) => a.start - b.start);
/** Which sample plays at timeline tick `t` (the clip on top at the end of a crossfade is ignored: midpoints only). */
const playing = (p, t) => audible(p).filter((c) => c.start <= t && t < c.start + c.length).map((c) => c.refId);

test('a replaced passage in the middle: original around it, converted over it, crossfaded both sides, one batch', () => {
  const p0 = project();
  const plan = planReplacement({ project: p0, clipId: 'c1', job: job({ start: 3, end: 6 }) });
  assert.equal(plan.already, false);
  const p1 = applyOps(p0, plan.ops);
  const [left, conv, tail] = audible(p1);
  assert.deepEqual([left.id, conv.refId, tail.refId], ['c1', 'CONV', 'SRC']);
  assert.equal(crossfadesOf(p1.playlist.clips).length, 2, 'both joins are crossfades by the fades model');
  // the converted audio plays the passage where the source did: its sample second maps to the same tick
  assert.ok(Math.abs(conv.start + (0 - conv.offset) - (100 + (3 - 0.05) * TPS)) < 1, 'converted sample starts at 2.95 s of the source');
  assert.equal(playing(p1, Math.round(100 + 4.5 * TPS)).join(), 'CONV', 'only the converted voice in the middle');
  assert.equal(playing(p1, Math.round(100 + 1 * TPS)).join(), 'SRC');
  assert.equal(playing(p1, Math.round(100 + 8 * TPS)).join(), 'SRC');
  // the original clip's own edge fades and gain are kept where they still apply
  assert.equal(left.fadeIn, 5);
  assert.equal(tail.fadeOut, 7);
  assert.equal(tail.gain, 0.8);
  // the tail picks up the source exactly where the converted passage ends
  assert.ok(Math.abs(tail.offset - (tail.start - 100)) < 1e-6, 'tail audio is still in sync with the source');
  // one clip/update + one clip/add + nothing else: a single dispatch is a single undo step
  assert.deepEqual(plan.ops.map((o) => o.type), ['clip/update', 'clip/add']);
});

test('range at the clip start, at its end and covering all of it', () => {
  const p0 = project();
  const atStart = applyOps(p0, planReplacement({ project: p0, clipId: 'c1', job: job({ start: 0, end: 2 }, { start: 0, end: 2.05 }) }).ops);
  assert.deepEqual(audible(atStart).map((c) => c.refId), ['CONV', 'SRC']);
  assert.equal(audible(atStart)[0].start, 100);
  assert.equal(audible(atStart)[0].fadeIn, 5, 'the clip\'s own fade-in goes with the start');
  const atEnd = applyOps(p0, planReplacement({ project: p0, clipId: 'c1', job: job({ start: 8, end: 10 }, { start: 7.95, end: 10 }) }).ops);
  assert.deepEqual(audible(atEnd).map((c) => c.refId), ['SRC', 'CONV']);
  assert.equal(audible(atEnd).at(-1).fadeOut, 7);
  const whole = applyOps(p0, planReplacement({ project: p0, clipId: 'c1', job: job({ start: 0, end: 10 }, { start: 0, end: 10 }) }).ops);
  assert.deepEqual(audible(whole).map((c) => [c.refId, c.start, c.length]), [['CONV', 100, Math.round(10 * TPS)]]);
});

test('applying a job twice changes nothing; the second plan says so', () => {
  const p0 = project();
  const plan = planReplacement({ project: p0, clipId: 'c1', job: job({ start: 3, end: 6 }) });
  const p1 = applyOps(p0, plan.ops);
  const again = planReplacement({ project: p1, clipId: 'c1', job: job({ start: 3, end: 6 }) });
  assert.equal(again.already, true);
  assert.deepEqual(again.ops, []);
  assert.ok(p1.playlist.clips.some((c) => c.id === replacementIds('job-1').converted));
});

test('refused: a clip that plays another sample, a sped-up clip, a range outside the clip, a missing or non-audio clip', () => {
  const p0 = project();
  const bad = (p, over, re) => assert.throws(() => planReplacement({ project: p, clipId: 'c1', job: { ...job({ start: 3, end: 6 }), ...over } }), re);
  bad(p0, { sourceId: 'OTHER' }, /different sample/);
  bad(project({ rate: 2 }), {}, /rate is not 1/);
  bad(p0, { range: { start: 9, end: 11 } }, /not inside/);
  assert.throws(() => planReplacement({ project: p0, clipId: 'nope', job: job({ start: 3, end: 6 }) }), /not found/);
  // a clip that starts later in its sample (offset) maps the range through the offset
  const off = project({ offset: Math.round(2 * TPS), length: Math.round(5 * TPS) }); // plays 2..7 s of the sample
  bad(off, { range: { start: 1, end: 3 } }, /not inside/);
  const ok = applyOps(off, planReplacement({ project: off, clipId: 'c1', job: job({ start: 3, end: 4 }) }).ops);
  assert.equal(audible(ok).length, 3);
});

test('stems land where the source clip plays, on new tracks, with the source muted: one batch', () => {
  const p0 = project({ offset: 30, rate: 1, fadeIn: 9 });
  const plan = planStemPlacement({ project: p0, clipId: 'c1', jobId: 'sep-1', stems: { vocals: 'V', accompaniment: 'A' } });
  const p1 = applyOps(p0, plan.ops);
  const src = p1.playlist.clips.find((c) => c.id === 'c1');
  const [v, a] = ['V', 'A'].map((id) => p1.playlist.clips.find((c) => c.refId === id));
  assert.equal(src.mute, true);
  for (const s of [v, a]) assert.deepEqual([s.start, s.length, s.offset, s.gain, s.fadeIn, s.fadeOut], [src.start, src.length, src.offset, src.gain, src.fadeIn, src.fadeOut]);
  assert.notEqual(v.track, a.track);
  assert.ok(v.track > 0 && a.track > 0, 'new tracks, other tracks untouched');
  assert.equal(planStemPlacement({ project: p1, clipId: 'c1', jobId: 'sep-1', stems: { vocals: 'V', accompaniment: 'A' } }).already, true);
});
