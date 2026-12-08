import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crossfadeAcross, trimAcross, centredCrossfade } from '../src/index.js';

const audio = (id, track, start, length, extra = {}) => ({ id, kind: 'audio', refId: `smp_${id}`, track, start, length, offset: 0, fadeIn: 0, fadeOut: 0, fadeInShape: 'linear', fadeOutShape: 'linear', ...extra });
const byId = (patches) => Object.fromEntries(patches.map(({ id, ...p }) => [id, p]));

test('F: clips meeting inside the Timeslice selection crossfade over exactly it, as far as their audio reaches', () => {
  // a ends at 384 where b starts (b trimmed: 96 ticks of audio before it); the selection is 336-432 on track 0
  const a = audio('a', 0, 0, 384, { fadeIn: 48 });
  const b = audio('b', 0, 384, 384, { offset: 96, fadeOut: 360 });
  const other = audio('o', 1, 0, 768); // not selected
  const p = byId(crossfadeAcross([a, b, other], new Set([0]), 336, 432));
  assert.deepEqual(p.a, { length: 432, fadeOut: 96, fadeOutShape: 'log', fadeIn: 48 });
  assert.deepEqual(p.b, { start: 336, offset: 48, length: 432, fadeIn: 96, fadeInShape: 'log', fadeOut: 336 });
  assert.equal(p.o, undefined);
  // no audio after a's end, or none before b's start: left alone
  assert.deepEqual(crossfadeAcross([a, b], new Set([0]), 336, 432, { room: () => 0 }), []);
  assert.deepEqual(crossfadeAcross([a, { ...b, offset: 0 }], new Set([0]), 336, 432), []);
  // the selection must hold where they meet, with each reaching past it on its own side
  assert.deepEqual(crossfadeAcross([a, b], new Set([0]), 400, 500), []);
  assert.deepEqual(crossfadeAcross([a, b], new Set([0]), 0, 432), []);
  // an existing crossfade keeps its shapes; two stretches of one take crossfade linear
  const x = [audio('a', 0, 0, 400, { fadeOut: 16, fadeOutShape: 'scurve' }), audio('b', 0, 384, 384, { offset: 96, fadeIn: 16, fadeInShape: 'exp' })];
  assert.deepEqual(crossfadeAcross(x, new Set([0]), 336, 432).map((q) => q.fadeOutShape ?? q.fadeInShape), ['scurve', 'exp']);
  const sec = (id, start, length) => ({ ...audio(id, 3, start, length, { offset: start }), kind: 'section', refId: 'trk_take' });
  assert.deepEqual(crossfadeAcross([sec('s1', 0, 384), sec('s2', 384, 384)], new Set([3]), 336, 432).map((q) => q.fadeOutShape ?? q.fadeInShape), ['linear', 'linear']);
});

test('Alt+Z: clips reaching into the selection keep only that part; a fade on a cut side goes', () => {
  const a = audio('a', 0, 0, 384, { fadeIn: 48, fadeOut: 48 });
  const b = audio('b', 0, 384, 384, { offset: 24, fadeIn: 24, fadeOut: 96 });
  const inside = audio('c', 0, 1000, 10);
  const p = byId(trimAcross([a, b, inside, audio('o', 2, 0, 768)], new Set([0, 1]), 96, 600));
  assert.deepEqual(p.a, { start: 96, offset: 96, length: 288, fadeIn: 0, fadeOut: 48 });
  assert.deepEqual(p.b, { start: 384, offset: 24, length: 216, fadeIn: 24, fadeOut: 0 });
  assert.deepEqual(Object.keys(p).sort(), ['a', 'b']); // outside the selection, or on another track: untouched
});

test('trimming away one side of a crossfade drops the other side too', () => {
  // a and b crossfade over 288-384
  const a = audio('a', 0, 0, 384, { fadeOut: 96 });
  const b = audio('b', 0, 288, 384, { fadeIn: 96 });
  const end = byId(trimAcross([a, b], new Set([0]), 0, 336)); // cut inside the crossfade: a loses its fade-out
  assert.equal(end.a.fadeOut, 0);
  assert.equal(end.b.fadeIn, 0);
  const start = byId(trimAcross([a, b], new Set([0]), 336, 768)); // b loses its fade-in
  assert.equal(start.b.fadeIn, 0);
  assert.equal(start.a.fadeOut, 0);
  const whole = byId(trimAcross([a, b], new Set([0]), 96, 600)); // the crossfade is inside: both keep it
  assert.equal(whole.a.fadeOut, 96);
  assert.equal(whole.b.fadeIn, 96);
});

test('a transition point grows into a centred crossfade, as far as the audio and the other fades allow', () => {
  const a = audio('a', 0, 0, 384);
  const b = audio('b', 0, 384, 384, { offset: 384 });
  assert.deepEqual(byId(centredCrossfade(a, b, 24)), {
    a: { length: 396, fadeOut: 24, fadeOutShape: 'log' },
    b: { start: 372, offset: 372, length: 396, fadeIn: 24, fadeInShape: 'log' }
  });
  // 6 ticks of audio after a and 4 before b: a 10-tick crossfade, still around the transition point
  assert.deepEqual(byId(centredCrossfade(a, { ...b, offset: 4 }, 24, { room: () => 6 })).b, { start: 380, offset: 0, length: 388, fadeIn: 10, fadeInShape: 'log' });
  assert.deepEqual(centredCrossfade(a, { ...b, offset: 0 }, 24, { room: () => 0 }), []);
});
