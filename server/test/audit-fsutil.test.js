import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic, writeFileDurable, safeEqual } from '../src/fsutil.js';

const tmpDir = () => fs.mkdtemp(path.join(os.tmpdir(), 'gtd-fsutil-'));

test('writeFileDurable replaces the file, leaves no tmp files and honours mode', async () => {
  const dir = await tmpDir();
  const f = path.join(dir, 'a.json');
  assert.equal(await writeFileDurable(f, 'one', { mode: 0o600 }), true);
  assert.equal(await writeFileAtomic(f, 'two', { mode: 0o600 }), undefined);
  assert.equal(await fs.readFile(f, 'utf8'), 'two');
  assert.equal((await fs.stat(f)).mode & 0o777, 0o600);
  assert.deepEqual(await fs.readdir(dir), ['a.json']);
});

test('writeFileDurable abort() keeps the old file and removes the tmp file', async () => {
  const dir = await tmpDir();
  const f = path.join(dir, 'a.json');
  await writeFileDurable(f, 'old');
  assert.equal(await writeFileDurable(f, 'new', { abort: () => true }), false);
  assert.equal(await fs.readFile(f, 'utf8'), 'old');
  assert.deepEqual(await fs.readdir(dir), ['a.json']);
});

test('writeFileDurable failure rejects, keeps the old file and leaves no tmp file', async () => {
  const dir = await tmpDir();
  const f = path.join(dir, 'a.json');
  await writeFileDurable(f, 'old');
  await fs.mkdir(path.join(dir, 'target-dir'));
  // renaming a file over a directory fails after the tmp file was fully written
  await assert.rejects(writeFileDurable(path.join(dir, 'target-dir'), 'x'));
  assert.deepEqual((await fs.readdir(dir)).sort(), ['a.json', 'target-dir']);
  // missing parent directory fails at open
  await assert.rejects(writeFileDurable(path.join(dir, 'nope', 'x.json'), 'x'));
});

test('safeEqual', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
  assert.equal(safeEqual(undefined, ''), true);
});
