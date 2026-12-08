// Track volume envelopes in a real browser: Claude draws one with update_track and the render follows it (duck,
// silence, back up) on that track only, and a pan envelope pans; a track's strip leaves the sound exactly as it was
// before track strips existed; removing an envelope mid-playback restores the track; and the Playlist's envelope rows
// (Soundtrack Pro style) add, drag, select, nudge, delete and undo points by hand, and move with their clips (Alt+E).
import { test, expect } from '@playwright/test';
import { ADMIN, connectMcp, makeWav, storeState, uploadSample, renderLevels as renderSong } from './helpers.js';

test.describe.configure({ mode: 'serial' });

/** @type {import('@playwright/test').Page} */
let page;
let claude;
const errors = [];
const state = (fn, arg) => storeState(page, fn, arg);
const upload = (name, buffer) => uploadSample(page, name, buffer);
const renderLevels = (edit, windows) => renderSong(page, edit, windows);
const dB = (a, b) => 20 * Math.log10(a / b);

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
  await claude.call('create_project', { name: 'E2E Envelopes', bpm: 120, template: 'empty', key: 'C', scale: 'major' });
  await expect(page).toHaveTitle(/E2E Envelopes/);
  // 120 BPM in 4/4: a bar is 2 s. Track 1: a steady stereo tone for 0-4 s; track 2: a left-only tone at 2-3 s;
  // track 3: a mono tone at 4-5 s
  const tone = await upload('Env Tone', makeWav({ seconds: 4, freq: 220, amp: 0.5, decay: 0 }));
  const left = await upload('Env Left', makeWav({ seconds: 1, freq: 330, amp: 0.5, decay: 0, gains: [1, 0] }));
  const mono = await upload('Env Mono', makeWav({ seconds: 1, freq: 440, amp: 0.5, decay: 0, channels: 1 }));
  await claude.call('add_audio_clip', { sampleId: tone.id, startBar: 1, track: 1 });
  await claude.call('add_audio_clip', { sampleId: left.id, startBar: 2, track: 2 });
  await claude.call('add_audio_clip', { sampleId: mono.id, startBar: 3, track: 3 });
  await expect.poll(() => state((s) => s.project.playlist.clips.filter((c) => c.kind === 'audio').length)).toBe(3);
});
test.afterAll(async () => {
  await claude?.close();
  await page?.close();
});

test("Claude's volume envelope ducks, silences and restores its own track in the render", async () => {
  const reply = await claude.call('update_track', {
    track: 1,
    volumeEnvelope: [
      { bar: 1, db: 0 }, { seconds: 1, db: 0 }, { seconds: 1, db: -12 }, { seconds: 2, db: -12 },
      { seconds: 2, db: -60 }, { seconds: 3, db: -60 }, { seconds: 3, db: 0 }
    ]
  });
  expect(reply).toMatch(/volume envelope 7 point\(s\): 0 dB @ bar 1 → 0 dB @ bar 1\.5 → -12 dB @ bar 1\.5/);
  expect(await claude.call('update_track', { track: 3, panEnvelope: [{ bar: 1, pan: 1 }] })).toMatch(/pan envelope 1 point\(s\): R 100% @ bar 1/);
  await expect.poll(() => state((s) => [s.project.playlist.tracks[0].envelopes?.volume?.length, s.project.playlist.tracks[2].envelopes?.pan?.length])).toEqual([7, 1]);
  // no limiter, master at unity: what comes out is what the tracks send
  const [full, ducked, silent, back, panned] = await renderLevels(
    (p) => { p.mixer[0].effects = []; p.mixer[0].volume = 1; p.mixer[0].pan = 0; },
    [[0.2, 0.9], [1.2, 1.9], [2.2, 2.9], [3.2, 3.9], [4.2, 4.9]]
  );
  for (const ch of full) expect(ch.peak).toBeCloseTo(0.5, 2);
  for (const c of [0, 1]) expect(dB(ducked[c].rms, full[c].rms)).toBeCloseTo(-12, 1);
  // track 1 is silent: only track 2's left-only tone is left, at its own full level
  expect(silent[1].rms).toBeLessThan(1e-5);
  expect(silent[0].peak).toBeCloseTo(0.5, 2);
  for (const c of [0, 1]) expect(dB(back[c].rms, full[c].rms)).toBeCloseTo(0, 1);
  // track 3's mono tone panned hard right: all of it on the right, at constant power (+3 dB on that side)
  expect(panned[0].peak).toBeLessThan(1e-3);
  expect(panned[1].peak).toBeCloseTo(0.5 * Math.SQRT2, 2);
});

test('without an envelope a track sounds exactly as before track strips, limiter included', async () => {
  const r = await page.evaluate(async () => {
    const base = structuredClone(window.greanteadawy.store.getState().project);
    for (const t of base.playlist.tracks) delete t.envelopes;
    // hot enough to make the master limiter work: a different level or channel count into it would change the output
    for (const c of base.playlist.clips) if (c.kind === 'audio') c.gain = 2;
    const direct = structuredClone(base);
    // a clip on a track that doesn't exist plays straight into the clip bus: the path every clip took before
    for (const c of direct.playlist.clips) c.track = direct.playlist.tracks.length;
    const render = async (p) => (await window.greanteadawy.render(p, { mode: 'song', encode: false, tail: 0.5 })).buffer;
    const compare = (a, b) => {
      let diff = a.length === b.length ? 0 : Infinity;
      let peak = 0;
      for (let ch = 0; ch < 2; ch++) {
        const x = a.getChannelData(ch);
        const y = b.getChannelData(ch);
        for (let i = 0; i < x.length; i++) {
          diff = Math.max(diff, Math.abs(x[i] - y[i]));
          peak = Math.max(peak, Math.abs(x[i]));
        }
      }
      return { diff, peak };
    };
    const strips = compare(await render(base), await render(direct));
    // a centred pan envelope changes nothing either: the mono tone moved under the stereo one, with and without it
    const overlap = structuredClone(base);
    overlap.playlist.clips.find((c) => c.track === 2).start = 0;
    const centred = structuredClone(overlap);
    centred.playlist.tracks[2].envelopes = { pan: [{ t: 0, v: 0.5 }] };
    const pan = compare(await render(overlap), await render(centred));
    return { ...strips, centred: pan.diff, limiter: base.mixer[0].effects.some((e) => e.type === 'limiter' && e.enabled), same: true };
  });
  expect(r.centred).toBeLessThan(1e-6);
  expect(r.limiter).toBe(true);
  // full-scale tones in, held under the ceiling: the limiter really did work on this
  expect(r.peak).toBeGreaterThan(0.5);
  expect(r.peak).toBeLessThan(0.95);
  expect(r.same).toBe(true);
  expect(r.diff).toBeLessThan(1e-6);
});

test('while playing, removing an envelope brings its track straight back to 0 dB', async () => {
  const id = await state((s) => s.project.playlist.tracks[0].id);
  const gain = () => page.evaluate((tid) => window.greanteadawy.engine()?.trackStrips.get(tid)?.gain.gain.value ?? null, id);
  // 2.25 s: track 1's envelope is silent there
  await page.evaluate(() => { const s = window.greanteadawy.store.getState(); s.unlockAudio?.(); s.play({ mode: 'song', position: 432 }); });
  await expect.poll(gain).toBeLessThan(0.001);
  await claude.call('update_track', { track: 1, volumeEnvelope: [] });
  await expect.poll(gain).toBe(1);
  await page.evaluate(() => window.greanteadawy.store.getState().stop());
});

test('envelope rows: open from the triangle, click the line, drag, select across, nudge, delete and undo', async () => {
  await page.evaluate(() => window.greanteadawy.store.getState().openWindow('playlist'));
  const grid = page.locator('.playlist-grid');
  await expect(grid).toBeVisible();
  const ROW = 3; // track 4: no clips, no envelope
  await page.getByRole('button', { name: 'Show envelopes of Track 4' }).click();
  const lane = (param) => page.locator(`.pl-lane[data-track="${ROW}"][data-lane="${param}"]`);
  await expect(lane('volume')).toBeVisible();
  await expect(lane('pan')).toBeVisible();
  const g = await grid.boundingBox();
  const lb = await lane('volume').boundingBox();
  // px per tick from track 1's clip (its width is length·ppt - 1)
  const length = await state((s) => s.project.playlist.clips[0].length);
  const ppt = ((await page.locator('.playlist-grid .clip.audio').first().boundingBox()).width + 1) / length;
  const PAD = 5; // ENV_PAD in Playlist.jsx
  const x = (tick) => g.x + tick * ppt;
  const y = (v) => lb.y + PAD + (1 - v) * (lb.height - 2 * PAD);
  const volume = () => state((s, i) => s.project.playlist.tracks[i].envelopes?.volume || null, ROW);
  const readout = page.locator(`.pl-env [data-track="${ROW}"][data-lane="volume"] text`);

  // a click on the 0 dB line puts a point on it
  await page.mouse.click(x(768), y(0.9));
  await expect.poll(volume).toEqual([{ t: 768, v: 0.9 }]);
  // drag it later and down, with the level shown beside it
  await page.mouse.move(x(768), y(0.9));
  await page.mouse.down();
  await page.mouse.move(x(1152), y(0.5), { steps: 6 });
  await expect(readout).toHaveText(/^-\d+(\.\d)? dB$/);
  await page.mouse.up();
  const [low] = await volume();
  expect(low.t).toBe(1152);
  expect(Math.abs(low.v - 0.5)).toBeLessThan(0.03);
  // back up: within a few px of the 0 dB line it lands exactly on 0 dB
  await page.mouse.move(x(1152), y(low.v));
  await page.mouse.down();
  await page.mouse.move(x(1152), y(0.9) + 2, { steps: 4 });
  await expect(readout).toHaveText('0 dB');
  await page.mouse.up();
  await expect.poll(volume).toEqual([{ t: 1152, v: 0.9 }]);
  await expect.poll(() => claude.call('get_project')).toMatch(/\n {2}Track 4 volume: 0 dB @ bar 4\n/);

  // a double-click on empty space adds a point there, as in Soundtrack Pro: at the bottom edge that's silence
  await page.mouse.dblclick(x(384), lb.y + lb.height - 2);
  await expect.poll(volume).toEqual([{ t: 384, v: 0 }, { t: 1152, v: 0.9 }]);
  // click a point, then ↓ takes 1 dB off it
  await page.mouse.click(x(1152), y(0.9));
  await page.keyboard.press('ArrowDown');
  await expect.poll(volume).toEqual([{ t: 384, v: 0 }, { t: 1152, v: 0.8833 }]);
  // drag across the row from empty space: both points selected; Delete removes them; Ctrl+Z brings them back
  await page.mouse.move(x(200), lb.y + lb.height / 2);
  await page.mouse.down();
  await page.mouse.move(x(1400), lb.y + lb.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator(`.pl-env [data-track="${ROW}"][data-lane="volume"] circle.sel`)).toHaveCount(2);
  await page.keyboard.press('Delete');
  await expect.poll(() => state((s, i) => 'envelopes' in s.project.playlist.tracks[i], ROW)).toBe(false);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(volume).toEqual([{ t: 384, v: 0 }, { t: 1152, v: 0.8833 }]);

  // the pan row: left is at the top
  const pb = await lane('pan').boundingBox();
  await page.mouse.click(x(768), pb.y + pb.height / 2);
  await expect.poll(() => state((s, i) => s.project.playlist.tracks[i].envelopes?.pan, ROW)).toEqual([{ t: 768, v: 0.5 }]);
  await page.mouse.move(x(768), pb.y + pb.height / 2);
  await page.mouse.down();
  await page.mouse.move(x(768), pb.y + 1, { steps: 4 });
  await expect(page.locator(`.pl-env [data-track="${ROW}"][data-lane="pan"] text`)).toHaveText('L 100%');
  await page.mouse.up();
  await expect.poll(() => state((s, i) => s.project.playlist.tracks[i].envelopes?.pan, ROW)).toEqual([{ t: 768, v: 0 }]);

  // hiding the rows keeps the envelopes; the volume curve still shows over the track
  await page.getByRole('button', { name: 'Hide envelopes of Track 4' }).click();
  await expect(lane('volume')).toHaveCount(0);
  await expect(page.locator('.pl-env .env-over')).not.toHaveCount(0);
});

test('Alt+E: envelope points move with their clip (and stay put when off); one undo puts both back', async () => {
  const ROW = 1; // track 2: the left-only tone at bar 2 (ticks 384-576)
  const dip = [{ t: 400, v: 0.9 }, { t: 480, v: 0.5 }, { t: 560, v: 0.9 }];
  await state((s, pts) => s.dispatch([{ type: 'track/update', index: 1, patch: { envelopes: { volume: pts } } }]), dip);
  await page.getByRole('button', { name: 'Show envelopes of Track 2' }).click();
  const grid = page.locator('.playlist-grid');
  const id = await state((s) => s.project.playlist.clips.find((c) => c.track === 1 && c.kind === 'audio').id);
  const clip = page.locator(`.playlist-grid .clip[data-clip="${id}"]`);
  const start = () => state((s, cid) => s.project.playlist.clips.find((c) => c.id === cid)?.start, id);
  const volume = () => state((s, i) => s.project.playlist.tracks[i].envelopes?.volume || null, ROW);
  const button = page.getByRole('button', { name: 'Move envelope points with clips' });
  const ppt = ((await clip.boundingBox()).width + 1) / 192;
  const dragBar = async () => {
    const b = await clip.boundingBox();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2 + 384 * ppt, b.y + b.height / 2, { steps: 6 });
    await page.mouse.up();
  };

  // off (the default, as in Soundtrack Pro): the clip moves a bar on and its points stay
  await expect(button).toHaveAttribute('aria-pressed', 'false');
  await dragBar();
  await expect.poll(start).toBe(768);
  expect(await volume()).toEqual(dip);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(start).toBe(384);

  // Alt+E with the playlist focused turns it on; the selected clip's points are marked as going with it
  await grid.evaluate((el) => el.focus({ preventScroll: true }));
  await page.keyboard.press('Alt+e');
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.toast').filter({ hasText: 'Envelope points now move with clips' })).toHaveCount(1);
  await expect(page.locator(`.pl-env [data-track="${ROW}"][data-lane="volume"] circle.with-clip`)).toHaveCount(3);

  // now the points go along, exactly, and one undo puts the clip and its points back
  await dragBar();
  await expect.poll(start).toBe(768);
  await expect.poll(volume).toEqual(dip.map(({ t, v }) => ({ t: t + 384, v })));
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(start).toBe(384);
  await expect.poll(volume).toEqual(dip);

  // the toolbar button turns it off again
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: 'Hide envelopes of Track 2' }).click();
});

test('no uncaught errors in the browser', async () => {
  expect(errors.filter((e) => !/favicon|Failed to load resource/.test(e))).toEqual([]);
});
