import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { encodeWav, decodeWav } from '@greanteadawy/core';
import { RATE, voicedRegions, planJobs, jobAudio, buildReference, pieceEnergy, assemble } from '../src/voiceAudio.js';
import { readWavRange, voiceOptions, convertSampleVoice, createVoiceJobs, DEFAULT_STEPS } from '../src/voiceConvert.js';
import { SampleLibrary } from '../src/samples.js';
import { createRemoteBackend } from '../src/backend.js';
import { GPU_MAX_PAYLOAD } from '../src/gpu.js';

const sec = (s, rate = RATE) => Math.round(s * rate);
/** Silence and tones, [[seconds, amplitude]…], at `rate`. */
function signal(spec, rate = RATE, freq = 220) {
  const x = new Float32Array(sec(spec.reduce((n, [s]) => n + s, 0), rate));
  let at = 0;
  for (const [s, amp] of spec) {
    for (let i = 0; i < sec(s, rate); i++) x[at + i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
    at += sec(s, rate);
  }
  return x;
}
const maxDiff = (a, b) => a.reduce((m, v, i) => Math.max(m, Math.abs(v - b[i])), 0);

test('voiced regions: pauses under 0.35 s are bridged, clicks and silence are not voice', () => {
  const x = signal([[1, 0], [2, 0.3], [0.2, 0], [1, 0.3], [2, 0], [0.5, 0.3], [1, 0]]);
  x[sec(5.2)] = 0.9; // a click in the long pause
  const r = voicedRegions(x);
  assert.equal(r.length, 2, JSON.stringify(r));
  const near = (got, want) => assert.ok(Math.abs(got - sec(want)) <= sec(0.02), `${got / RATE} vs ${want}`);
  near(r[0].start, 1 - 0.08); near(r[0].end, 4.2 + 0.08);
  near(r[1].start, 6.2 - 0.08); near(r[1].end, 6.7 + 0.08);
  assert.deepEqual(voicedRegions(new Float32Array(sec(3))), []);
  assert.deepEqual(voicedRegions(signal([[3, 0.0005]])), [], 'hiss below -55 dBFS');
});

test('jobs: at most 30 s each, a long region cut in its quietest moment, put back exactly where it was', () => {
  const x = signal([[0.5, 0], [70, 0.3], [0.5, 0], [3, 0.3], [1, 0]]);
  for (let i = sec(27); i < sec(27.1); i++) x[i] *= 0.03; // a breath to cut at
  const jobs = planJobs(x, voicedRegions(x));
  assert.ok(jobs.every((j) => j.length <= sec(30)), jobs.map((j) => j.length / RATE).join());
  const pieces = jobs.flatMap((j) => j.pieces).sort((a, b) => a.from - b.from);
  assert.ok(pieces[0].to > sec(27) && pieces[0].to - sec(0.2) < sec(27.1) + sec(0.02), `first cut at ${pieces[0].to / RATE}`);
  for (let k = 1; k < pieces.length; k++) {
    if (pieces[k].fadeIn) assert.equal(pieces[k - 1].to - pieces[k].from, sec(0.4), 'continuations overlap by 0.4 s');
  }
  const same = assemble(x.length, jobs, jobs.map((j) => jobAudio(x, j)), pieceEnergy(x, jobs));
  assert.ok(maxDiff(same, x) < 1e-4, `round trip differs by ${maxDiff(same, x)}`);
  // a quieter conversion comes back as loud as the voice was; a far quieter one by +12 dB at most
  const half = assemble(x.length, jobs, jobs.map((j) => jobAudio(x, j).map((v) => v * 0.5)), pieceEnergy(x, jobs));
  assert.ok(maxDiff(half, x) < 1e-4);
  const faint = assemble(x.length, jobs, jobs.map((j) => jobAudio(x, j).map((v) => v * 0.01)), pieceEnergy(x, jobs));
  assert.ok(maxDiff(faint, x.map((v) => v * 0.04)) < 1e-4);
});

test('the voice reference is voiced audio only, no longer than asked for, gaps included', () => {
  const v = signal([[3, 0], [1, 0.3], [2, 0], [1.5, 0.3], [5, 0]]);
  const ref = buildReference(v, voicedRegions(v), { seconds: 2 });
  assert.equal(ref.audio.length, sec(2));
  assert.ok(Math.abs(ref.voiced - 1.9) < 1e-6, String(ref.voiced)); // 2 s less the 0.1 s gap between the two takes
  assert.equal(buildReference(v, [], { seconds: 2 }).voiced, 0);
});

test('readWavRange reads only the frames asked for, past extra chunks and from streamed files', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gtd-voice-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const rate = 48000;
  const chans = [signal([[3, 0.5]], rate), signal([[3, 0.25]], rate, 330)];
  const bytes = encodeWav(chans, rate, { bitDepth: 24, chunks: [{ id: 'LIST', data: new Uint8Array(1001) }] });
  const file = path.join(dir, 'a.wav');
  await fs.writeFile(file, bytes);
  const whole = decodeWav(bytes);
  const r = await readWavRange(file, 1, 2.5);
  assert.equal(r.duration, 3);
  assert.equal(r.seconds, 1.5);
  const part = decodeWav(r.wav);
  assert.equal(part.sampleRate, rate);
  part.channels.forEach((c, k) => assert.deepEqual(c, whole.channels[k].subarray(sec(1, rate), sec(2.5, rate))));
  // a recorder that never went back to write the data size
  const streamed = Buffer.from(bytes);
  streamed.writeUInt32LE(0, streamed.indexOf('data', 0, 'latin1') + 4);
  await fs.writeFile(file, streamed);
  assert.deepEqual(decodeWav((await readWavRange(file, 1, 2.5)).wav).channels, part.channels);
  await fs.writeFile(file, 'not a wav at all');
  await assert.rejects(readWavRange(file, 0, 1), (e) => e.status === 415);
});

test('voice options are checked before anything runs', () => {
  assert.throws(() => voiceOptions({}), /voiceSampleId is required/);
  assert.throws(() => voiceOptions({ voiceSampleId: 's', start: 5, end: 5 }), /end must come after start/);
  assert.throws(() => voiceOptions({ voiceSampleId: 's', pitchShift: 1.5 }), /pitchShift must be a whole number/);
  assert.throws(() => voiceOptions({ voiceSampleId: 's', steps: 2 }), /steps must be a whole number from 4 to 100/);
  assert.throws(() => voiceOptions({ voiceSampleId: 's', bitDepth: 32 }), /bitDepth/);
  assert.throws(() => voiceOptions({ voiceSampleId: 's', start: '1' }), /start must be a number/);
  assert.deepEqual(voiceOptions({ voiceSampleId: 's' }), {
    voiceSampleId: 's', start: 0, end: undefined, voiceStart: 0, voiceEnd: undefined, pitchShift: 0, autoPitch: false,
    steps: DEFAULT_STEPS, voiceSeconds: 15, padding: 0, bitDepth: 24, name: ''
  });
});

test('convertSampleVoice: voiced parts go to the GPU, the result lines up with the passage, failures save nothing', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gtd-voice-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const samples = await new SampleLibrary(dir).init();
  const add = (chans, rate, name, ownerId = 'u1') => samples.add({ buffer: Buffer.from(encodeWav(chans, rate)), originalName: `${name}.wav`, mime: 'audio/wav', ownerId, name });
  const left = signal([[1, 0], [3, 0.3], [1, 0], [2, 0.3], [1, 0]], 48000);
  const src = await add([left, left.map((v) => v * 0.5)], 48000, 'Ana');
  const voice = await add([signal([[1, 0], [4, 0.2], [1, 0]], 22050, 330)], 22050, 'Ben');
  const silent = await add([new Float32Array(48000 * 2)], 48000, 'Room tone');
  const foreign = await add([signal([[2, 0.3]], 22050)], 22050, 'Not yours', 'u2');
  const calls = [];
  const echo = { run: async (input) => { calls.push(input); assert.ok(JSON.stringify({ input }).length < GPU_MAX_PAYLOAD); return { audio: input.audio }; } };
  const count = () => samples.list('u1').length;
  const before = count();
  const progress = [];
  const r = await convertSampleVoice({ samples, gpu: echo, userId: 'u1', sampleId: src.id, body: { voiceSampleId: voice.id, start: 0.5, end: 7.5 }, onProgress: (p) => progress.push(p) });
  assert.equal(count(), before + 1);
  assert.equal(r.parts, 1);
  assert.equal(calls.length, 1);
  assert.deepEqual({ ...calls[0], audio: 0, voice: 0 }, { kind: 'voice-convert', audio: 0, voice: 0, pitchShift: 0, autoPitch: false, steps: DEFAULT_STEPS });
  assert.ok(Math.abs(r.voiceSeconds - 4.16) < 0.03, String(r.voiceSeconds));
  assert.deepEqual(progress.at(-1), { progress: 1, total: 1, message: 'Putting the passage back together' });
  const out = decodeWav(await fs.readFile(samples.filePath(r.sample.id, 'u1')));
  assert.equal(out.sampleRate, RATE);
  assert.equal(out.channels.length, 1);
  assert.equal(out.channels[0].length, sec(7));
  // the passage mixed to mono, at 44.1 kHz: what an echoing worker gives back, apart from 16-bit rounding
  const mono = signal([[0.5, 0], [3, 0.225], [1, 0], [2, 0.225], [0.5, 0]]);
  let err = 0;
  let ref = 0;
  for (let i = 0; i < mono.length; i++) { err += (out.channels[0][i] - mono[i]) ** 2; ref += mono[i] ** 2; }
  assert.ok(10 * Math.log10(err / ref) < -40, `error ${10 * Math.log10(err / ref)} dB`);
  assert.equal(out.channels[0][sec(4.3)], 0, 'silence stays silence');

  const fails = { run: async () => { throw new Error('The GPU job failed: CUDA out of memory'); } };
  const no = (body, opts = {}) => convertSampleVoice({ samples, gpu: echo, userId: 'u1', sampleId: src.id, body: { voiceSampleId: voice.id, ...body }, ...opts });
  await assert.rejects(no({}, { gpu: null }), (e) => e.status === 503 && /GPU_WORKER/.test(e.message));
  await assert.rejects(no({ voiceSampleId: foreign.id }), (e) => e.status === 404);
  await assert.rejects(no({}, { sampleId: silent.id }), (e) => e.status === 422 && /silent/.test(e.message));
  await assert.rejects(no({ voiceSampleId: silent.id }), (e) => e.status === 422 && /0\.0 s of voice/.test(e.message));
  await assert.rejects(no({}, { gpu: fails }), (e) => e.status === 502 && /CUDA out of memory/.test(e.message));
  await assert.rejects(no({}, { gpu: { run: async () => { throw new Error("The GPU job failed: ValueError: unknown job kind 'voice-convert' (kinds: echo, gain)"); } } }), /rebuild its image/);
  await assert.rejects(no({}, { gpu: { run: async () => ({ audio: Buffer.from(encodeWav([new Float32Array(100)], RATE)).toString('base64') }) } }), /back 0\.00 s long/);
  await assert.rejects(no({ start: 1, end: 1 + 601 }), /at most 10 minutes/);
  assert.equal(count(), before + 1, 'nothing saved by a failed conversion');
});

test('voice jobs: checked when started, run on without the caller, polled and stopped by their owner only', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gtd-voice-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const samples = await new SampleLibrary(dir).init();
  const add = (chans, name) => samples.add({ buffer: Buffer.from(encodeWav(chans, RATE)), originalName: `${name}.wav`, mime: 'audio/wav', ownerId: 'u1', name });
  const src = await add([signal([[0.5, 0], [2, 0.3], [0.5, 0]])], 'Ana');
  const voice = await add([signal([[3, 0.2]], RATE, 330)], 'Ben');
  const gates = [];
  // each GPU part waits until the test lets it through, or fails once the job is stopped
  const gpu = { run: (input, { signal: stop } = {}) => new Promise((resolve, reject) => {
    gates.push(() => resolve({ audio: input.audio }));
    stop?.addEventListener('abort', () => reject(new Error('The GPU job was stopped')));
  }) };
  const jobs = createVoiceJobs({ samples, gpu });
  const body = { voiceSampleId: voice.id };
  assert.throws(() => jobs.start('u1', src.id, {}), /voiceSampleId/); // nothing starts on a bad request
  assert.throws(() => jobs.start('u2', src.id, body), (e) => e.status === 404);
  const until = async (id, state) => { while (jobs.get(id, 'u1').state !== state) await new Promise((r) => setImmediate(r)); return jobs.get(id, 'u1'); };
  const waitGate = async () => { while (!gates.length) await new Promise((r) => setImmediate(r)); return gates.shift(); };
  const before = samples.list('u1').length;

  const a = jobs.start('u1', src.id, body);
  assert.equal(a.state, 'running');
  assert.throws(() => jobs.get(a.id, 'u2'), (e) => e.status === 404);
  assert.throws(() => jobs.cancel(a.id, 'u2'), (e) => e.status === 404);
  (await waitGate())();
  const done = await until(a.id, 'done');
  assert.equal(done.result.parts, 1);
  assert.equal(samples.list('u1').length, before + 1);

  const b = jobs.start('u1', src.id, body);
  await waitGate(); // its part is at the GPU: stop it there
  jobs.cancel(b.id, 'u1');
  assert.deepEqual((await until(b.id, 'cancelled')).error, { status: 499, message: 'Stopped' });
  assert.equal(samples.list('u1').length, before + 1);

  const running = [1, 2, 3].map(() => jobs.start('u1', src.id, body));
  assert.throws(() => jobs.start('u1', src.id, body), (e) => e.status === 429);
  for (const j of running) jobs.cancel(j.id, 'u1');
  for (const j of running) await until(j.id, 'cancelled');
});

test('remote backend: a conversion is started, polled to its end with progress, and stopped when the caller stops', async (t) => {
  const seen = [];
  const states = { a: ['running', 'running', 'done'], b: ['running', 'failed'], c: ['running', 'running', 'running', 'running'] };
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const id = req.method === 'POST' ? req.url.split('/')[3] : req.url.split('/').pop(); // sample a starts job a
    const state = req.method === 'DELETE' ? 'cancelled' : states[id].shift();
    const job = { id, state, progress: { progress: seen.length, total: 9, message: 'part' }, ...(state === 'done' && { result: { parts: 2 } }), ...(state === 'failed' && { error: { status: 422, message: 'silent' } }) };
    req.resume();
    res.writeHead(req.method === 'POST' ? 202 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(job));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const remote = createRemoteBackend(`http://127.0.0.1:${server.address().port}`);
  const progress = [];
  assert.deepEqual(await remote.convertVoice('a', {}, { onProgress: (p) => progress.push(p.progress) }), { parts: 2 });
  assert.deepEqual(progress, [2, 3]);
  await assert.rejects(remote.convertVoice('b', {}), (e) => e.status === 422 && e.message === 'silent');
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 2500);
  await assert.rejects(remote.convertVoice('c', {}, { signal: stop.signal }), /was stopped/);
  assert.equal(seen.at(-1), 'DELETE /api/voice-jobs/c');
});

async function library(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gtd-voice-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const samples = await new SampleLibrary(dir).init();
  const add = (chans, name, ownerId = 'u1') => samples.add({ buffer: Buffer.from(encodeWav(chans, RATE)), originalName: `${name}.wav`, mime: 'audio/wav', ownerId, name });
  return { samples, add };
}
const tick = () => new Promise((r) => setImmediate(r));

test('a cancel that lands while the result is being saved never becomes a result: the job stays cancelled and the sample is gone', async (t) => {
  const { samples, add } = await library(t);
  const src = await add([signal([[0.5, 0], [2, 0.3], [0.5, 0]])], 'Ana');
  const voice = await add([signal([[3, 0.2]], RATE, 330)], 'Ben');
  const before = samples.list('u1').length;
  let release;
  const held = new Promise((r) => { release = r; });
  // the last GPU part answers late: the cancel arrives before its audio is put together
  const gpu = { run: async (input) => { await held; return { audio: input.audio }; } };
  const jobs = createVoiceJobs({ samples, gpu });
  const job = jobs.start('u1', src.id, { voiceSampleId: voice.id });
  await tick();
  jobs.cancel(job.id, 'u1');
  release(); // a late COMPLETED from the provider, after the cancel
  for (let i = 0; i < 200; i++) await tick();
  await new Promise((r) => setTimeout(r, 300));
  const after = jobs.get(job.id, 'u1');
  assert.equal(after.state, 'cancelled');
  assert.equal(after.result, undefined);
  assert.equal(samples.list('u1').length, before, 'no sample was left behind');
  // and a cancelled job cannot be cancelled into something else, or finished
  assert.equal(jobs.cancel(job.id, 'u1').state, 'cancelled');
});

test('the per-user cap holds for every way in: direct calls (MCP) count against the same limit as polled jobs', async (t) => {
  const { samples, add } = await library(t);
  const src = await add([signal([[0.5, 0], [2, 0.3], [0.5, 0]])], 'Ana');
  const voice = await add([signal([[3, 0.2]], RATE, 330)], 'Ben');
  const gates = [];
  const gpu = { run: (input) => new Promise((resolve) => gates.push(() => resolve({ audio: input.audio }))) };
  const body = { voiceSampleId: voice.id };
  const direct = [1, 2, 3].map(() => convertSampleVoice({ samples, gpu, userId: 'u1', sampleId: src.id, body }));
  await assert.rejects(convertSampleVoice({ samples, gpu, userId: 'u1', sampleId: src.id, body }), (e) => e.status === 429);
  assert.throws(() => createVoiceJobs({ samples, gpu }).start('u1', src.id, body), (e) => e.status === 429);
  // another user is not held up by them
  const other = await samples.add({ buffer: Buffer.from(encodeWav([signal([[2, 0.3]])], RATE)), originalName: 'o.wav', mime: 'audio/wav', ownerId: 'u2', name: 'Other' });
  const otherVoice = await samples.add({ buffer: Buffer.from(encodeWav([signal([[3, 0.2]], RATE, 330)], RATE)), originalName: 'v.wav', mime: 'audio/wav', ownerId: 'u2', name: 'OtherVoice' });
  const p2 = convertSampleVoice({ samples, gpu, userId: 'u2', sampleId: other.id, body: { voiceSampleId: otherVoice.id } });
  for (let i = 0; i < 4000 && gates.length < 4; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(gates.length, 4, 'all four reached the GPU');
  gates.splice(0).forEach((g) => g());
  await Promise.all([...direct, p2]);
  const again = convertSampleVoice({ samples, gpu, userId: 'u1', sampleId: src.id, body });
  for (let i = 0; i < 4000 && !gates.length; i++) await new Promise((r) => setTimeout(r, 5));
  gates.splice(0).forEach((g) => g());
  await again; // slots were released
});

test('the result carries its provenance (job, model, settings, device) and a range past the audio is refused, never shortened', async (t) => {
  const { samples, add } = await library(t);
  const src = await add([signal([[0.5, 0], [3, 0.3], [0.5, 0]])], 'Ana');
  const voice = await add([signal([[3, 0.2]], RATE, 330)], 'Ben');
  const gpu = { run: async (input) => ({ audio: input.audio, device: 'cpu' }) };
  const r = await convertSampleVoice({ samples, gpu, userId: 'u1', sampleId: src.id, body: { voiceSampleId: voice.id, start: 1, end: 3, padding: 0.5, pitchShift: -3, steps: 12 }, jobId: 'job-xyz' });
  assert.equal(r.jobId, 'job-xyz');
  assert.deepEqual(r.range, { start: 1, end: 3 });
  assert.deepEqual([r.start, r.end], [0.5, 3.5], 'the sample holds the handles around the range');
  assert.equal(r.sample.duration, 3);
  const saved = samples.get(r.sample.id, 'u1');
  assert.equal(saved.provenance.jobId, 'job-xyz');
  assert.equal(saved.provenance.device, 'cpu');
  assert.match(saved.provenance.model, /Seed-VC/);
  assert.deepEqual(saved.provenance.settings, { pitchShift: -3, autoPitch: false, steps: 12, voiceSeconds: 15, padding: 0.5 });
  assert.deepEqual(saved.provenance.source, { sampleId: src.id, name: 'Ana', start: 0.5, end: 3.5 });
  // it survives a reload of the library
  const reloaded = await new SampleLibrary(samples.dir.replace(/\/samples$/, '')).init();
  assert.equal(reloaded.get(r.sample.id, 'u1').provenance.jobId, 'job-xyz');
  const refused = (body) => convertSampleVoice({ samples, gpu, userId: 'u1', sampleId: src.id, body: { voiceSampleId: voice.id, ...body } });
  await assert.rejects(refused({ start: 1, end: 4.5 }), (e) => e.status === 400 && /past the end/.test(e.message));
  await assert.rejects(refused({ padding: 3 }), /padding must be/);
});

test('a worker failure, a lost provider reply or a stop never logs audio, and the user message stays short', async (t) => {
  const { samples, add } = await library(t);
  const src = await add([signal([[0.5, 0], [2, 0.3], [0.5, 0]])], 'Ana');
  const voice = await add([signal([[3, 0.2]], RATE, 330)], 'Ben');
  const logged = [];
  const orig = [console.error, console.log, console.warn];
  console.error = console.log = console.warn = (...a) => logged.push(a.map((x) => (x instanceof Error ? `${x.message}\n${x.stack}` : String(x))).join(' '));
  t.after(() => { [console.error, console.log, console.warn] = orig; });
  const gpu = { run: async (input) => { throw new Error(`The GPU job failed: ValueError ${input.audio.slice(0, 200)}`); } };
  const jobs = createVoiceJobs({ samples, gpu });
  const job = jobs.start('u1', src.id, { voiceSampleId: voice.id });
  for (let i = 0; i < 300 && jobs.get(job.id, 'u1').state === 'running'; i++) await new Promise((r) => setTimeout(r, 5));
  const done = jobs.get(job.id, 'u1');
  assert.equal(done.state, 'failed');
  assert.ok(done.error.message.length < 400);
  assert.ok(logged.every((l) => !/UklGR/.test(l)), 'no base64 audio (a WAV header) in the log');
});
