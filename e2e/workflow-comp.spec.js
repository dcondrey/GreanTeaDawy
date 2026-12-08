// The master (comp) track in a real browser render: a section plays its take's audio exactly as the take would, the
// take goes silent under it, and comp_takes crossfades one take into another with no trace of the unused take.
import { test, expect } from '@playwright/test';
import { ADMIN, connectMcp, makeWav, storeState, uploadSample, RENDER_START } from './helpers.js';

test.describe.configure({ mode: 'serial' });

/** @type {import('@playwright/test').Page} */
let page;
let claude;
const errors = [];
const SR = 44100;
const state = (fn, arg) => storeState(page, fn, arg);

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
  await claude.call('create_project', { name: 'E2E Comp', bpm: 120, template: 'empty', key: 'C', scale: 'major' });
  await expect(page).toHaveTitle(/E2E Comp/);
  // two 4 s takes (two bars at 120 BPM): 441 Hz on track 1, 882 Hz on track 2
  const a = await uploadSample(page, 'Take A', makeWav({ seconds: 4, freq: 441, amp: 0.5, decay: 0 }));
  const b = await uploadSample(page, 'Take B', makeWav({ seconds: 4, freq: 882, amp: 0.5, decay: 0 }));
  await claude.call('add_audio_clip', { sampleId: a.id, startBar: 1, track: 1 });
  await claude.call('add_audio_clip', { sampleId: b.id, startBar: 1, track: 2 });
  await expect.poll(() => state((s) => s.project.playlist.clips.length)).toBe(2);
});
test.afterAll(async () => {
  await claude?.close();
  await page?.close();
});

/**
 * Render the open project (plain master), changed by `edit(p)`, and measure the 441 Hz and 882 Hz amplitudes around each time (s):
 * 400 samples hold whole cycles of both, so each frequency's DFT bin reads its own amplitude exactly.
 */
const amplitudes = (edit, times) => page.evaluate(async ([fn, at, start, sr]) => {
  const p = structuredClone(window.greanteadawy.store.getState().project);
  // a plain master: the limiter's lookahead would delay everything by a few milliseconds
  p.mixer[0].effects = [];
  p.mixer[0].volume = 1;
  p.mixer[0].pan = 0;
  new Function('p', `(${fn})(p)`)(p);
  const { buffer } = await window.greanteadawy.render(p, { mode: 'song', encode: false, tail: 0.5 });
  const x = buffer.getChannelData(0);
  const amp = (f, a) => {
    let re = 0;
    let im = 0;
    for (let n = 0; n < 400; n++) {
      re += x[a + n] * Math.cos((2 * Math.PI * f * (a + n)) / sr);
      im += x[a + n] * Math.sin((2 * Math.PI * f * (a + n)) / sr);
    }
    return (2 * Math.hypot(re, im)) / 400;
  };
  return at.map((t) => { const a = Math.round((t + start) * sr) - 200; return [amp(441, a), amp(882, a)]; });
}, [edit.toString(), times, RENDER_START, SR]);

test('a section in time over a whole take sounds exactly like the take', async () => {
  const r = await page.evaluate(async () => {
    const base = structuredClone(window.greanteadawy.store.getState().project);
    base.playlist.clips = base.playlist.clips.filter((c) => c.track === 0); // take A alone
    const comped = structuredClone(base);
    const take = comped.playlist.clips[0];
    comped.playlist.tracks[2].comp = true;
    comped.playlist.clips.push({ id: 'sec', kind: 'section', refId: comped.playlist.tracks[0].id, track: 2, start: take.start, length: take.length, offset: take.start, mute: false, gain: 1, fadeIn: 0, fadeOut: 0, fadeInShape: 'linear', fadeOutShape: 'linear' });
    const render = async (p) => (await window.greanteadawy.render(p, { mode: 'song', encode: false, tail: 0.5 })).buffer;
    const [x, y] = [await render(base), await render(comped)];
    let diff = x.length === y.length ? 0 : Infinity;
    let peak = 0;
    for (let ch = 0; ch < 2; ch++) {
      const u = x.getChannelData(ch);
      const v = y.getChannelData(ch);
      for (let i = 0; i < u.length; i++) { diff = Math.max(diff, Math.abs(u[i] - v[i])); peak = Math.max(peak, Math.abs(u[i])); }
    }
    return { diff, peak };
  });
  expect(r.peak).toBeGreaterThan(0.45); // the take really plays (a doubled take, not silenced under the section, would peak near 1)
  expect(r.diff).toBeLessThan(1e-6);
});

test('comp_takes: take A, then take B with an equal-power crossfade, and no trace of the unused take', async () => {
  const text = await claude.call('comp_takes', { regions: [{ track: 1, bar: 1 }, { track: 2, seconds: 2 }], untilBar: 3, crossfadeMs: 500 });
  expect(text).toMatch(/master track \(track \d+\)/);
  await expect.poll(() => state((s) => s.project.playlist.clips.filter((c) => c.kind === 'section').length)).toBe(2);
  // the takes muted (as comping does): only the master track plays
  const muted = (p) => { p.playlist.tracks[0].mute = true; p.playlist.tracks[1].mute = true; };
  const [one, mid, three] = await amplitudes(muted, [1, 2, 3]);
  expect(one[0]).toBeCloseTo(0.5, 3);
  expect(one[1]).toBeLessThan(1e-4);
  expect(three[1]).toBeCloseTo(0.5, 3);
  expect(three[0]).toBeLessThan(1e-4);
  // halfway through the 0.5 s crossfade both are at -3 dB (log against log): equal power
  expect(mid[0] / 0.5).toBeCloseTo(Math.SQRT1_2, 2);
  expect(mid[1] / 0.5).toBeCloseTo(Math.SQRT1_2, 2);
});

test('a take that is not muted goes silent only where a section plays it', async () => {
  // take A unmuted: under its section (to 2.25 s) it plays once, from the master track; after that from its own track
  const [one, three] = await amplitudes((p) => { p.playlist.tracks[1].mute = true; }, [1, 3]);
  expect(one[0]).toBeCloseTo(0.5, 3);
  expect(three[0]).toBeCloseTo(0.5, 3);
  expect(three[1]).toBeCloseTo(0.5, 3);
});

test('the Timeslice tool: drag a take onto an empty track to comp it, click another take to comp it there, undo', async () => {
  // start without a master track: the one comp_takes made goes back to being an ordinary track
  await state((s) => s.dispatch([{ type: 'track/update', index: s.project.playlist.tracks.findIndex((t) => t.comp), patch: { comp: false } }]));
  await page.evaluate(() => window.greanteadawy.store.getState().openWindow('playlist'));
  const grid = page.locator('.playlist-grid');
  await expect(page.locator('.playlist-grid .clip.audio')).toHaveCount(2);
  const g = await grid.boundingBox();
  const ppt = ((await page.locator('.playlist-grid .clip.audio').first().boundingBox()).width + 1) / 768; // a 4 s take: 2 bars
  const x = (tick) => g.x + tick * ppt;
  const row = async (i) => { const b = await page.locator('.pl-track-head').nth(i).boundingBox(); return b.y + b.height / 2; };
  const [take1, take2, empty] = [await row(0), await row(1), await row(2)];
  const sections = () => state((s) => s.project.playlist.clips.filter((c) => c.kind === 'section').sort((a, b) => a.start - b.start)
    .map((c) => [s.project.playlist.tracks.findIndex((t) => t.id === c.refId), c.start, c.length, c.offset, c.fadeIn, c.fadeOut]));
  const drag = async (from, to) => {
    await page.mouse.move(...from);
    await page.mouse.down();
    await page.mouse.move(...to, { steps: 6 });
    await page.mouse.up();
  };

  // W (with the playlist focused) picks the Timeslice tool; drag across bar 1 of take 1 to select it. The focus
  // mustn't scroll the playlist (the rows were measured above), as a click in it doesn't either
  await grid.evaluate((el) => el.focus({ preventScroll: true }));
  await page.keyboard.press('w');
  await expect(page.locator('.tbtn.active[title^="Timeslice"]')).toHaveCount(1);
  await drag([x(0) + 2, take1], [x(384), take1]);
  await expect(page.locator('.pl-slice')).toHaveCount(1);
  // dragged onto the empty track 3: it becomes the master track and plays take 1's bar 1, which goes silent on track 1
  await drag([x(192), take1], [x(192), empty]);
  await expect.poll(sections).toEqual([[0, 0, 384, 0, 0, 0]]);
  expect(await state((s) => s.project.playlist.tracks[2].comp)).toBe(true);
  await expect(page.locator('.pl-track-head.comp .pl-comp-tag')).toHaveText('Master');
  await expect(page.locator('.playlist-grid .clip.section .clip-title')).toHaveText('Track 1');
  await expect(page.locator('.pl-taken')).toHaveCount(1);
  await expect(page.locator('.playlist-grid .clip.section .clip-wave polygon')).toHaveCount(1); // the take's waveform

  // a new selection over both takes from beat 3 of bar 1 to beat 3 of bar 2; a click on take 2 inside it comps take 2
  // there, crossfading 20 ms (4 ticks at 120 BPM) out of take 1
  await page.keyboard.press('Escape');
  await expect(page.locator('.pl-slice')).toHaveCount(0);
  await drag([x(192), take2], [x(576), take1]);
  await page.mouse.click(x(400), take2);
  await expect.poll(sections).toEqual([[0, 0, 194, 0, 0, 4], [1, 190, 386, 190, 4, 0]]);
  await expect(page.locator('.playlist-grid .pl-xfade')).toHaveCount(1);

  // nothing else goes on the master track: painting there says how comping works instead (not a rejected edit)
  const count = await state((s) => s.project.playlist.clips.length);
  await page.keyboard.press('w'); // back to Draw
  await page.mouse.click(x(1200), empty);
  await expect(page.locator('.toast.info', { hasText: /select one with the Timeslice tool/ })).toBeVisible();
  expect(await state((s) => s.project.playlist.clips.length)).toBe(count);

  // one undo per comp: the second comp, then the first one together with the master track it made
  await page.keyboard.press('Control+z');
  await expect.poll(sections).toEqual([[0, 0, 384, 0, 0, 0]]);
  await page.keyboard.press('Control+z');
  await expect.poll(sections).toEqual([]);
  expect(await state((s) => s.project.playlist.tracks.some((t) => t.comp))).toBe(false);
});

test('a transition point drags out a centred crossfade; F crossfades across the selection, Alt+Z trims to it', async () => {
  // the master track (track 3) cuts from take 1 to take 2 at bar 2
  await state((s) => {
    const ids = s.project.playlist.tracks.map((t) => t.id);
    const cut = (id, src, start) => ({ id, kind: 'section', refId: ids[src], track: 2, start, length: 384, offset: start });
    s.dispatch([{ type: 'track/update', index: 2, patch: { comp: true } }, { type: 'clip/add', clips: [cut('cutA', 0, 0), cut('cutB', 1, 384)] }]);
  });
  const grid = page.locator('.playlist-grid');
  const handle = page.locator('.pl-tpoint[data-transition="cutA|cutB"]');
  await expect(handle).toHaveCount(1);
  const g = await grid.boundingBox();
  const ppt = ((await page.locator('.playlist-grid .clip.audio').first().boundingBox()).width + 1) / 768;
  const x = (tick) => g.x + tick * ppt;
  const head = await page.locator('.pl-track-head').nth(2).boundingBox();
  const cut = () => state((s) => ['cutA', 'cutB'].map((id) => {
    const c = s.project.playlist.clips.find((q) => q.id === id);
    return [c.start, c.length, c.offset, c.fadeIn, c.fadeOut];
  }));

  // the handle at the top of the cut, dragged 24 ticks to the right: a 48-tick crossfade centred on the cut
  await page.mouse.move(x(384), head.y + 4);
  await expect(grid).toHaveClass(/fade-pointer/);
  await page.mouse.down();
  await page.mouse.move(x(408), head.y + 4, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator('.playlist-grid .pl-xfade[data-xfade="cutA|cutB"]')).toHaveCount(1);
  await expect(handle).toHaveCount(0);
  const [[, aLen, , , aOut], [bStart, , bOff, bIn]] = await cut();
  expect(aOut).toBe(bIn);
  expect(aLen - bStart).toBe(aOut); // the two overlap by exactly the crossfade...
  expect(aLen + bStart).toBe(768); // ...centred on the cut
  expect(bOff).toBe(bStart); // and take 2 stays in time
  expect(aOut).toBeGreaterThan(30);
  expect(aOut).toBeLessThan(66);

  // a Timeslice selection over beats 4-5 of the master track: F crossfades across exactly it, Alt+Z trims to it
  await grid.evaluate((el) => el.focus({ preventScroll: true }));
  await page.keyboard.press('w');
  await page.mouse.move(x(288), head.y + head.height / 2);
  await page.mouse.down();
  await page.mouse.move(x(480), head.y + head.height / 2, { steps: 6 });
  await page.mouse.up();
  await page.keyboard.press('f');
  await expect.poll(cut).toEqual([[0, 480, 0, 0, 192], [288, 480, 288, 192, 0]]);
  await page.keyboard.press('Alt+z');
  await expect.poll(cut).toEqual([[288, 192, 288, 0, 192], [288, 192, 288, 192, 0]]);
  await page.keyboard.press('Control+z');
  await expect.poll(cut).toEqual([[0, 480, 0, 0, 192], [288, 480, 288, 192, 0]]);
  await page.keyboard.press('Escape');
  await page.keyboard.press('w'); // back to Draw

  // and it sounds like one (takes unmuted): A's section fades out over 1.5-2.5 s while B's fades in, at constant power,
  // and each take is silent on its own track wherever its section plays (take B from the crossfade's new start)
  const takesAndCuts = (p) => {
    p.playlist.clips = p.playlist.clips.filter((c) => c.track < 2 || c.id === 'cutA' || c.id === 'cutB');
    for (const t of p.playlist.tracks) t.mute = false;
  };
  const [before, early, mid, late, after] = await amplitudes(takesAndCuts, [1, 1.75, 2, 2.25, 3]);
  const power = ([a, b]) => (a * a + b * b) / 0.25;
  expect(before[0]).toBeCloseTo(0.5, 3); // A's section
  expect(before[1]).toBeCloseTo(0.5, 3); // take B on its own track, before its section starts
  expect(power(early)).toBeCloseTo(1, 1);
  expect(early[1]).toBeLessThan(0.45); // fading in: take B's own track no longer plays
  expect(mid[0] / 0.5).toBeCloseTo(Math.SQRT1_2, 2);
  expect(mid[1] / 0.5).toBeCloseTo(Math.SQRT1_2, 2);
  expect(power(late)).toBeCloseTo(1, 1);
  expect(late[0]).toBeLessThan(0.45); // fading out: take A's own track still silent
  expect(after[0]).toBeCloseTo(0.5, 3); // take A on its own track again, after its section
  expect(after[1]).toBeCloseTo(0.5, 3); // B's section
});

test('no uncaught errors in the browser', () => {
  expect(errors).toEqual([]);
});
