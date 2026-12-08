import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createDefaultProject, applyOps, prepareOps, normalizeProject, summarizeProject, describeOps,
  envelopeDb, envelopeGain, dbToEnvelope, formatEnvelopeDb, envelopeValueAt, envelopeTicks,
  envelopePan, panToEnvelope, formatEnvelopeValue, ENVELOPE_DEFAULTS,
  ENVELOPE_UNITY, ENVELOPE_DB_MIN, ENVELOPE_DB_MAX, MAX_ENVELOPE_POINTS, envelopesWithClips
} from '../src/index.js';

const setEnv = (points, index = 0) => ({ type: 'track/update', index, patch: { envelopes: { volume: points } } });

test('volume envelope values map evenly in dB, with exact unity and silence', () => {
  assert.equal(ENVELOPE_UNITY, 0.9);
  assert.equal(envelopeGain(ENVELOPE_UNITY), 1, '0 dB is exactly unity gain, so a flat envelope changes nothing');
  assert.equal(envelopeGain(0), 0);
  assert.equal(envelopeDb(0), -Infinity);
  assert.equal(envelopeDb(1), ENVELOPE_DB_MAX);
  for (const db of [-48, -24, -6, 0, 3, 6]) assert.ok(Math.abs(envelopeDb(dbToEnvelope(db)) - db) < 1e-9, `${db} dB round trip`);
  assert.equal(dbToEnvelope(ENVELOPE_DB_MIN), 0, 'the floor is silence');
  assert.equal(dbToEnvelope(-200), 0);
  assert.equal(dbToEnvelope(20), 1, 'clamped to the top');
  assert.ok(Math.abs(envelopeGain(dbToEnvelope(-6)) - 10 ** (-6 / 20)) < 1e-12);
  assert.equal(formatEnvelopeDb(ENVELOPE_UNITY), '0 dB');
  assert.equal(formatEnvelopeDb(dbToEnvelope(-7.5)), '-7.5 dB');
  assert.equal(formatEnvelopeDb(1), '+6 dB');
  assert.equal(formatEnvelopeDb(0), 'silent');
});

test('pan envelope values span hard left to hard right with an exact centre', () => {
  assert.equal(ENVELOPE_DEFAULTS.pan, 0.5);
  assert.equal(envelopePan(0.5), 0, 'the resting value is exactly centre');
  assert.equal(envelopePan(0), -1);
  assert.equal(envelopePan(1), 1);
  for (const pan of [-1, -0.35, 0, 0.6, 1]) assert.ok(Math.abs(envelopePan(panToEnvelope(pan)) - pan) < 1e-12, `${pan} round trip`);
  assert.equal(panToEnvelope(-3), 0, 'clamped');
  assert.equal(formatEnvelopeValue('pan', 0.5), 'C');
  assert.equal(formatEnvelopeValue('pan', panToEnvelope(-0.4)), 'L 40%');
  assert.equal(formatEnvelopeValue('pan', 1), 'R 100%');
  assert.equal(formatEnvelopeValue('pan', 0.502), 'C', 'under half a percent reads as centre');
  assert.equal(formatEnvelopeValue('volume', ENVELOPE_UNITY), '0 dB');
  assert.equal(envelopeValueAt([], 10, ENVELOPE_DEFAULTS.pan), 0.5, 'an empty envelope rests where it is told');
});

test('envelopeValueAt holds the ends, interpolates linearly and steps at duplicate times', () => {
  assert.equal(envelopeValueAt([], 100), ENVELOPE_UNITY);
  const pts = [{ t: 100, v: 0.9 }, { t: 200, v: 0.5 }, { t: 300, v: 0.5 }, { t: 300, v: 0.2 }, { t: 400, v: 0.6 }];
  assert.equal(envelopeValueAt(pts, 0), 0.9);
  assert.equal(envelopeValueAt(pts, 100), 0.9);
  assert.ok(Math.abs(envelopeValueAt(pts, 150) - 0.7) < 1e-12);
  assert.equal(envelopeValueAt(pts, 300), 0.5, 'at a vertical step the earlier point still holds');
  assert.ok(Math.abs(envelopeValueAt(pts, 301) - (0.2 + 0.4 * 0.01)) < 1e-12, 'just after it the later one takes over');
  assert.equal(envelopeValueAt(pts, 10_000), 0.6);
  // the binary search agrees with a straightforward scan on irregular data
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const many = Array.from({ length: 300 }, () => ({ t: Math.floor(rnd() * 5000), v: rnd() })).sort((a, b) => a.t - b.t);
  const scan = (tick) => {
    if (tick <= many[0].t) return many[0].v;
    for (let i = 1; i < many.length; i++) {
      if (tick <= many[i].t) {
        const a = many[i - 1];
        const b = many[i];
        return b.t === a.t ? b.v : a.v + (b.v - a.v) * ((tick - a.t) / (b.t - a.t));
      }
    }
    return many[many.length - 1].v;
  };
  for (let tick = -10; tick < 5100; tick += 7) assert.ok(Math.abs(envelopeValueAt(many, tick) - scan(tick)) < 1e-12, `tick ${tick}`);
});

test('envelopeTicks samples a grid plus every point inside the half-open range', () => {
  assert.deepEqual(envelopeTicks([{ t: 5, v: 1 }, { t: 30, v: 1 }, { t: 24, v: 1 }], 0, 30, 12), [0, 5, 12, 24]);
  assert.deepEqual(envelopeTicks([], 13, 37, 12), [24, 36]);
  assert.deepEqual(envelopeTicks([{ t: 40, v: 0 }], 13, 40, 12), [24, 36]);
});

test('track/update sets, cleans and removes a volume envelope', () => {
  let p = createDefaultProject();
  p = applyOps(p, [setEnv([{ t: 384.4, v: 0.5 }, { t: -20, v: 2 }, { t: 96, v: -1 }])]);
  assert.deepEqual(p.playlist.tracks[0].envelopes.volume, [{ t: 0, v: 1 }, { t: 96, v: 0 }, { t: 384.400390625, v: 0.5 }], 'ticks >= 0 to 1/1024 tick, values 0..1, sorted');
  assert.deepEqual(describeOps([setEnv([])], p), ['Edited playlist track 1 (volume envelope)']);
  for (const clear of [null, []]) {
    const q = applyOps(p, [setEnv(clear)]);
    assert.ok(!('envelopes' in q.playlist.tracks[0]), 'an emptied envelope leaves no key behind');
  }
  assert.throws(() => applyOps(p, [setEnv([{ t: 0, v: 0.1 }]), { type: 'track/update', index: 0, patch: { envelopes: { width: [] } } }]), /Unknown envelope "width"/);
  assert.throws(() => applyOps(p, [setEnv('loud')]), /list of points/);
  assert.throws(() => applyOps(p, [{ type: 'track/update', index: 0, patch: { envelopes: [] } }]), /must be an object/);
  assert.deepEqual(p.playlist.tracks[0].envelopes.volume[2], { t: 384.400390625, v: 0.5 }, 'a rejected batch changes nothing');
});

test('an envelope holds at most MAX_ENVELOPE_POINTS points', () => {
  const p = createDefaultProject();
  const pts = (n) => Array.from({ length: n }, (_, i) => ({ t: i * 12, v: 0.5 }));
  assert.equal(applyOps(p, [setEnv(pts(MAX_ENVELOPE_POINTS - 1))]).playlist.tracks[0].envelopes.volume.length, MAX_ENVELOPE_POINTS - 1);
  assert.equal(applyOps(p, [setEnv(pts(MAX_ENVELOPE_POINTS))]).playlist.tracks[0].envelopes.volume.length, MAX_ENVELOPE_POINTS);
  assert.throws(() => applyOps(p, [setEnv(pts(MAX_ENVELOPE_POINTS + 1))]), /at most/);
  const loaded = normalizeProject({ ...p, playlist: { ...p.playlist, tracks: [{ ...p.playlist.tracks[0], envelopes: { volume: pts(MAX_ENVELOPE_POINTS + 1) } }] } });
  assert.equal(loaded.playlist.tracks[0].envelopes.volume.length, MAX_ENVELOPE_POINTS, 'loading trims instead of failing');
});

test('envelopes replay deterministically and survive save/load; projects without them keep their shape', () => {
  const base = createDefaultProject();
  const ops = prepareOps([setEnv([{ t: 0, v: 0.9 }, { t: 768, v: 0.3 }], 1)]);
  const a = applyOps(base, ops);
  const b = applyOps(base, ops);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  const saved = normalizeProject(JSON.parse(JSON.stringify(a)));
  assert.deepEqual(saved.playlist.tracks[1].envelopes, { volume: [{ t: 0, v: 0.9 }, { t: 768, v: 0.3 }] });
  assert.ok(normalizeProject(JSON.parse(JSON.stringify(base))).playlist.tracks.every((t) => !('envelopes' in t)));
  const repaired = normalizeProject({ ...a, playlist: { ...a.playlist, tracks: [{ id: 'x', envelopes: { volume: 'nope', width: [{ t: 0, v: 1 }] } }] } });
  assert.ok(!('envelopes' in repaired.playlist.tracks[0]), 'unknown or broken envelopes are dropped on load');
  const panned = normalizeProject({ ...a, playlist: { ...a.playlist, tracks: [{ id: 'y', envelopes: { pan: [{ t: 96 }, { t: 0, v: 0 }] } }] } });
  assert.deepEqual(panned.playlist.tracks[0].envelopes, { pan: [{ t: 0, v: 0 }, { t: 96, v: 0.5 }] }, 'a pan point without a value is centred');
});

test('the summary lists track envelopes only when a track has one', () => {
  const base = createDefaultProject();
  assert.doesNotMatch(summarizeProject(base), /ENVELOPES/);
  const p = applyOps(base, [
    setEnv([{ t: 0, v: ENVELOPE_UNITY }, { t: 384, v: dbToEnvelope(-9) }, { t: 768, v: 0 }], 2),
    { type: 'track/update', index: 2, patch: { envelopes: { pan: [{ t: 0, v: 0.5 }, { t: 384, v: panToEnvelope(-0.5) }] } } }
  ]);
  assert.match(summarizeProject(p), /TRACK ENVELOPES[^\n]*\n {2}Track 3 volume: 0 dB @ bar 1 → -9 dB @ bar 2 → silent @ bar 3\n {2}Track 3 pan: C @ bar 1 → L 50% @ bar 2\n/);
});

// ---- envelope points that move with clips (Soundtrack Pro's "Select Envelope Points With Clips")
const withVolume = (...lists) => applyOps(createDefaultProject(), lists.map((pts, i) => pts && setEnv(pts, i)).filter(Boolean));
const carry = (p, spans, shift, dTrack, opts) => {
  const patches = envelopesWithClips(p.playlist.tracks, spans, shift, dTrack, opts);
  return applyOps(p, patches.map(({ index, envelopes }) => ({ type: 'track/update', index, patch: { envelopes } })));
};
const volumeOf = (p, i) => p.playlist.tracks[i].envelopes?.volume || [];
const curveAt = (p, i, t) => envelopeValueAt(volumeOf(p, i), t, ENVELOPE_UNITY);
const near = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-5, `${what}: ${a} vs ${b}`);

test('a moved clip takes the points under it along; outside its old and new places the curve stays exactly as it was', () => {
  const p = withVolume([{ t: 0, v: 0.9 }, { t: 200, v: 0.9 }, { t: 300, v: 0.6 }, { t: 400, v: 0.3 }, { t: 600, v: 0.9 }, { t: 1000, v: 0.8 }]);
  const q = carry(p, [{ track: 0, start: 256, end: 512 }], 384, 0);
  assert.ok(volumeOf(q, 0).some((x) => x.t === 684 && x.v === 0.6) && volumeOf(q, 0).some((x) => x.t === 784 && x.v === 0.3));
  for (let t = 0; t <= 1400; t++) {
    if (t > 640 && t <= 896) near(curveAt(q, 0, t), curveAt(p, 0, t - 384), `moved, at ${t}`);
    else if (t >= 256 && t <= 512) near(curveAt(q, 0, t), curveAt(p, 0, 256) + ((curveAt(p, 0, 512) - curveAt(p, 0, 256)) * (t - 256)) / 256, `left behind, at ${t}`);
    else near(curveAt(q, 0, t), curveAt(p, 0, t), `untouched, at ${t}`);
  }
  // nothing under the clip: nothing moves; no move: nothing changes
  assert.deepEqual(envelopesWithClips(p.playlist.tracks, [{ track: 0, start: 700, end: 900 }], 384, 1), []);
  assert.deepEqual(envelopesWithClips(p.playlist.tracks, [{ track: 0, start: 256, end: 512 }], 0, 0), []);
});

test('dragging a clip back and forth brings its points back exactly, without piling up points', () => {
  const dip = [{ t: 480, v: 0.8 }, { t: 576, v: 0.9 }, { t: 672, v: 0.8 }];
  let p = withVolume(dip);
  for (let k = 0; k < 5; k++) {
    p = carry(p, [{ track: 0, start: 384, end: 768 }], 384, 0);
    assert.deepEqual(volumeOf(p, 0), dip.map(({ t, v }) => ({ t: t + 384, v })));
    p = carry(p, [{ track: 0, start: 768, end: 1152 }], -384, 0);
    assert.deepEqual(volumeOf(p, 0), dip);
  }
  // an overlapping nudge on the same track: still exact under the clip and outside both places
  const q = carry(p, [{ track: 0, start: 384, end: 768 }], 96, 0);
  for (let t = 0; t <= 1200; t++) {
    if (t > 480 && t <= 864) near(curveAt(q, 0, t), curveAt(p, 0, t - 96), `moved, at ${t}`);
    else if (t < 384 || t > 864) near(curveAt(q, 0, t), curveAt(p, 0, t), `untouched, at ${t}`);
  }
});

test('a group moving down a track carries each track its own points (track 1 -> 2 while 2 -> 3); a copy leaves them', () => {
  const p = withVolume([{ t: 96, v: 0.5 }, { t: 192, v: 0.4 }], [{ t: 96, v: 0.2 }, { t: 288, v: 0.3 }]);
  const spans = [{ track: 0, start: 0, end: 384 }, { track: 1, start: 0, end: 384 }];
  const q = carry(p, spans, 0, 1);
  for (let t = 1; t < 384; t++) {
    near(curveAt(q, 1, t), curveAt(p, 0, t), `track 2 at ${t}`);
    near(curveAt(q, 2, t), curveAt(p, 1, t), `track 3 at ${t}`);
  }
  near(curveAt(q, 1, 500), curveAt(p, 1, 500), 'track 2 after the clip');
  near(curveAt(q, 2, 500), ENVELOPE_UNITY, 'track 3 after the clip');
  // copied instead: the sources keep their points
  const c = carry(p, spans, 0, 1, { copy: true });
  assert.deepEqual(volumeOf(c, 0), volumeOf(p, 0));
  for (let t = 1; t < 384; t++) near(curveAt(c, 1, t), curveAt(p, 0, t), `copy on track 2 at ${t}`);
  // moving the right one of two clips that meet at a step: the left one keeps its level up to the cut
  const s = withVolume([{ t: 0, v: 0.6 }, { t: 384, v: 0.6 }, { t: 384, v: 0.9 }, { t: 768, v: 0.9 }]);
  const r = carry(s, [{ track: 0, start: 384, end: 768 }], 768, 0);
  for (let t = 0; t <= 384; t++) near(curveAt(r, 0, t), 0.6, `left clip at ${t}`);
  // a step down right at the clip's end, the envelope's last points: the clip takes the level it had, not the one after
  const e = withVolume([{ t: 100, v: 0.5 }, { t: 384, v: 0.5 }, { t: 384, v: 0.2 }]);
  const m = carry(e, [{ track: 0, start: 0, end: 384 }], 1000, 0);
  for (let t = 1101; t < 1384; t++) near(curveAt(m, 0, t), 0.5, `moved clip at ${t}`);
  near(curveAt(m, 0, 1500), 0.2, 'after the moved clip');
});

test('carried points never overfill an envelope: at most MAX_ENVELOPE_POINTS, else the points stay put', () => {
  const size = (k) => {
    const p = withVolume([{ t: 100, v: 0.5 }, { t: 200, v: 0.3 }], Array.from({ length: k }, (_, i) => ({ t: 2000 + i, v: i % 2 ? 0.2 : 0.1 })));
    const patches = envelopesWithClips(p.playlist.tracks, [{ track: 0, start: 0, end: 384 }], 0, 1, { copy: true });
    return patches && patches[0].envelopes.volume.length;
  };
  const extra = size(10) - 10;
  assert.equal(size(MAX_ENVELOPE_POINTS - extra - 1), MAX_ENVELOPE_POINTS - 1);
  assert.equal(size(MAX_ENVELOPE_POINTS - extra), MAX_ENVELOPE_POINTS);
  assert.equal(size(MAX_ENVELOPE_POINTS - extra + 1), null);
});
