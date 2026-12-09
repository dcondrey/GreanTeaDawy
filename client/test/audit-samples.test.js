import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SampleMethods, noteSampleRevs, sampleFileUrl, sampleRev } from '../src/audio/samples.js';

function fakeEngine() {
  const e = Object.create(SampleMethods.prototype);
  Object.assign(e, { samples: new Map(), sampleLoads: new Map(), sampleRevs: new Map(), sampleFailed: new Set(), project: null,
    ctx: { decodeAudioData: async (ab) => ({ rev: new Uint8Array(ab)[0] }) } });
  return e;
}

test('a sample replaced while loading is fetched again at the new revision', async () => {
  const id = 'race1';
  noteSampleRevs([{ id, rev: 1 }]);
  const fetched = [];
  const gates = [];
  globalThis.fetch = (url) => new Promise((resolve) => {
    fetched.push(url);
    gates.push(() => resolve({ ok: true, arrayBuffer: async () => Uint8Array.of(fetched.length).buffer }));
  });
  const e = fakeEngine();
  const first = e.loadSample(id);
  noteSampleRevs([{ id, rev: 2 }]);
  e.syncSampleLibrary([{ id, rev: 2 }]);
  gates[0]();
  await new Promise((r) => setImmediate(r));
  gates[1]?.();
  const buf = await first;
  assert.equal(sampleFileUrl(id), `/api/samples/${id}/file?v=2`);
  assert.ok(fetched.at(-1).endsWith('v=2'));
  assert.equal(e.sampleRevs.get(id), 2);
  assert.equal(e.samples.get(id), buf);
  assert.equal(sampleRev(id), 2);
});

test('failed loads stay failed until the library syncs', async () => {
  globalThis.fetch = async () => ({ ok: false, status: 500 });
  const e = fakeEngine();
  await assert.rejects(e.loadSample('bad1'));
  await assert.rejects(e.loadSample('bad1'), /unavailable/);
  e.syncSampleLibrary([]);
  await assert.rejects(e.loadSample('bad1'), /500/);
});
