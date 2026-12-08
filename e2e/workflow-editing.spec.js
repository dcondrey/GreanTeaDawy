// Timeline editing of recordings in a real browser: ripple delete (Shift+Delete) closes the gap and moves envelope
// points, roll edit (Shift+drag a shared edge) and slip (Alt+drag inside a clip) keep the audio in time and inside its
// source, Shift+E puts envelope points at a clip's edges, Fine mode places clips between ticks with a precise readout,
// and Claude does the same through MCP (remove_clips ripple, update_clips slip/roll, update_project audioTimebase).
import { test, expect } from '@playwright/test';
import { ADMIN, connectMcp, makeWav, storeState, uploadSample } from './helpers.js';

test.describe.configure({ mode: 'serial' });

/** @type {import('@playwright/test').Page} */
let page;
let claude;
const errors = [];
const state = (fn, arg) => storeState(page, fn, arg);

// 120 BPM, 4/4: a bar is 384 ticks (2 s). A 4 s tone is 768 ticks long; clips of half a bar (192 ticks) use part of it.
const clipsOn = (track) => state((s, t) => s.project.playlist.clips.filter((c) => c.track === t).sort((a, b) => a.start - b.start)
  .map((c) => ({ id: c.id, start: c.start, length: c.length, offset: c.offset })), track);
const clipBox = (id) => page.locator(`.playlist-grid .clip[data-clip="${id}"]`).boundingBox();
/** px per tick, from a clip's rendered width (length · ppt - 1). */
async function pxPerTick(id) {
  const length = await state((s, cid) => s.project.playlist.clips.find((c) => c.id === cid).length, id);
  return ((await clipBox(id)).width + 1) / length;
}
const focusGrid = () => page.locator('.playlist-grid').evaluate((el) => el.focus({ preventScroll: true }));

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
  await claude.call('create_project', { name: 'E2E Editing', bpm: 120, template: 'empty', key: 'C', scale: 'major' });
  await expect(page).toHaveTitle(/E2E Editing/);
  const tone = await uploadSample(page, 'Edit Tone', makeWav({ seconds: 4, freq: 220, amp: 0.5, decay: 0 }));
  // tracks 1-3: three clips of half a bar side by side from bar 1 (ticks 0-192, 192-384, 384-576)
  for (const track of [1, 2, 3]) await claude.call('add_audio_clip', { sampleId: tone.id, startBar: 1, bars: 0.5, repeat: 3, track });
  await expect.poll(() => state((s) => s.project.playlist.clips.length)).toBe(9);
  await page.evaluate(() => window.greanteadawy.store.getState().openWindow('playlist'));
  await expect(page.locator('.playlist-grid')).toBeVisible();
});
test.afterAll(async () => {
  await claude?.close();
  await page?.close();
});

test('Shift+Delete ripples: later clips close the gap and the envelope points follow; plain Delete leaves the gap; one undo restores', async () => {
  const [a, b, c] = await clipsOn(0);
  expect([a.start, b.start, c.start]).toEqual([0, 192, 384]);
  const env = [{ t: 100, v: 0.9 }, { t: 250, v: 0.7 }, { t: 500, v: 0.8 }];
  await state((s, pts) => s.dispatch([{ type: 'track/update', index: 0, patch: { envelopes: { volume: pts } } }]), env);
  const box = await clipBox(b.id);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.locator(`.playlist-grid .clip[data-clip="${b.id}"].sel`)).toHaveCount(1);
  await focusGrid();
  await page.keyboard.press('Shift+Delete');
  await expect.poll(() => clipsOn(0)).toEqual([a, { ...c, start: 192 }]);
  // the point inside the removed bar half went with it, the one after moved 192 left
  await expect.poll(() => state((s) => s.project.playlist.tracks[0].envelopes.volume)).toEqual([{ t: 100, v: 0.9 }, { t: 308, v: 0.8 }]);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => clipsOn(0)).toEqual([a, b, c]);
  expect(await state((s) => s.project.playlist.tracks[0].envelopes.volume)).toEqual(env);
  // plain Delete leaves the gap
  const box2 = await clipBox(b.id);
  await page.mouse.click(box2.x + box2.width / 2, box2.y + box2.height / 2);
  await focusGrid();
  await page.keyboard.press('Delete');
  await expect.poll(() => clipsOn(0)).toEqual([a, c]);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => clipsOn(0)).toEqual([a, b, c]);
  await state((s) => s.dispatch([{ type: 'track/update', index: 0, patch: { envelopes: { volume: null } } }]));
});

test('Shift+drag a shared edge rolls it: one clip extends, the other trims, the audio stays in time; the source end holds it', async () => {
  const [a, b] = await clipsOn(1);
  const ppt = await pxPerTick(a.id);
  const ba = await clipBox(a.id);
  const y = ba.y + ba.height / 2;
  const edgeX = ba.x + ba.width; // the boundary at tick 192
  await page.keyboard.down('Shift');
  await page.mouse.move(edgeX - 2, y);
  await page.mouse.down();
  await page.mouse.move(edgeX - 2 + 96 * ppt, y, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  // 96 ticks later (snapped to the step grid): a is longer by that, b starts there with its audio still where it was
  const [a2, b2] = await clipsOn(1);
  const moved = a2.length - a.length;
  expect(moved).toBeGreaterThan(60);
  expect(moved % 24).toBe(0);
  expect(b2.start).toBe(a2.start + a2.length);
  expect(b2.start + b2.length).toBe(b.start + b.length);
  expect(b2.offset).toBe(b.offset + moved);
  // undo is one step
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => clipsOn(1).then((l) => l.slice(0, 2))).toEqual([a, b]);
  // the left clip cannot go past the end of its source: far to the right the boundary stops 1 tick short of the right clip's end
  const bb = await clipBox(b.id);
  await page.keyboard.down('Shift');
  await page.mouse.move(edgeX - 2, y);
  await page.mouse.down();
  await page.mouse.move(bb.x + bb.width - 3, y, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  const [a3, b3] = await clipsOn(1);
  expect(a3.start + a3.length).toBeLessThan(b.start + b.length);
  expect(b3.length).toBeGreaterThanOrEqual(1);
  expect(a3.offset + a3.length).toBeLessThanOrEqual(768);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => clipsOn(1).then((l) => l.slice(0, 2))).toEqual([a, b]);
});

test('Alt+drag inside an audio clip slips its audio: the clip stays, the offset changes, 0 is the limit; Claude slips by bars and gets the range on a miss', async () => {
  const [, b] = await clipsOn(2);
  // give the middle clip some audio before it to slip into: offset 96 (a quarter bar)
  await claude.call('update_clips', { clips: [{ clipId: b.id, offsetBars: 0.25 }] });
  await expect.poll(() => clipsOn(2).then((l) => l[1].offset)).toBe(96);
  const ppt = await pxPerTick(b.id);
  const box = await clipBox(b.id);
  const y = box.y + box.height * 0.65;
  const drag = async (dxTicks) => {
    await page.keyboard.down('Alt');
    await page.mouse.move(box.x + box.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + dxTicks * ppt, y, { steps: 6 });
    await page.mouse.up();
    await page.keyboard.up('Alt');
  };
  await drag(40); // the audio moves right under the clip: it plays 40 ticks earlier in the source
  const [, slipped] = await clipsOn(2);
  expect(slipped.start).toBe(b.start);
  expect(slipped.length).toBe(b.length);
  expect(Math.abs(slipped.offset - (96 - 40))).toBeLessThanOrEqual(3);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => clipsOn(2).then((l) => l[1].offset)).toBe(96);
  await drag(300); // far past the start of the source: held at 0
  await expect.poll(() => clipsOn(2).then((l) => l[1].offset)).toBe(0);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => clipsOn(2).then((l) => l[1].offset)).toBe(96);
  // MCP: slip 0.125 bar (48 ticks) later; 10 bars is outside the 4 s source and says what is allowed
  expect(await claude.call('update_clips', { clips: [{ clipId: b.id, slipBars: 0.125 }] })).toMatch(/slipped/);
  await expect.poll(() => clipsOn(2).then((l) => l[1].offset)).toBe(144);
  await expect(claude.call('update_clips', { clips: [{ clipId: b.id, slipBars: 10 }] })).rejects.toThrow(/outside its source; allowed -0\.375 to/);
  expect((await clipsOn(2))[1].offset).toBe(144);
  await claude.call('update_clips', { clips: [{ clipId: b.id, offsetBars: 0 }] });
  await expect.poll(() => clipsOn(2).then((l) => l[1].offset)).toBe(0);
});

test('Shift+E adds envelope points at the selected clip\'s edges on the current curve; a numeric clip gain shows on the clip', async () => {
  const [, b] = await clipsOn(2); // 192-384 on track 3
  const box = await clipBox(b.id);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await focusGrid();
  await page.keyboard.press('Shift+E');
  const points = () => state((s) => s.project.playlist.tracks[2].envelopes?.volume);
  await expect.poll(points).toEqual([
    { t: 180, v: expect.any(Number) }, { t: 192, v: expect.any(Number) }, { t: 384, v: expect.any(Number) }, { t: 396, v: expect.any(Number) }
  ]);
  const vols = (await points()).map((p) => p.v);
  expect(new Set(vols).size).toBe(1); // no envelope before: all at the resting 0 dB
  // pan too, since the rows are open now
  await expect.poll(() => state((s) => s.project.playlist.tracks[2].envelopes?.pan?.length ?? 0)).toBe(0);
  // the two inner points are selected: the arrow keys lower them together, the outer ones keep the level
  await page.keyboard.press('ArrowDown');
  await expect.poll(async () => (await points()).map((p) => p.v === vols[0])).toEqual([true, false, false, true]);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(async () => (await points()).map((p) => p.v === vols[0])).toEqual([true, true, true, true]);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(points).toBeUndefined();
  // clip gain: Alt+ArrowUp raises the selected clip 1 dB and the clip shows it
  await page.locator(`.playlist-grid .clip[data-clip="${b.id}"]`).click({ position: { x: 20, y: 25 }, force: true }).catch(() => {});
  await focusGrid();
  await page.keyboard.press('Alt+ArrowUp');
  await expect.poll(() => state((s, id) => Math.round(20 * Math.log10(s.project.playlist.clips.find((c) => c.id === id).gain) * 10) / 10, b.id)).toBe(1);
  await expect(page.locator(`[data-gain="${b.id}"]`)).toHaveText('+1 dB');
  await page.keyboard.press('ControlOrMeta+z');
});

test('Fine mode places a clip between ticks and shows min:sec.ms; the Snap grid is back when it is off', async () => {
  const [a] = await clipsOn(0);
  const fine = page.getByRole('button', { name: 'Fine time' });
  await expect(fine).toHaveAttribute('aria-pressed', 'false');
  const drag = async (dx) => {
    const box = await clipBox(a.id);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.7);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height * 0.7, { steps: 5 });
    await page.mouse.up();
  };
  await drag(17); // 17 px: snapped to the step grid
  await expect.poll(async () => (await clipsOn(0))[0].start).toBeGreaterThan(0);
  expect((await clipsOn(0))[0].start % 24).toBe(0);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(async () => (await clipsOn(0))[0].start).toBe(0);

  await fine.click();
  await expect(fine).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('pl-readout')).toContainText(/start 0:00\.000 .* len 0:01\.000/);
  await expect(page.getByTestId('time-fine')).toContainText(/^0:00\.000 · 0$/);
  await drag(17);
  const start = (await clipsOn(0))[0].start;
  expect(start % 24).not.toBe(0);
  expect(Number.isInteger(start)).toBe(false); // between ticks
  expect(start * 1024).toBe(Math.round(start * 1024));
  const sec = (start / 96) * 0.5;
  const text = await page.getByTestId('pl-readout').textContent();
  const ms = Math.round(sec * 1000);
  expect(text).toContain(`start 0:0${Math.floor(ms / 1000)}.${String(ms % 1000).padStart(3, '0')}`);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(async () => (await clipsOn(0))[0].start).toBe(0);
  await fine.click();
  await expect(fine).toHaveAttribute('aria-pressed', 'false');
});

test('Claude: remove_clips ripple closes the gap in one undo; update_project sets the audio timebase', async () => {
  const [a, b, c] = await clipsOn(0);
  const reply = await claude.call('remove_clips', { clipIds: [b.id], ripple: true });
  expect(reply).toMatch(/Removed 1 clip\(s\) and rippled: 1 later clip\(s\) moved left on the same track/);
  await expect.poll(() => clipsOn(0)).toEqual([a, { ...c, start: 192 }]);
  await expect(claude.call('remove_clips', { clipIds: [a.id], rippleAllTracks: true })).rejects.toThrow(/rippleAllTracks only applies with ripple/);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => clipsOn(0)).toEqual([a, b, c]);

  // roll through MCP: the 192 boundary of track 2 moves to bar 1.75 (tick 288); a bar the clips cannot reach is refused
  const [r1, r2] = await clipsOn(1);
  expect(await claude.call('update_clips', { clips: [{ clipId: r1.id, rollEdge: 'end', rollToBar: 1.75 }] })).toMatch(/rolled the boundary/);
  await expect.poll(() => clipsOn(1).then((l) => [l[0].length, l[1].start, l[1].offset])).toEqual([288, 288, 96]);
  await expect(claude.call('update_clips', { clips: [{ clipId: r1.id, rollEdge: 'end', rollToBar: 9 }] })).rejects.toThrow(/boundary can only move between/);
  await expect(claude.call('update_clips', { clips: [{ clipId: r2.id, rollEdge: 'start', rollToBar: 1.1 }, { clipId: 'nope', mute: true }] })).rejects.toThrow(/Unknown clip/);
  await page.keyboard.press('ControlOrMeta+z');

  expect(await claude.call('update_project', { audioTimebase: 'beats' })).toMatch(/audio timebase beats/);
  await expect.poll(() => state((s) => s.project.audioTimebase)).toBe('beats');
  // the toolbar toggles work from the keyboard and say their state in their names
  const timebase = page.getByRole('button', { name: /^Audio timebase/ });
  await expect(timebase).toHaveAccessibleName('Audio timebase: beats');
  await expect(timebase).toHaveText('Audio: beats');
  await timebase.focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => state((s) => s.project.audioTimebase)).toBe('time');
  await expect(timebase).toHaveAccessibleName('Audio timebase: time');
  await expect(timebase).toBeFocused();
  const fine = page.getByRole('button', { name: 'Fine time' });
  const wasFine = await fine.getAttribute('aria-pressed');
  await fine.focus();
  await page.keyboard.press('Space');
  await expect(fine).toHaveAttribute('aria-pressed', wasFine === 'true' ? 'false' : 'true');
  await page.keyboard.press('Space');
  await expect(fine).toHaveAttribute('aria-pressed', wasFine);
});

test('no uncaught errors in the browser', async () => {
  expect(errors.filter((e) => !/favicon|Failed to load resource/.test(e))).toEqual([]);
});
