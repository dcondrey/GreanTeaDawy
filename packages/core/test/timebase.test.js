import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyOps, createDefaultProject, normalizeProject, PPQ } from '../src/index.js';

const secs = (p, ticks) => ticks / ((p.bpm / 60) * PPQ);

function withRecording(timebase) {
  let p = createDefaultProject();
  p = applyOps(p, [{ type: 'project/update', patch: { audioTimebase: timebase } }]);
  p = applyOps(p, [{ type: 'channel/add', channel: { id: 'ch', kind: 'kick' } }]);
  return applyOps(p, [{
    type: 'clip/add',
    clips: [{ id: 'rec', kind: 'audio', refId: 'smp', track: 1, start: 1000.3, length: 2000.7, offset: 37.123, fadeIn: 10.5 }]
  }]);
}

test('audio clip times keep fractions of a tick (1/1024), pattern clips stay whole', () => {
  const p = withRecording('time');
  const c = p.playlist.clips.find((x) => x.id === 'rec');
  for (const k of ['start', 'length', 'offset', 'fadeIn']) assert.equal(c[k] * 1024, Math.round(c[k] * 1024), k);
  assert.ok(Math.abs(c.start - 1000.3) <= 1 / 2048 && Math.abs(c.offset - 37.123) <= 1 / 2048);
  const q = applyOps(p, [{ type: 'clip/add', clips: [{ id: 'pc', kind: 'pattern', refId: p.patterns[0].id, track: 0, start: 10.4, length: 96 }] }]);
  assert.equal(q.playlist.clips.find((x) => x.id === 'pc').start, 10);
});

test("timebase 'time': a tempo change keeps every recording's start, source position and length in seconds", () => {
  let p = withRecording('time');
  p = applyOps(p, [{ type: 'track/update', index: 1, patch: { envelopes: { volume: [{ t: 1500, v: 0.5 }] } } }]);
  const before = p.playlist.clips.find((x) => x.id === 'rec');
  const at = (q, c) => ({ start: secs(q, c.start), offset: secs(q, c.offset), length: secs(q, c.length) });
  const s0 = at(p, before);
  const env0 = secs(p, p.playlist.tracks[1].envelopes.volume[0].t);
  for (const bpm of [97, 173.5, 130]) {
    p = applyOps(p, [{ type: 'project/update', patch: { bpm } }]);
    const s = at(p, p.playlist.clips.find((x) => x.id === 'rec'));
    // 1/2048 tick of rounding per change, at most ~0.3 samples at 44.1 kHz each
    for (const k of ['start', 'offset', 'length']) assert.ok(Math.abs(s[k] - s0[k]) < 2e-5, `${k} at ${bpm} bpm`);
    assert.ok(Math.abs(secs(p, p.playlist.tracks[1].envelopes.volume[0].t) - env0) < 2e-5);
  }
});

test("timebase 'beats' (and projects saved before the setting) keep audio on its bars", () => {
  let p = withRecording('beats');
  const before = structuredClone(p.playlist.clips.find((x) => x.id === 'rec'));
  p = applyOps(p, [{ type: 'project/update', patch: { bpm: 90 } }]);
  assert.deepEqual(p.playlist.clips.find((x) => x.id === 'rec'), before);
  const old = structuredClone(createDefaultProject());
  delete old.audioTimebase;
  assert.equal(normalizeProject(old).audioTimebase, 'beats');
  assert.equal(createDefaultProject().audioTimebase, 'time');
  assert.throws(() => applyOps(p, [{ type: 'project/update', patch: { audioTimebase: 'bars' } }]), /audioTimebase/);
});
