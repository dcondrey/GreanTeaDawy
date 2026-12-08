import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickTrack } from '../src/mcp/util.js';

test('pickTrack never picks the master track, which holds only sections', () => {
  const p = { playlist: { tracks: [{}, { comp: true }, {}], clips: [{ track: 0, refId: 'x' }] } };
  assert.equal(pickTrack(p, 'new'), 2);
});
