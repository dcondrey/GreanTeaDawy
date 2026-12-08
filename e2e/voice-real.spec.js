// Passage replacement with REAL voice conversion (mandate E2): convert_voice replace:{clipId} against a worker container,
// then the song render is compared with the render before the edit. Skipped unless both are set:
//   E2E_GPU_WORKER_URL  the worker container's local server (docs/gpu-worker.md; e.g. an ssh tunnel to it)
//   E2E_VOICE_FIXTURES  VocalSet (CC BY 4.0) FULL folder, kept outside the repo
// The device the worker reports (cpu/cuda) is printed; this spec says nothing about quality (scripts/eval measures that).
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { ADMIN, connectMcp, uploadSample, storeState, RENDER_START } from './helpers.js';

const fixtures = process.env.E2E_VOICE_FIXTURES;
test.skip(!process.env.E2E_GPU_WORKER_URL || !fixtures, 'needs E2E_GPU_WORKER_URL and E2E_VOICE_FIXTURES');
test.describe.configure({ mode: 'serial' });

const RANGE = { start: 2.0, end: 3.0 }; // sample seconds; the clip starts at bar 1 with offset 0, so song seconds too
const GUARD = 0.02; // the crossfades reach 10 ms past each edge; outside ±20 ms nothing may change
// measurements go to the test report and, with E2E_RESULTS_FILE, to that JSON file (for the ledger)
const report = async (result) => {
  await test.info().attach('result', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
  if (process.env.E2E_RESULTS_FILE) fs.writeFileSync(process.env.E2E_RESULTS_FILE, JSON.stringify(result, null, 2));
};

test('convert_voice replace: one edit, and the render outside the passage ±20 ms is unchanged', async ({ page, baseURL }) => {
  test.setTimeout(30 * 60_000);
  await page.goto('/');
  const status = await (await page.request.get('/api/auth/status')).json();
  if (status.setupRequired) await page.request.post('/api/auth/setup', { data: ADMIN });
  else if (!status.user) await page.request.post('/api/auth/login', { data: { username: ADMIN.username, password: ADMIN.password } });
  await page.goto('/');
  await expect(page.locator('.toolbar')).toBeVisible();
  const claude = await connectMcp(baseURL);
  try {
    await claude.call('create_project', { name: 'E2E Real Voice', bpm: 120, template: 'empty', key: 'C', scale: 'major' });
    await expect(page).toHaveTitle(/E2E Real Voice/);
    const read = (p) => fs.readFileSync(path.join(fixtures, p));
    const lead = await uploadSample(page, 'Lead', read('female1/excerpts/straight/f1_row_straight.wav'));
    const voice = await uploadSample(page, 'Voice', read('male3/excerpts/straight/m3_row_straight.wav'));
    await claude.call('add_audio_clip', { sampleId: lead.id, startBar: 1, track: 1 });
    const clipId = (await storeState(page, (s) => s.project.playlist.clips.map((c) => c.id)))[0];

    const render = () => page.evaluate(async () => {
      const { buffer } = await window.greanteadawy.render(window.greanteadawy.store.getState().project, { mode: 'song', encode: false, tail: 0.5 });
      return { sr: buffer.sampleRate, ch: [0, 1].map((c) => Array.from(buffer.getChannelData(c))) };
    });
    const before = await render();

    const t0 = Date.now();
    const r = await claude.client.callTool(
      { name: 'convert_voice', arguments: { sampleId: lead.id, voiceSampleId: voice.id, ...RANGE, replace: { clipId } } },
      undefined, { timeout: 30 * 60_000, resetTimeoutOnProgress: true }
    );
    const text = r.content.map((c) => c.text).join('\n');
    expect(r.isError, text).toBeFalsy();
    const seconds = (Date.now() - t0) / 1000;
    expect(text).toMatch(/Replaced 1\.00 s of track 1/);
    await expect.poll(() => storeState(page, (s) => s.project.playlist.clips.length)).toBe(3);

    const after = await render();
    expect(after.sr).toBe(before.sr);
    const sr = before.sr;
    // where song time lands in the render: RENDER_START plus the master chain's delay, measured from the first sound of
    // the tail clip (it starts mid-phrase, so its first sample is not silent) played alone
    const tail = await storeState(page, (s) => { const c = s.project.playlist.clips.find((x) => x.start > 0 && x.refId === s.project.playlist.clips[0].refId); return c && c.start / ((s.project.bpm / 60) * 96); });
    const firstSound = await page.evaluate(async () => {
      const p = structuredClone(window.greanteadawy.store.getState().project);
      const head = p.playlist.clips[0].refId;
      p.playlist.clips.forEach((c) => { c.mute = !(c.start > 0 && c.refId === head); });
      const { buffer } = await window.greanteadawy.render(p, { mode: 'song', encode: false, tail: 0.5 });
      const d = buffer.getChannelData(0);
      return d.findIndex((x) => Math.abs(x) > 1e-9) / buffer.sampleRate;
    });
    const latency = firstSound - tail - RENDER_START;
    expect(latency).toBeGreaterThanOrEqual(0);
    expect(latency).toBeLessThan(0.05);
    const at = (sec) => Math.round((sec + RENDER_START + latency) * sr);
    const [a, b] = [at(RANGE.start - GUARD), at(RANGE.end + GUARD)];
    const n = Math.min(before.ch[0].length, after.ch[0].length);
    const stats = (from, to) => {
      let maxDiff = 0;
      let peak = 0;
      for (let c = 0; c < 2; c++) {
        for (let i = from; i < to; i++) {
          maxDiff = Math.max(maxDiff, Math.abs(after.ch[c][i] - before.ch[c][i]));
          peak = Math.max(peak, Math.abs(before.ch[c][i]));
        }
      }
      return { maxDiff, peak };
    };
    const outside = [stats(0, a), stats(b, n)];
    const inside = stats(at(RANGE.start + GUARD), at(RANGE.end - GUARD));
    await report({ latencyMs: Math.round(latency * 1e5) / 100, seconds, reply: text, sr, outsideBefore: outside[0], outsideAfter: outside[1], inside });
    for (const o of outside) {
      expect(o.peak).toBeGreaterThan(0.01); // the source is audible there, so "unchanged" means something
      expect(o.maxDiff).toBeLessThan(1e-6);
    }
    expect(inside.maxDiff).toBeGreaterThan(0.01); // the passage really changed
  } finally {
    await claude.close();
  }
});
