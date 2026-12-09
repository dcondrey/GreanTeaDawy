import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireMcpLock, clearDeadHolders, serverClaim, waitForMcpWriters } from '../src/lockfile.js';
import { createAutoBackend } from '../src/mcp/stdio.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-mcplock-'));

test('a starting web server waits for a stdio call that holds the mcp lock', async () => {
  const dir = tmp();
  const release = await acquireMcpLock(dir);
  let waited = false;
  const wait = waitForMcpWriters(dir, { timeoutMs: 5000 }).then((ok) => { waited = ok; });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(waited, false);
  release();
  await wait;
  assert.equal(waited, true);
  assert.equal(await waitForMcpWriters(dir, { timeoutMs: 0 }), true);
});

// above any pid macOS (99998) or Linux (2^22) hands out
const DEAD_PID = 2 ** 22 + 12345;

function staleLock(dir) {
  const lock = path.join(dir, 'mcp-lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, `${DEAD_PID}.0123456789ab`), '');
  return lock;
}

test('a lock left by a dead process is taken over', async () => {
  const dir = tmp();
  const lock = staleLock(dir);
  const release = await acquireMcpLock(dir, { timeoutMs: 1000 });
  assert.deepEqual(fs.readdirSync(lock).map((e) => e.split('.')[0]), [String(process.pid)]);
  release();
  assert.equal(fs.existsSync(lock), false);
  fs.mkdirSync(lock); // an empty one: its holder stopped between the two steps of releasing it
  (await acquireMcpLock(dir, { timeoutMs: 1000 }))();
  assert.equal(fs.existsSync(lock), false);
});

test('cleaning up after a dead holder never removes the lock another process has just taken', async () => {
  const dir = tmp();
  const lock = staleLock(dir);
  const seen = fs.readdirSync(lock); // a second process finds the dead holder's lock,
  const release = await acquireMcpLock(dir, { timeoutMs: 1000 }); // this one takes it over first,
  clearDeadHolders(lock, seen); // then the second one cleans up what it found
  assert.equal(await waitForMcpWriters(dir, { timeoutMs: 100 }), false, 'still held');
  await assert.rejects(acquireMcpLock(dir, { timeoutMs: 100 }), /held by another process/);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('.mcp-lock-')), [], 'no staging directory left behind');
  release();
  assert.equal(fs.existsSync(lock), false);
});

test('a stdio call does not touch the files once a web server claims them, even before it listens', async () => {
  const dir = tmp();
  // a "starting" server: live pid, port not answering yet
  fs.writeFileSync(path.join(dir, 'server.lock'), JSON.stringify({ pid: process.ppid, port: 1, host: '127.0.0.1', startedAt: new Date().toISOString() }));
  assert.ok(await serverClaim(dir));
  let loaded = 0;
  const up = false;
  const backend = createAutoBackend('http://127.0.0.1:1', '', async () => { loaded++; return {}; },
    { dataDir: dir, reachable: async () => up, waitMs: 50 });
  await assert.rejects(backend.listProjects(), /starting/);
  assert.equal(loaded, 0, 'the local files were not loaded');
  assert.equal(fs.existsSync(path.join(dir, 'mcp-lock')), false, 'lock released');
});

test('without a server claim the call runs locally under the lock', async () => {
  const dir = tmp();
  let held = null;
  const backend = createAutoBackend('http://127.0.0.1:1', '', async () => ({
    listProjects: async () => { held = fs.existsSync(path.join(dir, 'mcp-lock')); return ['p']; },
  }), { dataDir: dir, reachable: async () => false });
  assert.deepEqual(await backend.listProjects(), ['p']);
  assert.equal(held, true);
  assert.equal(fs.existsSync(path.join(dir, 'mcp-lock')), false);
});

test('a connection reset mid-request is not retried (the server may have applied it); a refused one falls back', async (t) => {
  const dir = tmp();
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  let localCalls = 0;
  let loads = 0;
  const backend = createAutoBackend('http://127.0.0.1:1', '', async () => {
    loads++;
    return { applyOps: async () => { localCalls++; return 'local'; } };
  }, { dataDir: dir, reachable: async () => true });
  let sent = 0;
  globalThis.fetch = async () => { sent++; throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) }); };
  await assert.rejects(backend.applyOps('p', []), /fetch failed/);
  assert.equal(sent, 1, 'a reset request is not sent again');
  assert.equal(localCalls, 0, 'nor run locally');

  let serverDown;
  const refusing = createAutoBackend('http://127.0.0.1:1', '', async () => {
    loads++;
    return { applyOps: async () => { localCalls++; return 'local'; } };
  }, { dataDir: dir, reachable: async () => !serverDown });
  serverDown = false; // the server stops between the health check and the request
  globalThis.fetch = async () => { serverDown = true; throw new TypeError('fetch failed', { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) }); };
  assert.equal(await refusing.applyOps('p', []), 'local');
  assert.equal(await refusing.applyOps('p', []), 'local');
  assert.equal(loads, 2, 'every local call loads the files afresh');
});

test('a local call sees sample changes made by another process since the last call, and keeps them', async () => {
  const { UserStore } = await import('../src/auth/users.js');
  const { SampleLibrary } = await import('../src/samples.js');
  const { localFactory } = await import('../src/mcp/stdio.js');
  const { makeWav } = await import('./helpers.js');
  const dir = tmp();
  const users = await new UserStore(dir).init();
  const owner = await users.create({ username: 'tester', password: 'tester-pass', role: 'admin' });
  const backend = createAutoBackend('http://127.0.0.1:1', '', localFactory(dir, ''), { dataDir: dir, reachable: async () => false });
  assert.deepEqual(await backend.listSamples(), []);
  // the web server (or another stdio process) adds a sample between two calls
  const other = await new SampleLibrary(dir).init();
  const added = await other.add({ buffer: makeWav(0.1), originalName: 'a.wav', mime: 'audio/wav', ownerId: owner.id });
  assert.deepEqual((await backend.listSamples()).map((s) => s.id), [added.id]);
  // a local write after that keeps it
  await backend.createSampleFolder('Drums');
  const fresh = await new SampleLibrary(dir).init();
  assert.ok(fresh.get(added.id, owner.id), 'the other process\'s sample survived');
  assert.deepEqual(fresh.listFolders(owner.id).map((f) => f.name), ['Drums']);
});

test('two processes hand the mcp lock over without ever holding it together', async () => {
  const { spawn } = await import('node:child_process');
  const dir = tmp();
  const logFile = path.join(dir, 'holds.log');
  const lockUrl = new URL('../src/lockfile.js', import.meta.url).href;
  const child = `
    import fs from 'node:fs';
    import { acquireMcpLock } from ${JSON.stringify(lockUrl)};
    const [dir, logFile] = process.argv.slice(1);
    for (let i = 0; i < 8; i++) {
      const release = await acquireMcpLock(dir, { timeoutMs: 20000 });
      fs.appendFileSync(logFile, 'S ' + process.pid + '\\n');
      await new Promise((r) => setTimeout(r, 15));
      fs.appendFileSync(logFile, 'E ' + process.pid + '\\n');
      release();
    }`;
  const run = () => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', child, dir, logFile], { stdio: ['ignore', 'ignore', 'inherit'] });
    p.on('error', reject);
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`child exited ${code}`))));
  });
  await Promise.all([run(), run()]);
  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
  assert.equal(lines.length, 32);
  for (let i = 0; i < lines.length; i += 2) {
    const [s, sp] = lines[i].split(' ');
    const [e, ep] = lines[i + 1].split(' ');
    assert.equal(s, 'S');
    assert.equal(e, 'E');
    assert.equal(sp, ep, `held by two processes at once near line ${i + 1}`);
  }
  assert.equal(new Set(lines.map((l) => l.split(' ')[1])).size, 2, 'both processes got the lock');
  assert.equal(fs.existsSync(path.join(dir, 'mcp-lock')), false);
});
