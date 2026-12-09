import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AudioEngine } from '../src/audio/engine.js';

function fakeEngine(loads) {
  const started = [];
  const node = () => ({ connect() { return this; }, disconnect() {}, gain: { cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} } });
  const ctx = {
    currentTime: 0,
    createGain: node,
    createBufferSource() { const n = node(); n.start = () => started.push(n.buffer.id); n.stop = () => {}; return n; }
  };
  const e = Object.create(AudioEngine.prototype);
  Object.assign(e, { ctx, voices: new Set(), inserts: [], out: node() });
  e.loadSample = (id) => loads[id];
  return { e, started };
}

test('previewSample: a slower earlier load does not replace the newer preview', async () => {
  let resolveA;
  const loads = { a: new Promise((r) => { resolveA = r; }), b: Promise.resolve({ id: 'b', duration: 1 }) };
  const { e, started } = fakeEngine(loads);
  e.previewSample('a');
  e.previewSample('b');
  await new Promise((r) => setImmediate(r));
  resolveA({ id: 'a', duration: 1 });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(started, ['b']);
});

test('stopPreview cancels a preview that is still loading', async () => {
  let resolveA;
  const { e, started } = fakeEngine({ a: new Promise((r) => { resolveA = r; }) });
  e.previewSample('a');
  e.stopPreview();
  resolveA({ id: 'a', duration: 1 });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(started, []);
});
