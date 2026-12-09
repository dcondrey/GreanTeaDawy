// REST client contract: a 401 anywhere ends the session; the ADM import posts one multipart file to the project route.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { api, setUnauthorizedHandler, ApiError } = await import(process.env.API_UNDER_TEST || '../src/state/api.js');

function stubFetch(status, body = '') {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return { status, ok: status >= 200 && status < 300, text: async () => body };
  };
  return calls;
}

test('pluginCode: a 401 signs the user out like every other call', async () => {
  let hits = 0;
  setUnauthorizedHandler(() => { hits++; });
  stubFetch(401);
  await assert.rejects(api.pluginCode('p1'), (e) => e instanceof ApiError && e.status === 401);
  assert.equal(hits, 1);
});

test('importAdm posts the file as multipart to the encoded project route', async () => {
  setUnauthorizedHandler(() => {});
  const calls = stubFetch(201, JSON.stringify({ ok: true, objects: 2, beds: 1 }));
  const file = new File([new Uint8Array([1, 2, 3])], 'mix.wav');
  const r = await api.importAdm('a/b', file);
  assert.equal(r.objects, 2);
  assert.equal(calls[0].url, '/api/projects/a%2Fb/import-adm');
  assert.equal(calls[0].init.method, 'POST');
  assert.ok(calls[0].init.body instanceof FormData);
  assert.equal(calls[0].init.body.get('file').name, 'mix.wav');
  assert.deepEqual(calls[0].init.headers, {}); // the browser sets the multipart boundary
});

test('importAdm surfaces the server error message', async () => {
  setUnauthorizedHandler(() => {});
  stubFetch(400, JSON.stringify({ error: 'Not an ADM file' }));
  await assert.rejects(api.importAdm('p', new File([new Uint8Array(1)], 'x.wav')), /Not an ADM file/);
});
