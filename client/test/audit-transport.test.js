import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Transport } from '../src/audio/transport.js';
import { createDefaultProject } from '@greanteadawy/core';

function setup() {
  const project = createDefaultProject();
  const ctx = { currentTime: 0 };
  const engine = { ctx, project, bpm: 120, realtime: false, voices: [], forEachPump() {}, killAll() {}, endAutomation() {},
    triggerNote() {}, applyAutomation() {}, playWindow() {} };
  return { t: new Transport(engine), ctx, engine };
}

test('tempo change re-anchors at the cursor so queued positions stay continuous', () => {
  const { t, ctx, engine } = setup();
  t.play({ mode: 'pattern', position: 0 });
  ctx.currentTime = 0.5;
  t.schedule(1);
  const before = t.positionAt(1);
  engine.bpm = 60;
  t.onTempoChange();
  assert.ok(Math.abs(t.positionAt(1) - before) < 1e-9);
  assert.ok(t.positionAt(2) - t.positionAt(1) < 96 * 1.01); // 60 bpm: one beat per second
});

test('pattern loop wraps once its end is scheduled', () => {
  const { t, ctx } = setup();
  const loops = [];
  t.onLoop = (time) => loops.push(time);
  t.play({ mode: 'pattern' });
  const end = t.loopRange().end;
  ctx.currentTime = 100;
  t.schedule(t.timeAt(end) + 0.01);
  assert.equal(loops.length, 1);
  assert.equal(t.cursorTick < end, true);
});
