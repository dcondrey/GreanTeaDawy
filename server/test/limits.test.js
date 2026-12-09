import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, agent, makeWav } from './helpers.js';
import { createDefaultProject, MAX_CHANNELS } from '@greanteadawy/core';

test('exports: a user over MAX_EXPORTS_MB is refused (413) and keeps what was stored', async () => {
  const srv = await startServer({ MAX_EXPORTS_MB: '1' });
  try {
    const user = agent(srv.base);
    await user.post('/api/auth/setup', { username: 'tester', password: 'tester-pass' });
    const wav = makeWav(14, { sr: 22050 }); // about 0.6 MB
    const send = () => {
      const form = new FormData();
      form.append('file', new Blob([wav], { type: 'audio/wav' }), 'a.wav');
      form.append('name', 'take');
      return user.post('/api/exports', form);
    };
    assert.equal((await send()).status, 201);
    const second = await send();
    assert.equal(second.status, 413);
    assert.match(second.body.error, /MB/);
    const list = (await user.get('/api/exports')).body;
    assert.equal(list.length, 1);
  } finally {
    await srv.close();
  }
});

test('exports: two uploads at once cannot both fit into the quota', async () => {
  const srv = await startServer({ MAX_EXPORTS_MB: '1' });
  try {
    const user = agent(srv.base);
    await user.post('/api/auth/setup', { username: 'tester', password: 'tester-pass' });
    const wav = makeWav(14, { sr: 22050 }); // about 0.6 MB: one fits, two don't
    const send = (name) => {
      const form = new FormData();
      form.append('file', new Blob([wav], { type: 'audio/wav' }), 'a.wav');
      form.append('name', name);
      return user.post('/api/exports', form);
    };
    for (let round = 0; round < 5; round++) {
      const statuses = (await Promise.all([send('a'), send('b')])).map((r) => r.status).sort();
      assert.deepEqual(statuses, [201, 413]);
      const list = (await user.get('/api/exports')).body;
      assert.equal(list.length, 1);
      assert.equal((await user.del(`/api/exports/${encodeURIComponent(list[0].name)}`)).status < 300, true);
    }
  } finally {
    await srv.close();
  }
});

test('projects: importing a project over the size limits is refused, not truncated', async () => {
  const srv = await startServer();
  try {
    const user = agent(srv.base);
    await user.post('/api/auth/setup', { username: 'tester', password: 'tester-pass' });
    const big = createDefaultProject({});
    const ch = big.channels[0];
    big.channels = Array.from({ length: MAX_CHANNELS + 1 }, (_, i) => ({ ...ch, id: `c${i}` }));
    const res = await user.post('/api/projects', { project: big });
    assert.equal(res.status, 413);
    assert.match(res.body.error, /channels/);
  } finally {
    await srv.close();
  }
});

test('uploads: a third in-memory upload of one user at once gets 429; a finished or aborted one frees its slot', async () => {
  const srv = await startServer();
  const http = await import('node:http');
  const open = [];
  try {
    const setup = await fetch(`${srv.base}/api/auth/setup`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'tester', password: 'tester-pass' })
    });
    const cookie = setup.headers.get('set-cookie').split(';')[0];
    const port = new URL(srv.base).port;
    // a multipart upload whose body never finishes: the server holds its slot while it reads
    const startSlow = () => new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/samples',
        headers: { cookie, 'content-type': 'multipart/form-data; boundary=XX', 'content-length': 1e6 } });
      req.on('error', () => {});
      req.write('--XX\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\nContent-Type: audio/wav\r\n\r\n');
      req.flushHeaders();
      open.push(req);
      setTimeout(resolve, 100);
    });
    const send = () => {
      const form = new FormData();
      form.append('file', new Blob([makeWav(0.1)], { type: 'audio/wav' }), 'b.wav');
      return fetch(`${srv.base}/api/samples`, { method: 'POST', headers: { cookie }, body: form });
    };
    await startSlow();
    await startSlow();
    assert.equal((await send()).status, 429);
    open.pop().destroy(); // an aborted upload gives its slot back
    let status;
    for (let i = 0; i < 50 && status !== 201; i++) {
      status = (await send()).status;
      if (status !== 201) await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(status, 201);
    assert.equal((await send()).status, 201, 'a finished upload gives its slot back');
  } finally {
    for (const req of open) req.destroy();
    await srv.close();
  }
});
