import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SampleLibrary, readAudioMetadata } from '../src/samples.js';

/** A tiny mono 16-bit WAV with an INFO title of `title`. */
function wav(title = '') {
  const data = Buffer.alloc(1600);
  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0); fmt.writeUInt32LE(16, 4); fmt.writeUInt16LE(1, 8); fmt.writeUInt16LE(1, 10);
  fmt.writeUInt32LE(8000, 12); fmt.writeUInt32LE(16000, 16); fmt.writeUInt16LE(2, 20); fmt.writeUInt16LE(16, 22);
  const parts = [Buffer.from('WAVE'), fmt];
  if (title) {
    const t = Buffer.from(`${title}\0`);
    const inam = Buffer.alloc(8 + t.length + (t.length & 1));
    inam.write('INAM', 0); inam.writeUInt32LE(t.length, 4); t.copy(inam, 8);
    const list = Buffer.concat([Buffer.from('LIST'), Buffer.alloc(4), Buffer.from('INFO'), inam]);
    list.writeUInt32LE(list.length - 8, 4);
    parts.push(list);
  }
  const d = Buffer.concat([Buffer.from('data'), Buffer.alloc(4), data]);
  d.writeUInt32LE(data.length, 4);
  parts.push(d);
  const body = Buffer.concat(parts);
  const h = Buffer.alloc(8); h.write('RIFF', 0); h.writeUInt32LE(body.length, 4);
  return Buffer.concat([h, body]);
}

test('samples: a huge tag in an upload is cut before it reaches the shared index', async () => {
  const m = await readAudioMetadata(wav('A'.repeat(3_000_000)), 'audio/wav');
  assert.ok(m.tags.title.length > 0 && m.tags.title.length <= 500, `title is ${m.tags.title?.length} long`);
  const small = await readAudioMetadata(wav('Kick 01'), 'audio/wav');
  assert.equal(small.tags.title, 'Kick 01');
});

test('samples: an upload that finishes after its owner was deleted leaves nothing behind', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gtd-audit-samples-'));
  try {
    const lib = await new SampleLibrary(dir).init();
    const kept = await lib.add({ buffer: wav(), originalName: 'a.wav', mime: 'audio/wav', ownerId: 'u2' });
    const pending = lib.add({ buffer: wav(), originalName: 'b.wav', mime: 'audio/wav', ownerId: 'u1' });
    const removed = lib.removeOwner('u1'); // runs while the upload is still being analysed
    await assert.rejects(pending, (e) => e.status === 404);
    await removed;
    assert.equal(lib.list('u1').length, 0);
    assert.deepEqual(lib.list().map((s) => s.id), [kept.id]);
    const files = (await fs.readdir(path.join(dir, 'samples'))).filter((f) => f.startsWith('smp_'));
    assert.deepEqual(files, [kept.file]);
    // a user that still exists is unaffected
    assert.equal((await lib.add({ buffer: wav(), originalName: 'c.wav', mime: 'audio/wav', ownerId: 'u2' })).ownerId, 'u2');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
