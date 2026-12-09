import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, agent, makeWav } from './helpers.js';
import { safeFileName, EXPORT_NAME } from '../src/backend.js';

let srv;
let user;
before(async () => {
  srv = await startServer();
  user = agent(srv.base);
  await user.post('/api/auth/setup', { username: 'tester', password: 'tester-pass' });
});
after(async () => srv.close());

test('safeFileName never yields a name the exports folder would refuse to list', () => {
  for (const s of ['.x', '..', '...hidden', '._x', '. .', 'a/../b', '.env']) {
    const n = safeFileName(s);
    assert.ok(!n.startsWith('.'), `${JSON.stringify(s)} -> ${n}`);
    assert.ok(EXPORT_NAME.test(`${n}.mid`), `${n}.mid must be a valid export name`);
  }
  assert.equal(safeFileName('My Song.v2'), 'My_Song.v2');
  assert.equal(safeFileName('...'), 'project');
});

test('MIDI export of a dot-named project stays listable and downloadable', async () => {
  const p = await user.post('/api/projects', { name: '.hidden', template: 'house' });
  const out = await user.post(`/api/projects/${p.body.id}/export-midi`, {});
  assert.equal(out.status, 200);
  assert.ok((await user.get('/api/exports')).body.some((e) => e.name === out.body.name), 'listed');
  assert.equal((await user.get(`/api/exports/${encodeURIComponent(out.body.name)}`)).status, 200);
});

test('a render uploaded under a dot-leading name is listed', async () => {
  const fd = new FormData();
  fd.append('name', '.stem');
  fd.append('file', new Blob([makeWav(0.1)], { type: 'audio/wav' }), 'x.wav');
  const up = await user.post('/api/exports', fd);
  assert.equal(up.status, 201);
  assert.ok((await user.get('/api/exports')).body.some((e) => e.name === up.body.export.name));
});
