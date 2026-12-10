// The WebAssembly DSP kernels (dsp/) against goldens recorded from the JavaScript they replaced, plus the boundary
// cases of the JS <-> wasm glue.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { makeCases } from './dsp/cases.js';
import { decode, diff } from './dsp/golden.js';
import * as core from '../src/index.js';
import { SOURCE_HASH } from '../src/dsp/wasm.js';
import { sourceHash } from '../../../scripts/build-dsp.mjs';

const goldens = decode(JSON.parse(gunzipSync(readFileSync(new URL('./dsp/goldens.json.gz', import.meta.url)))));
const TOL = 1e-9;

for (const [name, run] of Object.entries(makeCases(core))) {
  test(`dsp golden: ${name}`, () => {
    assert.ok(name in goldens, 'no golden recorded');
    const d = diff(run(), goldens[name], TOL);
    assert.equal(d, null, d);
  });
}

test('dsp: empty and tiny inputs', () => {
  const { stftProcess, timeStretch, psola, trackPitch } = core;
  assert.equal(stftProcess(new Float32Array(0), 256).length, 0);
  assert.deepEqual([...timeStretch([new Float32Array(0)], 44100, 2)[0]], [0]);
  const t = trackPitch(new Float32Array(10), 44100);
  assert.equal(t.hz.length, 1);
  assert.equal(psola([new Float32Array(0)], 44100, t, [0]).length, 1);
});

test('dsp: the embedded wasm was built from the Rust sources in dsp/ (else run `npm run dsp:build`)', () => {
  assert.equal(SOURCE_HASH, sourceHash());
});
