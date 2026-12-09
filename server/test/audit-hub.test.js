import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Hub } from '../src/hub.js';

function fixture() {
  const store = new EventEmitter();
  const project = { id: 'p1', ownerId: 'u1', rev: 3 };
  store.getOwned = async () => project;
  store.applyOps = async () => ({ rev: 4 });
  const users = new EventEmitter();
  let release;
  users.get = () => ({ id: 'u1' });
  users.update = () => new Promise((r) => { release = r; });
  const hub = new Hub({ store, samples: new EventEmitter(), users });
  const sent = [];
  const client = { userId: 'u1', projectId: null, clientId: 'c1', ws: { readyState: 1, send: (m) => sent.push(JSON.parse(m)), close() {} } };
  hub.clients.add(client);
  return { hub, store, client, sent, release: () => release() };
}

test('subscribe sends the project snapshot before awaiting the active-project save', async () => {
  const { hub, client, sent, release } = fixture();
  const done = hub.onMessage(client, { type: 'subscribe', projectId: 'p1' });
  await new Promise((r) => setImmediate(r));
  // an edit lands while users.update() is still pending: its ops must not precede the snapshot
  hub.store.emit('ops', { projectId: 'p1', ownerId: 'u1', ops: [], rev: 4, source: 'mcp', clientId: null, descriptions: ['x'] });
  release();
  await done;
  const types = sent.map((m) => m.type);
  assert.ok(types.indexOf('project') >= 0 && types.indexOf('project') < types.indexOf('ops'), types.join(','));
});

test('a re-sent opId is applied once, also while the first copy is in flight', async () => {
  const { hub, store, client, sent } = fixture();
  client.projectId = 'p1';
  let calls = 0;
  let finish;
  store.applyOps = () => { calls++; return new Promise((r) => { finish = () => r({ rev: 9 }); }); };
  const a = hub.onMessage(client, { type: 'ops', projectId: 'p1', opId: 'o1', ops: [{}] });
  const b = hub.onMessage(client, { type: 'ops', projectId: 'p1', opId: 'o1', ops: [{}] });
  await new Promise((r) => setImmediate(r));
  finish();
  await Promise.all([a, b]);
  assert.equal(calls, 1);
  assert.deepEqual(sent.map((m) => [m.type, m.rev, !!m.duplicate]), [['ack', 9, false], ['ack', 9, true]]);
});

test('seenOps is capped per user at 2000 entries', async () => {
  const { hub, client } = fixture();
  client.projectId = 'p1';
  for (let i = 0; i < 2100; i++) await hub.onMessage(client, { type: 'ops', projectId: 'p1', opId: `o${i}`, ops: [{}] });
  assert.equal(hub.seenOps.get('u1').size, 2000);
});
