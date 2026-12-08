import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createGpuClient, GPU_MAX_PAYLOAD } from '../src/gpu.js';

const KEY = 'rpa_SECRET_TEST_KEY';
const EP = 'abc123xyz';

/** A fake RunPod (or local worker): `reply(req)` answers each call; every call is recorded. */
function fake(reply) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const req = { path: u.pathname, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null, signal: init.signal };
    calls.push(req);
    const r = await reply(req, calls);
    if (r instanceof Error) throw r;
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status ?? 200 });
  };
  return { fetchImpl, calls };
}
const runpod = (reply, opts = {}) => {
  const f = fake(reply);
  return { ...f, gpu: createGpuClient({ mode: 'runpod', endpointId: EP, apiKey: KEY, fetchImpl: f.fetchImpl, pollMs: [1, 2], ...opts }) };
};
const posts = (calls, what) => calls.filter((c) => c.method === 'POST' && c.path.includes(`/${what}`)).length;

test('RunPod: /run, then /status until the job completes; the key goes in the header, progress follows the state', async () => {
  const states = ['IN_QUEUE', 'IN_PROGRESS', 'IN_PROGRESS', 'COMPLETED'];
  const { gpu, calls } = runpod((req) => (req.method === 'POST'
    ? { body: { id: 'job-1', status: 'IN_QUEUE' } }
    : { body: { id: 'job-1', status: states.shift(), ...(states.length === 0 && { output: { kind: 'echo', worker: '1' } }) } }));
  const seen = [];
  const out = await gpu.run({ kind: 'echo' }, { onProgress: (p) => seen.push(p.status), timeoutMs: 60000 });
  assert.deepEqual(out, { kind: 'echo', worker: '1' });
  assert.equal(calls[0].path, `/v2/${EP}/run`);
  assert.equal(calls[0].headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(calls[0].body, { input: { kind: 'echo' }, policy: { executionTimeout: 60000, ttl: 660000 } });
  assert.ok(calls.slice(1).every((c) => c.method === 'GET' && c.path === `/v2/${EP}/status/job-1`));
  assert.deepEqual(seen, ['IN_QUEUE', 'IN_PROGRESS', 'COMPLETED']);
  assert.equal(gpu.describe(), `RunPod endpoint ${EP}`);
});

test('RunPod: dropped or failing polls are retried, the job is never submitted twice', async () => {
  let n = 0;
  const { gpu, calls } = runpod((req) => {
    if (req.method === 'POST') return { body: { id: 'j', status: 'IN_QUEUE' } };
    n++;
    if (n === 1) return new Error('socket hang up');
    if (n === 2) return { status: 503, body: { error: 'busy' } };
    if (n === 3) return { status: 429 };
    return { body: { id: 'j', status: 'COMPLETED', output: { ok: true } } };
  });
  assert.deepEqual(await gpu.run({ kind: 'echo' }), { ok: true });
  assert.equal(posts(calls, 'run'), 1);
});

test('RunPod: failures say what the worker said, without the key; a job past its deadline or aborted is cancelled', async () => {
  // a handler that raised: RunPod's error is a JSON string with the message and a traceback
  const failed = runpod((req) => (req.method === 'POST' ? { body: { id: 'j', status: 'IN_QUEUE' } } : {
    body: { id: 'j', status: 'FAILED', error: JSON.stringify({ error_type: "<class 'ValueError'>", error_message: 'db must be a number from -60 to 24', error_traceback: 'Traceback…' }) }
  }));
  await assert.rejects(failed.gpu.run({ kind: 'gain' }), /^Error: The GPU job failed: db must be a number from -60 to 24$/);
  for (const [status, re] of [['CANCELLED', /was cancelled/], ['TIMED_OUT', /timed out on the worker/], ['WHAT', /unknown job state \(WHAT\)/]]) {
    const r = runpod((req) => (req.method === 'POST' ? { body: { id: 'j', status: 'IN_QUEUE' } } : { body: { id: 'j', status } }));
    await assert.rejects(r.gpu.run({ kind: 'echo' }), re);
  }
  const gone = runpod((req) => (req.method === 'POST' ? { body: { id: 'j', status: 'IN_QUEUE' } } : { status: 404 }));
  await assert.rejects(gone.gpu.run({ kind: 'echo' }), /gone from RunPod/);

  const slow = runpod((req) => (req.method === 'POST' && req.path.endsWith('/run') ? { body: { id: 'j/1', status: 'IN_QUEUE' } } : { body: { id: 'j/1', status: 'IN_PROGRESS' } }), { pollMs: [5, 10] });
  await assert.rejects(slow.gpu.run({ kind: 'echo' }, { timeoutMs: 60 }), /took longer than 0 s and was cancelled/);
  assert.equal(slow.calls.at(-1).path, `/v2/${EP}/cancel/j%2F1`);

  const ac = new AbortController();
  const stopped = runpod((req) => {
    if (req.method === 'GET') setImmediate(() => ac.abort());
    return req.path.endsWith('/run') ? { body: { id: 'j', status: 'IN_QUEUE' } } : { body: { id: 'j', status: 'IN_PROGRESS' } };
  });
  await assert.rejects(stopped.gpu.run({ kind: 'echo' }, { signal: ac.signal }), /The GPU job was stopped/);
  assert.equal(posts(stopped.calls, 'cancel'), 1);

  const refused = runpod(() => ({ status: 401, body: { error: `bad key ${KEY}` } }));
  const e = await refused.gpu.run({ kind: 'echo' }).catch((x) => x);
  assert.match(e.message, /refused the API key/);
  assert.ok(!e.message.includes(KEY));
});

test('a job over RunPod\'s 10 MB request limit is refused before anything is sent', async () => {
  const { gpu, calls } = runpod(() => ({ body: {} }));
  await assert.rejects(gpu.run({ kind: 'gain', db: 0, audio: 'A'.repeat(GPU_MAX_PAYLOAD) }), /too large \(10\.0 MB; at most 10 MB\)/);
  assert.equal(calls.length, 0);
  await assert.rejects(gpu.run({ audio: 'x' }), /needs an input such as/);
});

test('local worker container: one /runsync call, no key; its failures come back as errors', async () => {
  const f = fake((req) => (req.body.input.kind === 'echo'
    ? { body: { id: 'local-1', status: 'COMPLETED', output: { kind: 'echo' } } }
    : { body: { id: 'local-2', status: 'FAILED', error: 'Traceback (most recent call last):\n  File "handler.py"\nValueError: unknown job kind \'x\'' } }));
  const gpu = createGpuClient({ mode: 'local', url: 'http://127.0.0.1:8000/', fetchImpl: f.fetchImpl });
  assert.deepEqual(await gpu.run({ kind: 'echo' }), { kind: 'echo' });
  assert.deepEqual(f.calls[0], { ...f.calls[0], path: '/runsync', method: 'POST', body: { input: { kind: 'echo' } } });
  assert.equal(f.calls[0].headers.authorization, undefined);
  await assert.rejects(gpu.run({ kind: 'x' }), /^Error: The GPU job failed: ValueError: unknown job kind 'x'$/);
  assert.equal(gpu.describe(), 'the worker container at http://127.0.0.1:8000');
});

test('local worker over real HTTP: late answers arrive; a deadline, a stop or nobody listening says so', async (t) => {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (b) => { body += b; });
    req.on('end', () => {
      const { input } = JSON.parse(body);
      const reply = () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'l1', status: 'COMPLETED', output: { kind: input.kind } }));
      if (input.kind === 'slow') setTimeout(reply, 1500); // past the 1 s floor of a call's own timeout
      else reply();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const gpu = createGpuClient({ mode: 'local', url: `http://127.0.0.1:${server.address().port}` });
  assert.deepEqual(await gpu.run({ kind: 'echo' }), { kind: 'echo' });
  assert.deepEqual(await gpu.run({ kind: 'slow' }), { kind: 'slow' });
  await assert.rejects(gpu.run({ kind: 'slow' }, { timeoutMs: 50 }), /^Error: The GPU job took longer than 0 s \(GPU_TIMEOUT_SEC\)$/);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 50);
  await assert.rejects(gpu.run({ kind: 'slow' }, { signal: ac.signal }), /^Error: The GPU job was stopped$/);
  const gone = http.createServer();
  await new Promise((resolve) => gone.listen(0, '127.0.0.1', resolve));
  const port = gone.address().port;
  await new Promise((resolve) => gone.close(resolve));
  await assert.rejects(createGpuClient({ mode: 'local', url: `http://127.0.0.1:${port}` }).run({ kind: 'echo' }), /did not answer \(ECONNREFUSED\)/);
});

test('configuration: no worker without a mode; a mode without what it needs is an error', () => {
  assert.equal(createGpuClient({ mode: '' }), null);
  assert.throws(() => createGpuClient({ mode: 'runpod', apiKey: KEY }), /RUNPOD_ENDPOINT_ID/);
  assert.throws(() => createGpuClient({ mode: 'runpod', endpointId: '../x', apiKey: KEY }), /RUNPOD_ENDPOINT_ID/);
  assert.throws(() => createGpuClient({ mode: 'runpod', endpointId: EP }), /RUNPOD_API_KEY/);
  assert.throws(() => createGpuClient({ mode: 'local', url: 'file:///etc/passwd' }), /GPU_WORKER_URL/);
});

// The real worker container, when one runs here: GPU_WORKER_URL=http://127.0.0.1:8000 npm test -w server
test('the worker container: echo and a gain round trip', { skip: !process.env.GPU_WORKER_URL && 'GPU_WORKER_URL is not set' }, async () => {
  const gpu = createGpuClient({ mode: 'local', url: process.env.GPU_WORKER_URL, timeoutMs: 60000 });
  assert.equal((await gpu.run({ kind: 'echo' })).kind, 'echo');
  // 0.1 s of a 16-bit mono ramp at 8 kHz, 6 dB quieter: every sample halves (to the nearest step)
  const frames = 800;
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + frames * 2, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) wav.writeInt16LE(i * 40 - 16000, 44 + i * 2);
  const out = await gpu.run({ kind: 'gain', db: 20 * Math.log10(0.5), audio: wav.toString('base64') });
  assert.deepEqual([out.sampleRate, out.channels, out.frames], [8000, 1, frames]);
  const back = Buffer.from(out.audio, 'base64');
  for (let i = 0; i < frames; i++) assert.ok(Math.abs(back.readInt16LE(44 + i * 2) - (i * 40 - 16000) / 2) <= 1, `sample ${i}`);
  await assert.rejects(gpu.run({ kind: 'gain', db: 99, audio: wav.toString('base64') }), /db must be a number from -60 to 24/);
  // the studio's own WAVs both ways: more than 2 channels have a WAVE_FORMAT_EXTENSIBLE header
  const { encodeWav, decodeWav } = await import('@greanteadawy/core');
  const chans = [0.5, -0.25, 0.125].map((a) => Float32Array.from({ length: frames }, (_, i) => a * Math.sin(i / 5)));
  const multi = await gpu.run({ kind: 'gain', db: 20 * Math.log10(0.5), audio: Buffer.from(encodeWav(chans, 8000, { dither: false })).toString('base64') });
  assert.deepEqual([multi.sampleRate, multi.channels, multi.frames], [8000, 3, frames]);
  const dec = decodeWav(Buffer.from(multi.audio, 'base64'));
  assert.equal(dec.channels.length, 3);
  dec.channels.forEach((c, k) => c.forEach((v, i) => assert.ok(Math.abs(v - chans[k][i] / 2) < 3 / 32768, `channel ${k} sample ${i}`)));
});

test('the worker container: voice-convert keeps the passage\'s length, silence stays silent, bad input is refused', { skip: !process.env.GPU_WORKER_URL && 'GPU_WORKER_URL is not set' }, async () => {
  const { encodeWav, decodeWav } = await import('@greanteadawy/core');
  const gpu = createGpuClient({ mode: 'local', url: process.env.GPU_WORKER_URL, timeoutMs: 600000 });
  const RATE = 44100;
  /** A sung vowel: 8 harmonics of `f0` with a 5 Hz vibrato, faded in and out. */
  const sung = (seconds, f0) => {
    const x = new Float32Array(Math.round(seconds * RATE));
    let phase = 0;
    for (let i = 0; i < x.length; i++) {
      phase += (2 * Math.PI * f0 * (1 + 0.01 * Math.sin((2 * Math.PI * 5 * i) / RATE))) / RATE;
      let v = 0;
      for (let h = 1; h <= 8; h++) v += Math.sin(h * phase) / h;
      x[i] = 0.2 * v * Math.min(1, i / 2000, (x.length - i) / 2000);
    }
    return x;
  };
  const wav = (...chans) => Buffer.from(encodeWav(chans, RATE, { dither: false })).toString('base64');
  const source = sung(2, 220);
  const voice = wav(sung(3, 330));
  const job = (extra) => gpu.run({ kind: 'voice-convert', audio: wav(source), voice, steps: 4, ...extra });
  // refused before any model loads
  await assert.rejects(job({ audio: wav(source, source) }), /audio must be mono at 44\.1 kHz/);
  await assert.rejects(job({ steps: 2 }), /steps must be a whole number from 4 to 100/);
  await assert.rejects(job({ voice: wav(new Float32Array(2 * RATE)) }), /voice is silent/);
  const out = await job();
  assert.deepEqual([out.kind, out.sampleRate, out.channels], ['voice-convert', RATE, 1]);
  const y = decodeWav(Buffer.from(out.audio, 'base64')).channels[0];
  assert.ok(source.length - y.length >= 0 && source.length - y.length < 512, `${y.length} samples for ${source.length}`);
  assert.ok(y.every(Number.isFinite) && y.some((v) => Math.abs(v) > 0.01), 'converted audio came back');
  const silent = decodeWav(Buffer.from((await job({ audio: wav(new Float32Array(RATE)) })).audio, 'base64')).channels[0];
  assert.equal(silent.length, Math.floor(RATE / 512) * 512);
  assert.ok(silent.every((v) => v === 0));
});
