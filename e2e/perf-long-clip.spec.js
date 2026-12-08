// Performance with a 10-minute recording (mandate H3): how long the waveforms take to draw, how fast a seek lands
// mid-clip while playing, and whether the JS heap comes back after the wave editor closes. Timing depends on the
// machine, so this is a measurement, not part of the normal gate: run it with
//   E2E_PERF=1 MAX_UPLOAD_MB=128 npx playwright test e2e/perf-long-clip.spec.js
// (a 10-minute mono 16-bit 44.1 kHz WAV is 53 MB, over the default 50 MB upload limit). E2E_RESULTS_FILE saves the
// numbers as JSON. The bounds below only catch gross regressions (an order of magnitude past what was measured).
import fs from 'node:fs';
import { test, expect } from '@playwright/test';
import { ADMIN, connectMcp, uploadSample, storeState, voiceWav, menuItem } from './helpers.js';

test.skip(!process.env.E2E_PERF, 'measurement run: set E2E_PERF=1 (and MAX_UPLOAD_MB=128)');
test.use({ actionTimeout: 60_000, launchOptions: { args: ['--autoplay-policy=no-user-gesture-required', '--js-flags=--expose-gc', '--enable-precise-memory-info'] } });

const MINUTES = 10;
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const ms = (x) => Math.round(x * 10) / 10;

test('10-minute clip: waveform draw, zoom/scroll redraw, seek latency, heap after the editor closes', async ({ page, baseURL }) => {
  test.setTimeout(10 * 60_000);
  await page.goto('/');
  const status = await (await page.request.get('/api/auth/status')).json();
  if (status.setupRequired) await page.request.post('/api/auth/setup', { data: ADMIN });
  else if (!status.user) await page.request.post('/api/auth/login', { data: { username: ADMIN.username, password: ADMIN.password } });
  await page.goto('/');
  await expect(page.locator('.toolbar')).toBeVisible();
  const claude = await connectMcp(baseURL);
  const heap = () => page.evaluate(async () => {
    for (let i = 0; i < 3; i++) { window.gc(); await new Promise((r) => setTimeout(r, 50)); }
    return Math.round(performance.memory.usedJSHeapSize / 1048576);
  });
  // wall time until fn(page state) is true, checked every animation frame in the page (no Playwright polling delay)
  const timeUntil = (start, check) => page.evaluate(([c, t0]) => new Promise((resolve, reject) => {
    const f = new Function(`return (${c})()`);
    const stop = Date.now() + 120_000;
    const tick = () => { if (f()) resolve(Date.now() - t0); else if (Date.now() > stop) reject(new Error('timed out')); else requestAnimationFrame(tick); };
    tick();
  }), [check.toString(), start]);
  const frames = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const result = { minutes: MINUTES };
  try {
    await claude.call('create_project', { name: 'E2E Long Clip', bpm: 120, template: 'empty', key: 'C', scale: 'major' });
    await expect(page).toHaveTitle(/E2E Long Clip/);
    // the engine (and its decoded samples) starts on a gesture; this browser allows audio without one
    await page.evaluate(() => window.greanteadawy.store.getState().unlockAudio());
    result.heapStartMb = await heap();
    const sample = await uploadSample(page, 'Long Take', voiceWav([{ hz: 220, dur: MINUTES * 60, vib: 0.3 }]));

    // the playlist clip: add it, then wait for its waveform polygon (fetch + decode + peaks + paint)
    const t0 = Date.now();
    await claude.call('add_audio_clip', { sampleId: sample.id, startBar: 1, track: 1 });
    result.playlistWaveformMs = await timeUntil(t0, () => !!document.querySelector('.clip-wave polygon'));
    result.heapWithClipMb = await heap();
    await page.getByRole('tab', { name: 'Samples' }).click();

    // the wave editor, whole 10 minutes on screen: open until the canvas has drawn the waveform
    const open = async () => {
      await page.locator('.br-item.sample', { has: page.locator('.br-name', { hasText: /^Long Take$/ }) }).getByRole('button', { name: 'More actions for Long Take' }).click();
      const start = Date.now();
      await menuItem(page, 'Edit in wave editor');
      return timeUntil(start, () => {
        const info = document.querySelector('[data-testid="wave-info"]');
        const cv = document.querySelector('[data-testid="wave-canvas"]');
        if (!info || !/kHz/.test(info.textContent) || !cv || !cv.width) return false;
        const g = cv.getContext('2d');
        const y = Math.round(cv.height / 2);
        const row = g.getImageData(0, y - 2, cv.width, 5).data;
        let lit = 0;
        for (let i = 0; i < row.length; i += 4) if (row[i] + row[i + 1] + row[i + 2] > 300) lit++;
        return lit > cv.width; // waveform pixels across the middle rows
      });
    };
    result.editorOpenMs = await open();
    result.heapEditorOpenMb = await heap();

    // zoom in and out (Ctrl+wheel) and scroll at a zoomed view: each redraw measured to the second frame after the event
    const cv = page.getByTestId('wave-canvas');
    const box = await cv.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const redraw = async (fn) => { const s = Date.now(); await fn(); await frames(); return Date.now() - s; };
    const zoomIn = [];
    const zoomOut = [];
    const scroll = [];
    await page.keyboard.down('Control');
    for (let i = 0; i < 5; i++) zoomIn.push(await redraw(() => page.mouse.wheel(0, -400)));
    await page.keyboard.up('Control');
    for (let i = 0; i < 5; i++) scroll.push(await redraw(() => page.mouse.wheel(0, 300)));
    await page.keyboard.down('Control');
    for (let i = 0; i < 5; i++) zoomOut.push(await redraw(() => page.mouse.wheel(0, 400)));
    await page.keyboard.up('Control');
    Object.assign(result, { zoomInMs: { median: median(zoomIn), max: Math.max(...zoomIn) }, scrollMs: { median: median(scroll), max: Math.max(...scroll) }, zoomOutMs: { median: median(zoomOut), max: Math.max(...zoomOut) } });

    // close and reopen: the heap must come back (listeners, decoded buffers, canvases released)
    const close = async () => {
      await page.locator('[data-window="waveEditor"] .wbtn.close').click();
      await expect(page.getByTestId('wave-editor')).toHaveCount(0);
    };
    await close();
    result.heapEditorClosedMb = await heap();
    const reopen = [];
    for (let i = 0; i < 4; i++) { reopen.push(await open()); await close(); }
    result.editorReopenMs = { median: median(reopen), max: Math.max(...reopen) };
    result.heapAfter5CyclesMb = await heap();

    // seek while playing: from the click to the transport playing from the new place (mid-clip, scheduled from the
    // middle of the 10-minute buffer), and how long the main thread was busy doing it
    await storeState(page, (s) => { s.setMode('song'); s.play({ mode: 'song' }); });
    await expect.poll(() => storeState(page, (s) => s.playing)).toBe(true);
    const seeks = [];
    for (const sec of [60, 300, 540, 30, 420]) {
      seeks.push(await page.evaluate((secs) => new Promise((resolve) => {
        const { store, engine } = window.greanteadawy;
        const tick = Math.round(secs * (store.getState().project.bpm / 60) * 96);
        const t = performance.now();
        store.getState().setSongStart(tick);
        const busy = performance.now() - t;
        const done = () => {
          const pos = engine().transport.positionAt();
          if (pos != null && pos >= tick && pos < tick + 96 * 4) resolve({ secs, busyMs: busy, landedMs: performance.now() - t });
          else requestAnimationFrame(done);
        };
        done();
      }), sec));
    }
    await storeState(page, (s) => s.stop());
    result.seek = { busyMs: { median: ms(median(seeks.map((s) => s.busyMs))), max: ms(Math.max(...seeks.map((s) => s.busyMs))) }, landedMs: { median: ms(median(seeks.map((s) => s.landedMs))), max: ms(Math.max(...seeks.map((s) => s.landedMs))) } };
    result.heapEndMb = await heap();

    await test.info().attach('result', { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
    if (process.env.E2E_RESULTS_FILE) fs.writeFileSync(process.env.E2E_RESULTS_FILE, JSON.stringify(result, null, 2));

    expect(result.playlistWaveformMs).toBeLessThan(30_000);
    expect(result.editorOpenMs).toBeLessThan(30_000);
    expect(result.zoomInMs.max).toBeLessThan(2000);
    expect(result.scrollMs.max).toBeLessThan(2000);
    expect(result.seek.landedMs.max).toBeLessThan(1000);
    // the editor's memory is released: five open/close cycles end near where one closed editor did
    expect(result.heapAfter5CyclesMb - result.heapEditorClosedMb).toBeLessThan(50);
  } finally {
    await claude.close();
  }
});
