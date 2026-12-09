import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProjectStore } from '../src/store.js';

async function mkStore(opts) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gtd-audit-store-'));
  return { dir, store: await new ProjectStore(dir, opts).init() };
}
const onDisk = async (store, id) => JSON.parse(await fs.readFile(store.file(id), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('a failed debounced save is written by flush() once the disk works again', { skip: process.getuid?.() === 0 }, async () => {
  const { store } = await mkStore({ saveDelay: 10 });
  const p = await store.create({ ownerId: 'u1', name: 'A' });
  await fs.chmod(store.dir, 0o500); // tmp file can't be created: the timer's save fails
  const origError = console.error;
  console.error = () => {};
  try {
    await store.applyOps(p.id, [{ type: 'project/update', patch: { bpm: 77 } }], { userId: 'u1' });
    await sleep(120);
  } finally {
    console.error = origError;
    await fs.chmod(store.dir, 0o700);
  }
  assert.notEqual((await onDisk(store, p.id)).bpm, 77);
  await store.flush();
  assert.equal((await onDisk(store, p.id)).bpm, 77);
});

test('removeOwned: two concurrent deletes of a user with two projects leave one', async () => {
  const { store } = await mkStore({ saveDelay: 0 });
  const a = await store.create({ ownerId: 'u1', name: 'A' });
  const b = await store.create({ ownerId: 'u1', name: 'B' });
  const results = await Promise.allSettled([store.removeOwned(a.id, 'u1'), store.removeOwned(b.id, 'u1')]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal((await store.list('u1')).length, 1);
});

test('remove during queued writes never resurrects the file', async () => {
  const { store } = await mkStore({ saveDelay: 5 });
  const p = await store.create({ ownerId: 'u1', name: 'A' });
  await store.applyOps(p.id, [{ type: 'project/update', patch: { bpm: 91 } }], { userId: 'u1' });
  const writes = [store.writeNow(p.id), store.writeNow(p.id), store.writeNow(p.id)];
  await store.remove(p.id);
  await Promise.allSettled(writes);
  await sleep(40);
  await assert.rejects(fs.access(store.file(p.id)));
  assert.equal((await fs.readdir(store.dir)).length, 0);
});

test('writes of one project land in order: the file ends as the newest edit', async () => {
  const { store } = await mkStore({ saveDelay: 0 });
  const p = await store.create({ ownerId: 'u1', name: 'A' });
  await Promise.all([80, 90, 100, 110].map((bpm) => store.applyOps(p.id, [{ type: 'project/update', patch: { bpm } }], { userId: 'u1' })));
  const disk = await onDisk(store, p.id);
  assert.equal(disk.bpm, 110);
  assert.equal(disk.rev, 4);
});

test('saveVersion racing remove leaves no orphaned versions directory', async () => {
  const { dir, store } = await mkStore({ saveDelay: 0 });
  const p = await store.create({ ownerId: 'u1', name: 'A' });
  await Promise.allSettled([store.saveVersion(p.id, 'u1', 'v'), store.remove(p.id)]);
  await sleep(20);
  assert.deepEqual(await fs.readdir(path.join(dir, 'versions')), []);
});
