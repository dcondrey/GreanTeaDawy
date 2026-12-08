// Clip fades and crossfades in a real browser: each of the four fade shapes (Soundtrack Pro's Linear, Logarithmic,
// Exponential and S-curve) shapes the render, a fade-out mirroring its fade-in; the Playlist's fade handles, Fade
// Selector and fade-to-playhead keys edit them by hand; and the overlap modes crossfade, truncate or split audio clips
// dragged (or dropped from the browser) onto each other, with crossfades reshaped and moved by their edges.
import { test, expect } from '@playwright/test';
import { ADMIN, connectMcp, makeWav, storeState, uploadSample, renderLevels } from './helpers.js';

test.describe.configure({ mode: 'serial' });

/** @type {import('@playwright/test').Page} */
let page;
let claude;
let tone;
const errors = [];
const SR = 44100; // the offline render's rate: a 441 Hz tone repeats every 100 samples
const state = (fn, arg) => storeState(page, fn, arg);
const dB = (a, b) => 20 * Math.log10(a / b);
/** A clip's [start, length, offset, fadeIn, fadeInShape, fadeOut, fadeOutShape], or undefined once it is gone. */
const fields = (id) => state((st, i) => { const c = st.project.playlist.clips.find((k) => k.id === i); return c && [c.start, c.length, c.offset, c.fadeIn, c.fadeInShape, c.fadeOut, c.fadeOutShape]; }, id);
/** Four whole cycles of the tone centred on `t` (s), on whole samples: its rms is exactly amplitude/√2. */
const around = (t) => { const a = Math.round(t * SR - 200) / SR; return [a, a + 400 / SR]; };

test.beforeAll(async ({ browser, baseURL }) => {
  page = await browser.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  await page.goto('/');
  const status = await (await page.request.get('/api/auth/status')).json();
  if (status.setupRequired) await page.request.post('/api/auth/setup', { data: ADMIN });
  else if (!status.user) await page.request.post('/api/auth/login', { data: { username: ADMIN.username, password: ADMIN.password } });
  await page.goto('/');
  await expect(page.locator('.toolbar')).toBeVisible();
  claude = await connectMcp(baseURL);
  await claude.call('create_project', { name: 'E2E Fades', bpm: 120, template: 'empty', key: 'C', scale: 'major' });
  await expect(page).toHaveTitle(/E2E Fades/);
  tone = await uploadSample(page, 'Fade Tone', makeWav({ seconds: 2, freq: 441, amp: 0.5, decay: 0 }));
});
test.afterAll(async () => {
  await claude?.close();
  await page?.close();
});

test("each fade shape shapes the render: Claude's clips fade in and out with all four", async () => {
  // 120 BPM: a bar is 2 s, 4 steps half a second. One 2 s clip per bar, each fading in with one shape and out with
  // the next one (a swapped in/out would show)
  const shapes = ['linear', 'log', 'exp', 'scurve'];
  for (let k = 0; k < 4; k++) {
    await claude.call('add_audio_clip', {
      sampleId: tone.id, startBar: k + 1, track: 1, fadeInSteps: 4, fadeOutSteps: 4, fadeInShape: shapes[k], fadeOutShape: shapes[(k + 1) % 4]
    });
  }
  await expect.poll(() => state((s) => s.project.playlist.clips.filter((c) => c.kind === 'audio').length)).toBe(4);
  // a fade-in's gain a quarter and half of the way through it; a fade-out is the same curve backwards
  const gain = { linear: [0.25, 0.5], log: [0.5, Math.SQRT1_2], exp: [0.0625, 0.25], scurve: [0.5 - 0.5 * Math.SQRT1_2, 0.5] };
  const windows = [];
  for (let k = 0; k < 4; k++) windows.push([2 * k + 0.6, 2 * k + 1.4], around(2 * k + 0.125), around(2 * k + 0.25), around(2 * k + 1.75), around(2 * k + 1.875));
  const levels = await renderLevels(page, (p) => { p.mixer[0].effects = []; p.mixer[0].volume = 1; p.mixer[0].pan = 0; }, windows);
  for (let k = 0; k < 4; k++) {
    const [full, in25, in50, out50, out75] = levels.slice(5 * k, 5 * k + 5);
    const fin = gain[shapes[k]];
    const fout = gain[shapes[(k + 1) % 4]];
    for (const c of [0, 1]) {
      expect(full[c].rms * Math.SQRT2).toBeCloseTo(0.5, 2);
      expect(dB(in25[c].rms, full[c].rms), `${shapes[k]} fade-in, a quarter in`).toBeCloseTo(20 * Math.log10(fin[0]), 1);
      expect(dB(in50[c].rms, full[c].rms), `${shapes[k]} fade-in, halfway`).toBeCloseTo(20 * Math.log10(fin[1]), 1);
      expect(dB(out50[c].rms, full[c].rms), `${shapes[(k + 1) % 4]} fade-out, halfway`).toBeCloseTo(20 * Math.log10(fout[1]), 1);
      expect(dB(out75[c].rms, full[c].rms), `${shapes[(k + 1) % 4]} fade-out, three quarters in`).toBeCloseTo(20 * Math.log10(fout[0]), 1);
    }
  }
});

test('fade handles: drag a top corner, pick the shape in the Fade Selector, fade to the playhead, undo', async () => {
  const added = await claude.call('add_audio_clip', { sampleId: tone.id, startBar: 1, track: 2 });
  const id = added.match(/\[(clip_[\w-]+)\]/)[1];
  await page.evaluate(() => window.greanteadawy.store.getState().openWindow('playlist'));
  const grid = page.locator('.playlist-grid');
  const el = page.locator(`.playlist-grid .clip[data-clip="${id}"]`);
  await expect(el).toBeVisible();
  const clip = () => state((s, i) => { const c = s.project.playlist.clips.find((x) => x.id === i); return [c.fadeIn, c.fadeInShape, c.fadeOut, c.fadeOutShape]; }, id);
  expect(await clip()).toEqual([0, 'linear', 0, 'linear']);
  const g = await grid.boundingBox();
  const b = await el.boundingBox();
  const length = await state((s, i) => s.project.playlist.clips.find((x) => x.id === i).length, id); // one bar: 384 ticks
  const ppt = (b.width + 1) / length;
  const x = (tick) => g.x + tick * ppt;
  const top = b.y + 6; // the title row, where the fade handles are

  // the top-left corner: the fade pointer, then a drag to beat 2 makes a 0.5 s fade-in, with Soundtrack Pro's
  // default "+3 dB" (log) shape and its length shown while dragging
  await page.mouse.move(b.x + 3, top);
  await expect(el.locator('.fade-handle.hot')).toHaveCount(1);
  await expect(grid).toHaveClass(/fade-pointer/);
  await page.mouse.down();
  await page.mouse.move(x(96), top, { steps: 5 });
  await expect(page.locator('.pl-fade-readout')).toHaveText('Fade in 0.50 s');
  await page.mouse.up();
  await expect.poll(clip).toEqual([96, 'log', 0, 'linear']);
  await expect(el.locator('.clip-fades polyline')).toHaveCount(1);
  // the top-right corner: a 0.25 s fade-out
  await page.mouse.move(b.x + b.width - 3, top);
  await page.mouse.down();
  await page.mouse.move(x(length - 48), top, { steps: 5 });
  await page.mouse.up();
  await expect.poll(clip).toEqual([96, 'log', 48, 'log']);

  // double-click the fade-in: the Fade Selector shows its shape, and S-curve replaces it
  await page.mouse.dblclick(x(40), b.y + b.height - 6);
  const menu = page.locator('.context-menu');
  await expect(menu.locator('.cm-header')).toHaveText(/^Fade in/);
  await expect(menu.locator('[aria-checked="true"]')).toHaveText(/Logarithmic/);
  await menu.locator('.cm-item', { hasText: 'S-curve' }).click();
  await expect.poll(clip).toEqual([96, 'scurve', 48, 'log']);
  // right-click → Fade out → Linear
  await page.mouse.click(x(length / 2), b.y + b.height - 6, { button: 'right' });
  await menu.locator('.cm-item', { hasText: 'Fade out' }).click();
  await menu.locator('.cm-sub .cm-item', { hasText: 'Linear' }).click();
  await expect.poll(clip).toEqual([96, 'scurve', 48, 'linear']);

  // Option-D / Option-G (Alt here): fade in to / out from the playhead (the start marker while stopped), keeping the shapes
  await page.mouse.click(x(length / 2), b.y + b.height - 6); // select the clip (and focus the playlist)
  await page.evaluate(() => window.greanteadawy.store.getState().setSongStart(144));
  await page.keyboard.press('Alt+KeyD');
  await expect.poll(clip).toEqual([144, 'scurve', 48, 'linear']);
  await page.evaluate(() => window.greanteadawy.store.getState().setSongStart(288));
  await page.keyboard.press('Alt+KeyG');
  await expect.poll(clip).toEqual([144, 'scurve', 96, 'linear']);
  // one gesture, one undo
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(clip).toEqual([144, 'scurve', 48, 'linear']);
});

test('overlap modes: a clip dragged over another crossfades, the crossfade is reshaped and moved, truncate cuts and splits', async () => {
  const add = async (bar, more = {}) => (await claude.call('add_audio_clip', { sampleId: tone.id, startBar: bar, track: 3, ...more })).match(/\[(clip_[\w-]+)\]/)[1];
  const a = await add(1);
  const b = await add(3);
  const grid = page.locator('.playlist-grid');
  const boxOf = (id) => page.locator(`.playlist-grid .clip[data-clip="${id}"]`).boundingBox();
  await expect(page.locator(`.playlist-grid .clip[data-clip="${b}"]`)).toBeVisible();
  const g = await grid.boundingBox();
  const ab = await boxOf(a);
  const ppt = (ab.width + 1) / 384;
  const x = (tick) => g.x + tick * ppt;
  const low = ab.y + ab.height - 6; // the lower half of track 3: clips move, crossfades move
  const drag = async (from, to, y = low) => {
    await page.mouse.move(x(from), y);
    await page.mouse.down();
    await page.mouse.move(x(to), y, { steps: 6 });
    await page.mouse.up();
  };
  expect(await state((st) => st.overlapMode)).toBe('crossfade');

  // B dragged half a beat over A's end: a crossfade over the overlap, Soundtrack Pro's default "+3 dB" shapes
  await drag(960, 480);
  await expect.poll(() => fields(b)).toEqual([288, 384, 0, 96, 'log', 0, 'linear']);
  expect(await fields(a)).toEqual([0, 384, 0, 0, 'linear', 96, 'log']);
  const xfade = page.locator(`.pl-xfade[data-xfade="${a}|${b}"]`);
  await expect(xfade).toHaveCount(1);
  // its Fade Selector: both sides, and a one-click equal-gain pair
  await page.mouse.dblclick(x(336), low);
  await expect(page.locator('.context-menu .cm-header').first()).toHaveText(/^Crossfade 0\.50 s/);
  await page.locator('.context-menu .cm-item', { hasText: 'Both Linear' }).click();
  await expect.poll(() => fields(a)).toEqual([0, 384, 0, 0, 'linear', 96, 'linear']);
  // its right edge: A ends later, both fades follow
  await drag(382, 432, ab.y + ab.height / 2);
  await expect.poll(() => fields(a)).toEqual([0, 432, 0, 0, 'linear', 144, 'linear']);
  expect(await fields(b)).toEqual([288, 384, 0, 144, 'linear', 0, 'linear']);
  // its lower half: the whole crossfade moves a quarter beat later (B starts later into its audio), same length
  await drag(360, 408);
  await expect.poll(() => fields(b)).toEqual([336, 336, 48, 144, 'linear', 0, 'linear']);
  expect(await fields(a)).toEqual([0, 480, 0, 0, 'linear', 144, 'linear']);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => fields(b)).toEqual([288, 384, 0, 144, 'linear', 0, 'linear']);

  // Truncate: C dragged onto B's end cuts B there
  await page.evaluate(() => window.greanteadawy.store.getState().setPref('overlapMode', 'truncate'));
  const c = await add(4);
  await expect(page.locator(`.playlist-grid .clip[data-clip="${c}"]`)).toBeVisible();
  await drag(1344, 768);
  await expect.poll(() => fields(c)).toEqual([576, 384, 0, 0, 'linear', 0, 'linear']);
  expect(await fields(b)).toEqual([288, 288, 0, 144, 'linear', 0, 'linear']);
  // a short clip dropped inside A splits it: A's audio carries on after it, still crossfading into B
  const short = await add(5, { bars: 0.25 });
  await expect(page.locator(`.playlist-grid .clip[data-clip="${short}"]`)).toBeVisible();
  const count = () => state((st) => st.project.playlist.clips.filter((k) => k.track === 2).length);
  expect(await count()).toBe(4);
  await drag(1584, 144);
  await expect.poll(count).toBe(5);
  expect(await fields(a)).toEqual([0, 96, 0, 0, 'linear', 0, 'linear']);
  const tail = await state((st, ids) => st.project.playlist.clips.find((k) => k.track === 2 && !ids.includes(k.id)).id, [a, b, c, short]);
  expect(await fields(tail)).toEqual([192, 240, 192, 0, 'linear', 144, 'linear']);
  await expect(page.locator(`.pl-xfade[data-xfade="${tail}|${b}"]`)).toHaveCount(1);
  // one undo puts it all back
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(count).toBe(4);
  expect(await fields(a)).toEqual([0, 432, 0, 0, 'linear', 144, 'linear']);
  expect(await fields(short)).toEqual([1536, 96, 0, 0, 'linear', 0, 'linear']);
});

test('a sample dragged from the browser onto a clip crossfades with it, and one undo takes it out again', async () => {
  await page.evaluate(() => window.greanteadawy.store.getState().setPref('overlapMode', 'crossfade'));
  const d = (await claude.call('add_audio_clip', { sampleId: tone.id, startBar: 1, track: 4 })).match(/\[(clip_[\w-]+)\]/)[1];
  const el = page.locator(`.playlist-grid .clip[data-clip="${d}"]`);
  await expect(el).toBeVisible();
  const g = await page.locator('.playlist-grid').boundingBox();
  const b = await el.boundingBox();
  const ppt = (b.width + 1) / 384;
  const onTrack = () => state((st) => st.project.playlist.clips.filter((k) => k.track === 3).map((k) => k.id));
  await page.getByRole('tab', { name: 'Samples' }).click();
  // dropped a little after beat 3 of the clip's bar: the new clip snaps to the step there (192), half a bar over D
  await page.locator('.br-item.sample', { hasText: 'Fade Tone' }).dragTo(page.locator('.playlist-grid'), {
    targetPosition: { x: 200 * ppt, y: b.y - g.y + b.height / 2 }
  });
  await expect.poll(async () => (await onTrack()).length).toBe(2);
  const e = (await onTrack()).find((id) => id !== d);
  expect(await fields(d)).toEqual([0, 384, 0, 0, 'linear', 192, 'log']);
  expect(await fields(e)).toEqual([192, 384, 0, 192, 'log', 0, 'linear']);
  await expect(page.locator(`.pl-xfade[data-xfade="${d}|${e}"]`)).toHaveCount(1);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(async () => (await onTrack()).length).toBe(1);
  expect(await fields(d)).toEqual([0, 384, 0, 0, 'linear', 0, 'linear']);
});

test('no uncaught errors in the browser', () => {
  expect(errors).toEqual([]);
});
