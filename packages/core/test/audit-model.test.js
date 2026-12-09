import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeProject, createDefaultProject, createAutomation } from '../src/model.js';

const fresh = () => JSON.parse(JSON.stringify(createDefaultProject()));
const masterVol = { type: 'master', param: 'volume' };

test('a malformed automation point list never makes the project unloadable', () => {
  for (const points of [[null], ['x', 3], 'abc', { length: 2 }, 7]) {
    const p = fresh();
    p.automations = [{ id: 'a', target: masterVol, points }];
    const n = normalizeProject(p);
    assert.equal(n.automations.length, 1);
    assert.deepEqual(n.automations[0].points.map((x) => x.v), [0.5, 0.5]);
  }
});

test('valid automation points survive and bad ones are dropped individually', () => {
  const a = createAutomation({ length: 96, points: [null, { t: 48, v: 1 }, { t: 0, v: 0 }] });
  assert.deepEqual(a.points, [{ t: 0, v: 0 }, { t: 48, v: 1 }]);
});

test('numeric ids are stringified at the boundary and keep their notes and references', () => {
  const p = fresh();
  p.channels[0].id = 5;
  p.patterns[0].notes = { 5: [{ key: 60, start: 0, length: 6 }] };
  p.automations = [{ id: 9, target: { type: 'channel', id: '5', param: 'volume' } }];
  p.playlist.clips = [{ id: 7, kind: 'pattern', refId: p.patterns[0].id, track: 0, start: 0, length: 96 }];
  const n = normalizeProject(p);
  assert.equal(n.channels[0].id, '5');
  assert.equal(n.patterns[0].notes['5'].length, 1);
  assert.equal(n.automations[0].id, '9');
  assert.equal(n.automations.length, 1);
  assert.equal(n.playlist.clips[0].id, '7');
});

test('object / non-finite ids are replaced with fresh string ids', () => {
  const p = fresh();
  p.channels[0].id = { a: 1 };
  p.playlist.clips = [{ id: NaN, kind: 'audio', refId: 's', track: 0, start: 0, length: 96 }];
  const n = normalizeProject(p);
  assert.equal(typeof n.channels[0].id, 'string');
  assert.match(n.channels[0].id, /^ch/);
  assert.equal(typeof n.playlist.clips[0].id, 'string');
});

test('audio clip insert is rounded and kept', () => {
  const p = fresh();
  p.playlist.clips = [{ id: 'c', kind: 'audio', refId: 's', track: 0, start: 0, length: 96, insert: 3.6 }];
  assert.equal(normalizeProject(p).playlist.clips[0].insert, 4);
});
