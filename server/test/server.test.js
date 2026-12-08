import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startServer, agent, openSocket, waitFor, makeWav, mcpClient, callTool } from './helpers.js';
import { ProjectStore } from '../src/store.js';

let srv;
let user;

before(async () => {
  srv = await startServer();
  user = agent(srv.base);
  await user.post('/api/auth/setup', { username: 'tester', password: 'tester-pass' });
});
after(async () => srv.close());

test('REST: projects, ops validation, templates, export', async () => {
  const list = (await user.get('/api/projects')).body;
  const id = list[0].id;
  const r = await user.post(`/api/projects/${id}/ops`, { ops: [{ type: 'project/update', patch: { bpm: 150 } }] });
  assert.equal(r.status, 200);
  assert.equal(r.body.project.bpm, 150);
  assert.equal((await user.post(`/api/projects/${id}/ops`, { ops: [{ type: 'channel/remove', id: 'nope' }] })).status, 400);
  assert.equal((await user.post(`/api/projects/${id}/ops`, { ops: [] })).status, 400);
  assert.equal((await user.post('/api/projects', { template: 'nope' })).status, 400);
  const created = await user.post('/api/projects', { name: 'House', template: 'house' });
  assert.equal(created.status, 201);
  assert.ok(created.body.playlist.clips.length > 0);
  const exp = await user.get(`/api/projects/${created.body.id}/export`);
  assert.equal(exp.body.ownerId, undefined);
  assert.equal((await user.post('/api/projects', { project: exp.body, name: 'Imported' })).status, 201);
  const dup = await user.post(`/api/projects/${created.body.id}/duplicate`, { name: 'Copy' });
  assert.equal(dup.body.name, 'Copy');
  assert.equal((await user.del(`/api/projects/${dup.body.id}`)).status, 200);
  // versions via REST
  const v = await user.post(`/api/projects/${id}/versions`, { name: 'v1' });
  assert.equal(v.status, 201);
  assert.equal((await user.get(`/api/projects/${id}/versions`)).body[0].name, 'v1');
  assert.equal((await user.post(`/api/projects/${id}/versions/${v.body.id}/restore`)).status, 200);
  assert.equal((await user.get('/api/projects/../../etc/passwd')).status, 404);
  assert.equal((await user.post('/api/projects/bad%20id/ops', { ops: [{ type: 'project/update', patch: {} }] })).status, 400);
});

test('version: one version across the workspaces; the About dialog reads it from /api/status', async () => {
  const read = async (f) => JSON.parse(await fs.readFile(new URL(`../../${f}`, import.meta.url), 'utf8')).version;
  const versions = await Promise.all(['package.json', 'server/package.json', 'client/package.json', 'packages/core/package.json'].map(read));
  assert.equal(new Set(versions).size, 1, `package versions differ: ${versions}`);
  const status = (await user.get('/api/status')).body;
  assert.equal(status.version, versions[0]);
});

test('security: host header, cross-origin requests and websockets, safe sample content-type', async () => {
  const status = await new Promise((resolve, reject) => {
    const req = http.request(`${srv.base}/api/auth/status`, { headers: { host: 'evil.example.com' } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 403); // (only /api/health answers to any Host name)
  const csrf = await user.post('/api/projects', { name: 'x' }, { origin: 'http://evil.example' });
  assert.equal(csrf.status, 403);
  const ws = new (await import('ws')).default(`${srv.base.replace('http', 'ws')}/ws`, { headers: { origin: 'http://evil.example', cookie: user.cookie } });
  const res = await new Promise((resolve) => { ws.on('open', () => resolve('open')); ws.on('unexpected-response', (q, r) => resolve(r.statusCode)); ws.on('error', () => resolve('error')); });
  assert.notEqual(res, 'open');
  const fd = new FormData();
  fd.append('file', new Blob([makeWav(0.1)], { type: 'text/html' }), 'evil.wav');
  const up = await user.post('/api/samples', fd);
  assert.equal(up.status, 201);
  const file = await fetch(`${srv.base}/api/samples/${up.body.id}/file`, { headers: { cookie: user.cookie } });
  assert.equal(file.headers.get('content-type'), 'audio/wav');
  assert.equal(file.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await user.del(`/api/samples/${up.body.id}`)).status, 200);
  const bad = new FormData();
  bad.append('file', new Blob(['<html>'], { type: 'text/html' }), 'x.html');
  assert.equal((await user.post('/api/samples', bad)).status, 400);
});

test('websocket live sync: ack, reject + resync, dedupe of re-sent ops', async () => {
  const pid = (await user.get('/api/projects')).body[0].id;
  const sock = openSocket(srv.base, user.cookie);
  assert.equal(await sock.opened, true);
  sock.ws.send(JSON.stringify({ type: 'hello', clientId: 'c1' }));
  sock.ws.send(JSON.stringify({ type: 'subscribe', projectId: pid }));
  await waitFor(() => sock.messages.find((m) => m.type === 'project'));
  const op = { type: 'ops', projectId: pid, opId: 'op-1', ops: [{ type: 'clip/add', clips: [{ id: 'clip_dup', kind: 'pattern', refId: (await user.get(`/api/projects/${pid}`)).body.patterns[0].id, track: 9, start: 0, length: 96 }] }] };
  sock.ws.send(JSON.stringify(op));
  await waitFor(() => sock.messages.find((m) => m.type === 'ack' && m.opId === 'op-1'));
  sock.ws.send(JSON.stringify(op));
  await waitFor(() => sock.messages.find((m) => m.type === 'ack' && m.opId === 'op-1' && m.duplicate));
  const p = (await user.get(`/api/projects/${pid}`)).body;
  assert.equal(p.playlist.clips.filter((c) => c.id === 'clip_dup').length, 1);
  sock.ws.send(JSON.stringify({ type: 'ops', projectId: pid, opId: 'op-2', ops: [{ type: 'pattern/update', id: 'missing', patch: {} }] }));
  await waitFor(() => sock.messages.find((m) => m.type === 'reject' && m.opId === 'op-2' && m.project));
  sock.ws.close();
});

test('parallel edits are serialized (standalone stdio store: no cache, immediate writes)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gtd-par-'));
  const store = await new ProjectStore(dir, { saveDelay: 0, cache: false }).init();
  const p = await store.create({ ownerId: 'usr_x', name: 'Par', template: 'empty' });
  await Promise.all(Array.from({ length: 12 }, (_, i) => store.applyOps(p.id, [{ type: 'channel/add', channel: { id: `ch_p${i}`, name: `C${i}`, kind: 'kick', mixerTrack: 'auto' } }], { userId: 'usr_x' })));
  const saved = await new ProjectStore(dir, { saveDelay: 0, cache: false }).get(p.id);
  assert.equal(saved.channels.length, 12);
  assert.equal(new Set(saved.channels.map((c) => c.mixerTrack)).size, 12);
  await assert.rejects(store.applyOps(p.id, [{ type: 'project/update', patch: { bpm: 90 } }], { userId: 'usr_other' }), /not found/);
  await fs.rm(dir, { recursive: true, force: true });
});

test('orphaned data (from before accounts existed) is adopted by the first admin', async () => {
  const s2 = await startServer();
  const store = new ProjectStore(s2.dataDir);
  await store.init();
  // simulate a legacy project file without ownerId
  const legacy = { ...(await s2.store.create({ ownerId: 'tmp', name: 'Legacy' })) };
  delete legacy.ownerId;
  await fs.writeFile(path.join(s2.dataDir, 'projects', `${legacy.id}.json`), JSON.stringify(legacy));
  s2.store.cache.clear();
  const a = agent(s2.base);
  await a.post('/api/auth/setup', { username: 'admin', password: 'admin-pass' });
  const names = (await a.get('/api/projects')).body.map((p) => p.name);
  assert.ok(names.includes('Legacy'));
  await s2.close();
});

test('speakers: marked turns, script alignment and diarization become named turns and per-speaker stems (stub models)', async () => {
  const { analyzeSpeakers } = await import('../src/speech/pipeline.js');
  const { encodeWav, decodeWav, requiredSpeechModels: requiredModels } = await import('@greanteadawy/core');
  const sr = 16000;
  const tone = new Float32Array(sr * 12).fill(0.5);
  tone.fill(0, sr * 4 - 800, sr * 4 + 800); // pauses where the turns change
  tone.fill(0, sr * 8 - 800, sr * 8 + 800);
  const wav = encodeWav([tone], sr, { bitDepth: 16, dither: false });
  const clusters = [{ speaker: 7, start: 0, end: 4 }, { speaker: 3, start: 4.1, end: 8 }, { speaker: 7, start: 8.1, end: 12 }];
  const engine = {
    diarizer: () => ({ run: () => clusters }),
    aligner: () => ({ align: (_, text) => text.split(' ').map((w, i) => ({ start: i * 0.5, end: i * 0.5 + 0.4, text: w })) }),
    vocals: (c) => c
  };
  const diarized = analyzeSpeakers(wav, { numSpeakers: 3 }, engine);
  assert.deepEqual(diarized.segments.map((s) => s.speaker), ['Speaker 1', 'Speaker 2', 'Speaker 1']);
  assert.match(diarized.warnings[0], /only 2 could be told apart/);
  // marks a little off the real pauses snap to them; a labelled range names its cluster and the gap is filled in
  const marked = analyzeSpeakers(wav, { turns: [{ speaker: 'Ana', start: 0.1, end: 3.9 }, { speaker: 'Ben', start: 4.2 }, { speaker: 'Ana', start: 7.8 }], snap: true, fill: false }, engine);
  assert.deepEqual(marked.segments.map((s) => [s.speaker, Math.round(s.start * 10) / 10, Math.round(s.end * 10) / 10]), [['Ana', 0.1, 4], ['Ben', 4, 8], ['Ana', 8, 12]]);
  const filled = analyzeSpeakers(wav, { turns: [{ speaker: 'Ana', start: 0, end: 4 }, { speaker: 'Ben', start: 4.1, end: 8 }] }, engine);
  assert.equal(filled.mode, 'marked+diarized');
  assert.deepEqual(filled.segments.map((s) => s.speaker), ['Ana', 'Ben', 'Ana']);
  // a script without times: turn times come from its words; a missing word is refused
  const script = '[Ana] one two three\n[Ben] four five';
  const aligned = analyzeSpeakers(wav, { script, isolate: true }, engine);
  assert.deepEqual(aligned.segments.map((s) => [s.speaker, s.start, s.end]), [['Ana', 0, 1.4], ['Ben', 1.5, 2.4]]);
  assert.equal(aligned.stems.length, 2);
  const ana = decodeWav(aligned.stems.find((s) => s.speaker === 'Ana').wav).channels[0];
  assert.equal(ana.length, tone.length);
  assert.ok(Math.abs(ana[sr * 0.7] - 0.5) < 1e-3 && ana[sr * 2] === 0);
  // at most 32 tracks: those of the speakers who talk most
  const crowd = analyzeSpeakers(wav, { turns: Array.from({ length: 33 }, (_, i) => ({ speaker: `P${i}`, start: i * 0.3 })), isolate: true, snap: false }, engine);
  assert.deepEqual([crowd.stems.length, crowd.stems[0].speaker], [32, 'P32']);
  assert.match(crowd.warnings.at(-1), /33 speakers were found; only the 32/);
  assert.throws(() => analyzeSpeakers(wav, { script }, { ...engine, aligner: () => ({ align: () => [] }) }), /placed 0 of 5/);
  assert.deepEqual(requiredModels({ script }), ['aligner']);
  assert.deepEqual(requiredModels({ script: '0:01 Ana: hi\n0:05 Ben: yo' }), []);
  assert.deepEqual(requiredModels({ vocals: true }).sort(), ['embedding', 'segmentation', 'vocals']);
});

test('speech worker pool: a worker that dies fails only its own job, and the queue goes on', async () => {
  const { createWorkerPool } = await import('../src/speech/index.js');
  const { Worker } = await import('node:worker_threads');
  const code = `const { parentPort } = require('node:worker_threads');
parentPort.on('message', (m) => (m.crash ? process.exit(3) : parentPort.postMessage({ id: m.id, n: m.n })));`;
  const pool = createWorkerPool(() => new Worker(code, { eval: true }), 1);
  const jobs = [pool.run({ crash: true }), pool.run({ n: 2 }), pool.run({ n: 3 })];
  await assert.rejects(jobs[0], /stopped unexpectedly \(exit 3\)/);
  assert.deepEqual((await Promise.all(jobs.slice(1))).map((m) => m.n), [2, 3]);
});

test('speakers: REST and MCP report missing models, reject non-WAV and foreign samples', async () => {
  const st = (await user.get('/api/speech')).body;
  assert.deepEqual(st.models.map((m) => m.id), ['segmentation', 'embedding', 'aligner', 'vocals']);
  assert.equal(st.models.every((m) => m.installed === false), true);
  const fd = new FormData();
  fd.append('file', new Blob([makeWav(1)], { type: 'audio/wav' }), 'talk.wav');
  const up = await user.post('/api/samples', fd);
  const missing = await user.post(`/api/samples/${up.body.id}/speakers`, {});
  assert.equal(missing.status, 409);
  assert.match(missing.body.error, st.engine ? /Missing speech model/ : /sherpa-onnx-node/);
  assert.equal((await user.post(`/api/samples/${up.body.id}/speakers`, { numSpeakers: 99 })).status, 400);
  assert.equal((await user.post(`/api/samples/${up.body.id}/speakers`, { script: '0:10 Ana: a\n0:05 Ben: b' })).status, 422);
  if (st.engine) {
    // marked turns need no model: each speaker becomes a sample, handed over through files that are gone afterwards
    // (with a crash's day-old leftovers; another process's fresh files stay)
    const stemsDir = path.join(srv.dataDir, 'tmp', 'speech');
    await fs.mkdir(stemsDir, { recursive: true });
    const dayOld = new Date(Date.now() - 2 * 86400e3);
    await fs.writeFile(path.join(stemsDir, 'old-1.wav'), 'left over');
    await fs.utimes(path.join(stemsDir, 'old-1.wav'), dayOld, dayOld);
    await fs.writeFile(path.join(stemsDir, 'other-1.wav'), 'in use');
    const split = await user.post(`/api/samples/${up.body.id}/speakers`, { turns: [{ speaker: 'Ana', start: 0 }, { speaker: 'Ben', start: 0.7 }], isolate: true, snap: false });
    assert.equal(split.status, 200);
    assert.deepEqual(split.body.stems.map((s) => s.speaker), ['Ana', 'Ben']);
    assert.deepEqual(await fs.readdir(stemsDir), ['other-1.wav']);
    for (const s of split.body.stems) await user.del(`/api/samples/${s.sampleId}`);
    await user.del(`/api/samples/folders/${split.body.folder.id}`);
  }
  assert.equal((await user.post('/api/samples/smp_nope/speakers', {})).status, 404);
  const other = agent(srv.base);
  await srv.users.create({ username: 'other', password: 'other-pass-123', role: 'user' });
  await other.post('/api/auth/login', { username: 'other', password: 'other-pass-123' });
  assert.equal((await other.post(`/api/samples/${up.body.id}/speakers`, { script: '0:01 Ana: hi' })).status, 404);
  assert.equal((await other.post('/api/speech/models/segmentation')).status, 403);
  const mcp = await mcpClient(srv.base, (await user.post('/api/me/tokens', { name: 'speech' })).body.token);
  const call = callTool(mcp);
  assert.match(await call('speech_status'), /sherpa-onnx|✘/);
  assert.match(await call('speech_status'), /Voice conversion: unavailable \(no GPU worker/);
  await assert.rejects(call('diarize_sample', { sampleId: up.body.id }), /Missing speech model|sherpa-onnx/);
  // voice conversion: someone else's sample is not found, and without a GPU worker the reply says how to set one up
  const before = (await user.get('/api/samples')).body.length;
  assert.equal((await other.post(`/api/samples/${up.body.id}/voice`, { voiceSampleId: up.body.id })).status, 404);
  assert.equal((await user.post(`/api/samples/${up.body.id}/voice`, {})).status, 400);
  await assert.rejects(call('convert_voice', { sampleId: up.body.id, voiceSampleId: up.body.id }), /GPU_WORKER=local or runpod/);
  assert.equal((await user.get('/api/samples')).body.length, before);
  await mcp.close();
  await user.del(`/api/samples/${up.body.id}`);
});

test('store: a cold read that finishes after an edit does not bring back the old project', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gtd-race-'));
  try {
    const first = await new ProjectStore(dir).init();
    const p = await first.create({ ownerId: 'u1', name: 'before' });
    await first.flush();
    const store = await new ProjectStore(dir).init();
    const readA = store.get(p.id);
    const readB = store.get(p.id); // both miss the cache
    await readA;
    await store.applyOps(p.id, [{ type: 'project/update', patch: { name: 'after' } }], { userId: 'u1' });
    await readB;
    const now = await store.get(p.id);
    assert.equal(now.name, 'after');
    assert.equal(now.rev, 1);
    await store.flush();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('samples: a corrupt index stops the start instead of being overwritten with an empty list', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gtd-samples-'));
  try {
    const { SampleLibrary } = await import('../src/samples.js');
    await fs.mkdir(path.join(dir, 'samples'));
    const index = path.join(dir, 'samples', 'index.json');
    for (const bad of ['[{"id":"s1"', '{"id":"s1"}']) {
      await fs.writeFile(index, bad);
      await assert.rejects(new SampleLibrary(dir).init(), /Cannot read .*index\.json/);
      assert.equal(await fs.readFile(index, 'utf8'), bad);
    }
    await fs.rm(index);
    const lib = await new SampleLibrary(dir).init(); // a missing index is a new, empty library
    assert.deepEqual(lib.items, []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('websocket: an op re-sent while the first copy is still applying is applied once', async () => {
  const pid = (await user.get('/api/projects')).body[0].id;
  const revBefore = (await user.get(`/api/projects/${pid}`)).body.rev;
  const sock = openSocket(srv.base, user.cookie);
  assert.equal(await sock.opened, true);
  sock.ws.send(JSON.stringify({ type: 'hello', clientId: 'c-inflight' }));
  sock.ws.send(JSON.stringify({ type: 'subscribe', projectId: pid }));
  await waitFor(() => sock.messages.find((m) => m.type === 'project'));
  const op = JSON.stringify({ type: 'ops', projectId: pid, opId: 'op-inflight', ops: [{ type: 'project/update', patch: { bpm: 133 } }] });
  sock.ws.send(op);
  sock.ws.send(op); // no wait: arrives while the first is applying
  await waitFor(() => sock.messages.filter((m) => m.type === 'ack' && m.opId === 'op-inflight').length === 2);
  const acks = sock.messages.filter((m) => m.type === 'ack' && m.opId === 'op-inflight');
  assert.equal(acks[0].rev, acks[1].rev);
  assert.equal((await user.get(`/api/projects/${pid}`)).body.rev, revBefore + 1);
  sock.ws.close();
});

test('store: deleting two of a user\'s two projects at once keeps one', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gtd-del-'));
  try {
    const store = await new ProjectStore(dir).init();
    const a = await store.create({ ownerId: 'u1', name: 'a' });
    const b = await store.create({ ownerId: 'u1', name: 'b' });
    const results = await Promise.allSettled([store.removeOwned(a.id, 'u1'), store.removeOwned(b.id, 'u1')]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal((await store.list('u1')).length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('store: writes land in order and flush waits for writes already running', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gtd-write-'));
  try {
    const store = await new ProjectStore(dir, { saveDelay: 60_000 }).init();
    const p = await store.create({ ownerId: 'u1', name: 'v0' });
    const onDisk = async () => JSON.parse(await fs.readFile(store.file(p.id), 'utf8'));
    for (let i = 1; i <= 20; i++) {
      await store.applyOps(p.id, [{ type: 'project/update', patch: { name: `v${i}` } }], { userId: 'u1' });
      store.writeNow(p.id); // many overlapping writes: the last one to rename must carry the newest copy
    }
    await store.flush();
    assert.equal((await onDisk()).name, 'v20');
    assert.equal((await onDisk()).rev, 20);
    const running = store.writeNow(p.id);
    await store.applyOps(p.id, [{ type: 'project/update', patch: { name: 'last' } }], { userId: 'u1' });
    await store.flush(); // the pending timer write and the running write both finish before flush returns
    await running;
    assert.equal((await onDisk()).name, 'last');
    assert.deepEqual((await fs.readdir(path.join(dir, 'projects'))).filter((f) => f.endsWith('.tmp')), []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
