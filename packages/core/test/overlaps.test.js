import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveOverlaps, crossfadesOf, crossfadeBetween } from '../src/index.js';

const audio = (id, start, length, more = {}) => ({
  id, kind: 'audio', refId: 'smp', track: 0, start, length, offset: 0, mute: false,
  gain: 1, fadeIn: 0, fadeOut: 0, fadeInShape: 'linear', fadeOutShape: 'linear', rate: 1, ...more
});
let n = 0;
const run = (before, after, mode = 'crossfade') => {
  const r = resolveOverlaps(before, after, mode, { newId: () => `new${++n}`, shape: 'log' });
  return { ...r, patch: (id) => r.update.get(id) };
};
/** The clips after the edit and its resolution, as the playlist would hold them. */
const apply = (before, after, r) => {
  const byId = new Map(before.map((c) => [c.id, c]));
  for (const c of after) byId.set(c.id, c);
  for (const [id, p] of r.update) byId.set(id, { ...byId.get(id), ...p });
  for (const id of r.remove) byId.delete(id);
  return [...byId.values(), ...r.add];
};

test('crossfade mode: a clip dragged onto the end or the start of another crossfades over the overlap', () => {
  const a = audio('a', 0, 100);
  let r = run([a, audio('m', 300, 100)], [audio('m', 60, 100)]);
  assert.deepEqual(r.patch('a'), { fadeOut: 40, fadeOutShape: 'log' });
  assert.deepEqual(r.patch('m'), { fadeIn: 40, fadeInShape: 'log' });
  const x = crossfadesOf(apply([a, audio('m', 300, 100)], [audio('m', 60, 100)], r));
  assert.deepEqual(x.map((c) => [c.left.id, c.right.id, c.start, c.end]), [['a', 'm', 60, 100]]);
  r = run([audio('m', 300, 100), audio('s', 60, 140)], [audio('m', 0, 100)]);
  assert.deepEqual([r.patch('m'), r.patch('s')], [{ fadeOut: 40, fadeOutShape: 'log' }, { fadeIn: 40, fadeInShape: 'log' }]);
});

test('a crossfade pulled apart loses the fades on both clips; one moved but still overlapping keeps its shapes', () => {
  const a = audio('a', 0, 100, { fadeOut: 40, fadeOutShape: 'scurve' });
  const m = audio('m', 60, 100, { fadeIn: 40, fadeInShape: 'exp' });
  assert.ok(crossfadeBetween(a, m));
  for (const mode of ['crossfade', 'truncate', 'mix']) {
    const r = run([a, m], [{ ...m, start: 200 }], mode);
    assert.deepEqual([r.patch('a'), r.patch('m')], [{ fadeOut: 0 }, { fadeIn: 0 }], mode);
  }
  const r = run([a, m], [{ ...m, start: 70 }]);
  assert.deepEqual([r.patch('a'), r.patch('m')], [{ fadeOut: 30 }, { fadeIn: 30 }]);
  // both moved together: still the same crossfade, nothing to do
  assert.equal(run([a, m], [{ ...a, start: 10 }, { ...m, start: 70 }]).update.size, 0);
  // into another track: gone, and nothing new there
  assert.deepEqual(run([a, m], [{ ...m, track: 1 }]).patch('a'), { fadeOut: 0 });
});

test('truncate mode cuts the overlapped part of the clip underneath', () => {
  let r = run([audio('s', 0, 100, { fadeOut: 20 }), audio('m', 300, 100)], [audio('m', 60, 100)], 'truncate');
  assert.deepEqual(r.patch('s'), { length: 60, fadeOut: 0 });
  assert.equal(r.patch('m'), undefined);
  r = run([audio('s', 60, 140, { offset: 5, fadeIn: 10 }), audio('m', 300, 100)], [audio('m', 0, 100)], 'truncate');
  assert.deepEqual(r.patch('s'), { start: 100, offset: 45, length: 100, fadeIn: 0 });
});

test('a clip landing inside another splits it (its audio continues after), one covering another removes it', () => {
  for (const mode of ['crossfade', 'truncate']) {
    const s = audio('s', 0, 300, { offset: 10, fadeIn: 20, fadeOut: 30, fadeOutShape: 'exp', gain: 0.5 });
    const r = run([s, audio('m', 500, 50)], [audio('m', 100, 50)], mode);
    assert.deepEqual(r.patch('s'), { length: 100, fadeOut: 0 }, mode);
    assert.equal(r.add.length, 1);
    const tail = r.add[0];
    assert.deepEqual([tail.start, tail.length, tail.offset, tail.fadeIn, tail.fadeOut, tail.fadeOutShape, tail.gain], [150, 150, 160, 0, 30, 'exp', 0.5]);
    const gone = run([audio('s', 100, 50), audio('m', 500, 100)], [audio('m', 80, 100)], mode);
    assert.deepEqual([gone.remove, gone.update.size], [['s'], 0]);
  }
  // a second clip of the same edit covering the piece the first one split off: the piece is never made
  const r = run([audio('s', 0, 300), audio('m', 500, 20), audio('k', 600, 200)], [audio('m', 100, 20), audio('k', 110, 200)]);
  assert.deepEqual(r.add, []);
});

test('mix mode, other tracks, other kinds: overlaps are left alone', () => {
  assert.equal(run([audio('s', 0, 100), audio('m', 300, 100)], [audio('m', 60, 100)], 'mix').update.size, 0);
  assert.equal(run([audio('s', 0, 100, { track: 1 }), audio('m', 300, 100)], [audio('m', 60, 100)]).update.size, 0);
  const pattern = { id: 'p', kind: 'pattern', refId: 'pat', track: 0, start: 0, length: 400, offset: 0 };
  const r = run([pattern, audio('m', 500, 100)], [audio('m', 60, 100)]);
  assert.deepEqual([r.update.size, r.remove, r.add], [0, [], []]);
});

test('a short clip crossfaded at both ends: its fades never add up to more than the clip', () => {
  const before = [audio('a', 0, 120), audio('b', 100, 200), audio('m', 500, 60)];
  const after = [audio('m', 80, 60)];
  const r = run(before, after);
  const m = apply(before, after, r).find((c) => c.id === 'm');
  assert.equal(m.fadeOut, 40); // the crossfade into b (made last) is whole
  assert.ok(m.fadeIn + m.fadeOut <= m.length, `${m.fadeIn} + ${m.fadeOut} > ${m.length}`);
  assert.deepEqual([r.patch('a').fadeOut, r.patch('b').fadeIn], [40, 40]);
});
