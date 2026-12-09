import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createDefaultProject, normalizeProject, applyOps, prepareOps, projectLimitError, MAX_CHANNELS, MAX_NOTES_PER_CHANNEL
} from '../src/index.js';

test('limits: an edit can grow a project to the limit but not past it', () => {
  let p = createDefaultProject({});
  const add = (n) => prepareOps(Array.from({ length: n }, () => ({ type: 'channel/add', channel: { kind: 'synth' } })));
  p = applyOps(p, add(MAX_CHANNELS - p.channels.length - 1));
  p = applyOps(p, add(1)); // limit - 1 -> limit
  assert.equal(p.channels.length, MAX_CHANNELS);
  assert.throws(() => applyOps(p, add(1)), /Max 500 channels/);
});

test('limits: projectLimitError checks the raw input; replace refuses an oversized project', () => {
  const p = createDefaultProject({});
  assert.equal(projectLimitError(p), null);
  const ch = p.channels[0].id;
  const notes = (n) => Array.from({ length: n }, (_, i) => ({ key: 60, start: i, length: 1 }));
  const at = { ...p, patterns: [{ ...p.patterns[0], notes: { [ch]: notes(MAX_NOTES_PER_CHANNEL) } }] };
  assert.equal(projectLimitError(at), null);
  const over = { ...p, patterns: [{ ...p.patterns[0], notes: { [ch]: notes(MAX_NOTES_PER_CHANNEL + 1) } }] };
  assert.match(projectLimitError(over), /notes on one channel/);
  assert.throws(() => prepareOps([{ type: 'project/replace', project: over }]), /notes on one channel/);
});

test('normalizeProject keeps only the project fields', () => {
  const p = normalizeProject({ ...createDefaultProject({}), evil: { x: 1 }, __proto__junk: 1, ownerId: 'u1' });
  assert.equal(p.evil, undefined);
  assert.equal(p.ownerId, 'u1');
  assert.equal(normalizeProject(p).name, p.name); // idempotent on its own output
});
