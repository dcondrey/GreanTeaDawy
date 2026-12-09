import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { encodeWav, decodeWav } from '@greanteadawy/core';
import { SampleLibrary } from '../src/samples.js';
import { separateSampleVocals, createSeparationJobs, SEPARATION_LIMITS } from '../src/speakerSplit.js';
import { createSpeech } from '../src/speech/index.js';
import { siSdr, siSdrImprovement, crosstalkDb, alignmentLag, reconstructionDb } from '../../scripts/eval/metrics.mjs';

const RATE = 44100;
const tone = (hz, seconds, amp = 0.3, phase = 0) => Float32Array.from({ length: Math.round(seconds * RATE) }, (_, i) => amp * Math.sin(2 * Math.PI * hz * (i / RATE) + phase));
const add = (a, b) => a.map((v, i) => v + b[i]);

test('metrics: SI-SDR ignores scale, punishes noise; improvement is relative to the mixture; lag and crosstalk read back what was built in', () => {
  const ref = tone(220, 1);
  const other = tone(331, 1, 0.3, 1);
  assert.ok(siSdr(ref.map((v) => v * 0.37), ref) > 100, 'a scaled copy is perfect');
  const noisy = add(ref, other.map((v) => v * 0.1)); // -20 dB interference
  assert.ok(Math.abs(siSdr(noisy, ref) - 20) < 0.1, String(siSdr(noisy, ref)));
  const mix = add(ref, other);
  assert.ok(Math.abs(siSdrImprovement(noisy, mix, ref) - (20 - siSdr(mix, ref))) < 1e-6);
  assert.ok(Math.abs(crosstalkDb(noisy, ref, other) + 20) < 0.1, `interference ${crosstalkDb(noisy, ref, other)}`);
  const late = new Float32Array(ref.length);
  late.set(ref.subarray(0, ref.length - 37), 37);
  assert.equal(alignmentLag(late, ref), 37);
  assert.equal(alignmentLag(ref, late), -37);
  assert.equal(alignmentLag(ref, ref), 0);
  assert.ok(reconstructionDb(mix, [ref, other]) < -100);
});

/** A speech engine that "separates" by splitting a tone mixture exactly (a stub: no model is involved). */
function stubSpeech(dir, { delay = 0 } = {}) {
  return {
    async separate(bytes, { bitDepth }) {
      const w = decodeWav(new Uint8Array(bytes));
      await new Promise((r) => setTimeout(r, delay));
      const n = w.channels[0].length;
      const out = [];
      for (const [kind, hz] of [['vocals', 220], ['accompaniment', 331]]) {
        const file = path.join(dir, `stem-${kind}-${Math.random().toString(36).slice(2)}.wav`);
        await fs.writeFile(file, encodeWav([tone(hz, n / w.sampleRate)], w.sampleRate, { bitDepth, dither: false }));
        out.push({ kind, file });
      }
      return { mode: 'vocal-accompaniment', model: 'stub', duration: n / w.sampleRate, sampleRate: w.sampleRate, stems: out };
    }
  };
}

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gtd-sep-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const samples = await new SampleLibrary(dir).init();
  const src = await samples.add({ buffer: Buffer.from(encodeWav([add(tone(220, 2), tone(331, 2))], RATE)), originalName: 'mix.wav', mime: 'audio/wav', ownerId: 'u1', name: 'Mix' });
  return { dir, samples, src };
}

test('vocal separation saves two stems as long as the source, with provenance and the plain limitations, and cleans its temp files', async (t) => {
  const { dir, samples, src } = await setup(t);
  const r = await separateSampleVocals({ samples, speech: stubSpeech(dir), userId: 'u1', sampleId: src.id, jobId: 'sep-7' });
  assert.equal(r.mode, 'vocal-accompaniment');
  assert.deepEqual(r.limitations, SEPARATION_LIMITS);
  assert.ok(r.limitations.join(' ').includes('Overlapping singers are NOT separated'));
  for (const kind of ['vocals', 'accompaniment']) {
    const item = samples.get(r[kind].sampleId, 'u1');
    assert.equal(item.duration, src.duration);
    assert.equal(item.provenance.kind, 'vocal-separation');
    assert.equal(item.provenance.jobId, 'sep-7');
    assert.deepEqual(item.provenance.source, { sampleId: src.id, name: 'Mix', start: 0 });
    assert.equal(decodeWav(await fs.readFile(samples.filePath(item.id, 'u1'))).channels[0].length, 2 * RATE);
  }
  assert.equal((await fs.readdir(dir)).filter((n) => n.startsWith('stem-')).length, 0, 'the temporary stem files are removed');
  await assert.rejects(separateSampleVocals({ samples, speech: stubSpeech(dir), userId: 'u2', sampleId: src.id }), (e) => e.status === 404);
  await assert.rejects(separateSampleVocals({ samples, speech: stubSpeech(dir), userId: 'u1', sampleId: src.id, body: { bitDepth: 12 } }), /bitDepth/);
});

test('a separation stopped while the model runs saves nothing; at most two run per user', async (t) => {
  const { dir, samples, src } = await setup(t);
  const before = samples.list('u1').length;
  const jobs = createSeparationJobs({ samples, speech: stubSpeech(dir, { delay: 150 }) });
  const a = jobs.start('u1', src.id, {});
  const b = jobs.start('u1', src.id, {});
  assert.throws(() => jobs.start('u1', src.id, {}), (e) => e.status === 429);
  assert.throws(() => jobs.start('u2', src.id, {}), (e) => e.status === 404);
  jobs.cancel(a.id, 'u1');
  // wait for the job to finish rather than a fixed time (the stub's 150 ms runs much longer under a loaded test run)
  for (const deadline = Date.now() + 10000; jobs.get(b.id, 'u1').state === 'running' && Date.now() < deadline;) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(jobs.get(a.id, 'u1').state, 'cancelled');
  assert.equal(jobs.get(b.id, 'u1').state, 'done');
  assert.equal(samples.list('u1').length, before + 2, 'only the finished job\'s two stems');
});

// the real model through the real worker pool, when a data dir with the vocal model is given (it is a 48 MB download)
test('product path: the Spleeter worker returns aligned stems of the input length (needs SPEECH_TEST_DATA_DIR)', { skip: !process.env.SPEECH_TEST_DATA_DIR && 'SPEECH_TEST_DATA_DIR is not set' }, async () => {
  const speech = createSpeech({ dataDir: process.env.SPEECH_TEST_DATA_DIR });
  const mix = Buffer.from(encodeWav([add(tone(220, 3, 0.2), tone(331, 3, 0.2))], RATE));
  const r = await speech.separate(mix, { bitDepth: 16 });
  assert.deepEqual(r.stems.map((s) => s.kind), ['vocals', 'accompaniment']);
  for (const s of r.stems) {
    assert.equal(decodeWav(new Uint8Array(await fs.readFile(s.file))).channels[0].length, 3 * RATE);
    await fs.rm(s.file);
  }
});
