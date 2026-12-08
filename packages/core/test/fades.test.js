import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createDefaultProject, applyOps, normalizeProject, summarizeProject, createClip,
  FADE_SHAPES, FADE_CURVES, fadeShape, fadeGain, clipFadeLengths, clipFadeGain
} from '../src/index.js';

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test('fade shapes: silent to full, their middles, and which pairs keep a crossfade level', () => {
  for (const s of FADE_SHAPES) {
    close(fadeGain(s, 0), 0);
    close(fadeGain(s, 1), 1);
    close(fadeGain(s, -1), 0); // clamped outside the fade
    close(fadeGain(s, 2), 1);
  }
  close(fadeGain('linear', 0.5), 0.5);
  close(fadeGain('log', 0.5), Math.SQRT1_2); // -3 dB: the "+3 dB" fade
  close(fadeGain('exp', 0.5), 0.25);
  close(fadeGain('scurve', 0.5), 0.5);
  for (let i = 0; i <= 20; i++) {
    const x = i / 20;
    // log against log keeps the power (different recordings); linear and s-curve keep the amplitude (one recording)
    close(fadeGain('log', x) ** 2 + fadeGain('log', 1 - x) ** 2, 1);
    close(fadeGain('linear', x) + fadeGain('linear', 1 - x), 1);
    close(fadeGain('scurve', x) + fadeGain('scurve', 1 - x), 1);
  }
  assert.equal(fadeShape('cosine'), 'linear');
  assert.equal(fadeShape('toString'), 'linear'); // not a curve from the object's prototype
  assert.equal(Object.keys(FADE_CURVES).sort().join(), [...FADE_SHAPES].sort().join());
});

test('a clip fade plays its shape forwards in and backwards out, clamped to the clip', () => {
  const clip = { length: 100, fadeIn: 40, fadeOut: 80, fadeInShape: 'log', fadeOutShape: 'exp' };
  assert.deepEqual(clipFadeLengths(clip), { fadeIn: 40, fadeOut: 60 }); // the fade-out gets what the fade-in leaves
  close(clipFadeGain(clip, 0), 0);
  close(clipFadeGain(clip, 20), Math.SQRT1_2);
  close(clipFadeGain(clip, 40), 1);
  close(clipFadeGain(clip, 70), 0.25); // halfway through the fade-out: exp(1 - 0.5)
  close(clipFadeGain(clip, 100), 0);
  close(clipFadeGain({ length: 10 }, 5), 1);
});

test('clip fade shapes: stored on audio clips, linear by default and for anything unknown, kept by other edits', () => {
  assert.deepEqual([createClip({ kind: 'audio', refId: 's' }).fadeInShape, createClip({ kind: 'audio', refId: 's' }).fadeOutShape], ['linear', 'linear']);
  assert.equal(createClip({ kind: 'audio', refId: 's', fadeInShape: 'zigzag' }).fadeInShape, 'linear');
  let p = createDefaultProject();
  p.samples = [{ id: 'smp_a', name: 'a' }];
  p = normalizeProject(p);
  const id = 'clip_a';
  p = applyOps(p, [{ type: 'clip/add', clips: [{ id, kind: 'audio', refId: 'smp_a', track: 0, start: 0, length: 384, fadeIn: 96, fadeInShape: 'scurve' }] }]);
  p = applyOps(p, [{ type: 'clip/update', id, patch: { fadeOut: 48, fadeOutShape: 'log' } }]);
  p = applyOps(p, [{ type: 'clip/update', id, patch: { gain: 0.5 } }]);
  const c = p.playlist.clips.find((x) => x.id === id);
  assert.deepEqual([c.fadeIn, c.fadeInShape, c.fadeOut, c.fadeOutShape, c.gain], [96, 'scurve', 48, 'log', 0.5]);
  assert.equal(normalizeProject(structuredClone(p)).playlist.clips.find((x) => x.id === id).fadeOutShape, 'log');
  assert.match(summarizeProject(p), /scurve fade in 4 steps, log fade out 2 steps/);
});
