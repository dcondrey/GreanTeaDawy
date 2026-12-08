// Voice replacement in a real browser. THE GPU WORKER HERE IS A STUB (e2e/serve.mjs answers voice-convert with the audio
// it was sent): this tests the studio's workflow (select, convert, compare, accept as one undo step, discard, MCP replace,
// the honest labels), NOT voice conversion quality. Quality is measured separately (docs/vocal-tools.md).
import { test, expect } from '@playwright/test';
import { ADMIN, connectMcp, voiceWav, menuItem } from './helpers.js';

test.describe.configure({ mode: 'serial' });
test.use({ launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'] } });

/** @type {import('@playwright/test').Page} */
let page;
let claude;
const errors = [];

const state = (fn, arg) => page.evaluate(([f, a]) => new Function('s', 'a', `return (${f})(s, a)`)(window.greanteadawy.store.getState(), a), [fn.toString(), arg]);
const sampleByName = (name) => state((s, n) => s.samples.find((x) => x.name === n) || null, name);
const clips = () => state((s) => s.project.playlist.clips.map((c) => ({ id: c.id, refId: c.refId, start: c.start, length: c.length, offset: c.offset, mute: c.mute, fadeIn: c.fadeIn, fadeOut: c.fadeOut })).sort((a, b) => a.start - b.start));
const upload = async (name, buffer) => {
  const r = await page.request.post('/api/samples', { multipart: { file: { name: `${name}.wav`, mimeType: 'audio/wav', buffer } } });
  expect(r.status()).toBe(201);
  await expect.poll(() => sampleByName(name).then((s) => !!s)).toBe(true);
  return r.json();
};
const sung = [{ hz: 0, dur: 0.3 }, { hz: 220, dur: 1.2 }, { hz: 0, dur: 0.3 }, { hz: 247, dur: 1.2 }, { hz: 0, dur: 0.3 }];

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
  await claude.call('create_project', { name: 'E2E Voice', bpm: 120, template: 'empty', key: 'C', scale: 'major' });
  await expect(page).toHaveTitle(/E2E Voice/);
  await page.getByRole('tab', { name: 'Samples' }).click();
});
test.afterAll(async () => {
  await claude?.close();
  await page?.close();
});

test('the window says what each tool is: diarization, vocal separation, conversion; overlapping singers are not offered', async () => {
  await upload('Lead', voiceWav(sung));
  await page.locator('.br-item.sample', { has: page.locator('.br-name', { hasText: /^Lead$/ }) }).getByRole('button', { name: 'More actions for Lead' }).click();
  await menuItem(page, 'Separate speakers…');
  const win = page.locator('[data-window="speakers"]');
  await expect(win.getByRole('note')).toContainText('diarization');
  await expect(win.getByRole('note')).toContainText('does not pull voices apart');
  await expect(win.getByRole('note')).toContainText('Separating singers who sing at the same time is not available');
  const vocals = win.getByRole('region', { name: 'Vocals and accompaniment' });
  await expect(vocals).toContainText('does not tell singers apart');
  await expect(vocals.getByRole('button', { name: 'Separate vocals from music' })).toBeDisabled(); // no vocal model on this test server
  await expect(win.getByRole('region', { name: 'Change a voice' })).toContainText('does not find or separate singers');
  await win.locator('.wbtn.close').click();
});

test('replace a passage: convert, compare, accept as one undo step, accepting again does nothing, undo restores the clip', async () => {
  const lead = await sampleByName('Lead');
  const ben = await upload('Ben', voiceWav([{ hz: 330, dur: 3 }]));
  await claude.call('add_audio_clip', { sampleId: lead.id, startBar: 1, track: 1 });
  const original = (await clips())[0];
  await page.locator('.br-item.sample', { has: page.locator('.br-name', { hasText: /^Lead$/ }) }).getByRole('button', { name: 'More actions for Lead' }).click();
  await menuItem(page, 'Change voice…');
  const win = page.locator('[data-window="speakers"]');
  const voice = win.getByRole('region', { name: 'Change a voice' });
  await voice.getByLabel('From', { exact: true }).fill('0.8');
  await voice.getByLabel('To', { exact: true }).fill('1.6');
  await voice.getByLabel('In the voice of').selectOption(ben.id);
  await voice.getByLabel('Replace in').selectOption({ index: 1 }); // the clip on track 1
  await voice.getByRole('button', { name: 'Convert' }).click();
  const take = voice.locator('.rec-take').first();
  await expect(take).toContainText('Lead (as Ben)');
  await expect(take.getByRole('button', { name: 'Original' })).toBeVisible();
  await expect(take.getByRole('button', { name: 'Converted' })).toBeVisible();
  await take.getByRole('button', { name: 'Original' }).click(); // compare: must not throw
  await take.getByRole('button', { name: 'Converted' }).click();
  const made = await sampleByName('Lead (as Ben)');
  expect(made.provenance).toMatchObject({ kind: 'voice-conversion', settings: { padding: 0.05, steps: 30 }, device: 'unreported' });
  expect(made.provenance.model).toMatch(/Seed-VC/);
  expect(made.duration).toBeCloseTo(0.9, 2); // 0.8 s plus 0.05 s on each side

  const before = await state((s) => s.past.length);
  await take.getByRole('button', { name: 'Accept' }).click();
  await expect.poll(async () => (await clips()).length).toBe(3);
  const after = await clips();
  expect(after.map((c) => c.refId)).toEqual([lead.id, made.id, lead.id]);
  expect(await state((s) => s.past.length)).toBe(before + 1); // ONE undo step
  expect(after[0].start).toBe(original.start);
  expect(after[2].start + after[2].length).toBe(original.start + original.length);
  expect(after[0].fadeOut).toBeGreaterThan(0);
  expect(after[1].fadeIn).toBe(after[0].fadeOut);
  await expect(take.getByRole('button', { name: 'Accept' })).toHaveCount(0);
  // a second accept of the same job (another tab, a retry) is recognised by the clips it already made: nothing to dispatch
  const projectId = await state((s) => s.project.id);
  const again = await (await page.request.post(`/api/voice-jobs/${made.provenance.jobId}/replacement`, { data: { projectId, clipId: original.id } })).json();
  expect(again).toMatchObject({ already: true, ops: [] });
  await state((s) => s.undo());
  await expect.poll(async () => (await clips()).length).toBe(1);
  expect(await clips()).toEqual([original]);
  await page.reload(); // what the server holds is the restored song too
  await expect(page.locator('.toolbar')).toBeVisible();
  expect(await clips()).toEqual([original]);
});

test('Claude: convert_voice with replace puts the passage in once, as one edit; separate_vocals and a missing model say so plainly', async () => {
  const lead = await sampleByName('Lead');
  const ben = await sampleByName('Ben');
  const clipId = (await clips())[0].id;
  const text = await claude.call('convert_voice', { sampleId: lead.id, voiceSampleId: ben.id, start: 0.8, end: 1.6, replace: { clipId } });
  expect(text).toMatch(/Replaced 0\.80 s of track 1/);
  expect(text).toMatch(/one undo restores it/);
  await expect.poll(async () => (await clips()).length).toBe(3);
  await expect(claude.call('convert_voice', { sampleId: lead.id, voiceSampleId: ben.id, start: 0.8, end: 99, replace: { clipId } })).rejects.toThrow(/not inside what this clip plays/);
  await expect(claude.call('convert_voice', { sampleId: lead.id, voiceSampleId: ben.id, replace: { clipId: 'no-such-clip' } })).rejects.toThrow(/not found/);
  expect((await clips()).length).toBe(3); // failed calls changed nothing
  await expect(claude.call('separate_vocals', { sampleId: lead.id })).rejects.toThrow(/Missing speech model|sherpa-onnx/);
  const status = await claude.call('speech_status');
  expect(status).toContain('overlapping-singer separation NOT AVAILABLE');
  expect(status).toMatch(/live CUDA execution has not been verified|worker container on this server/);
});

test('discard removes the converted sample and offers nothing more', async () => {
  const lead = await sampleByName('Lead');
  const ben = await sampleByName('Ben');
  await page.getByRole('tab', { name: 'Samples' }).click(); // the reload in the previous test put the browser tab back
  await page.locator('.br-item.sample', { has: page.locator('.br-name', { hasText: /^Lead$/ }) }).getByRole('button', { name: 'More actions for Lead' }).click();
  await menuItem(page, 'Change voice…');
  const voice = page.locator('[data-window="speakers"]').getByRole('region', { name: 'Change a voice' });
  await voice.getByLabel('From', { exact: true }).fill('0');
  await voice.getByLabel('To', { exact: true }).fill('0.6');
  await voice.getByLabel('In the voice of').selectOption(ben.id);
  await voice.getByLabel('Replace in').selectOption('');
  await voice.getByRole('button', { name: 'Convert' }).click();
  const take = voice.locator('.rec-take').first();
  await expect(take).toContainText('Lead (as Ben)');
  await expect(take.getByRole('button', { name: 'Accept' })).toHaveCount(0); // nothing to replace in: only a sample
  const count = await state((s) => s.samples.length);
  // from the keyboard: the focus stays in the take (on its name) when the Discard button goes away
  await take.getByRole('button', { name: 'Discard' }).focus();
  await page.keyboard.press('Enter');
  await expect(take.getByRole('status')).toHaveText('Discarded');
  await expect(take.locator('.br-name')).toBeFocused();
  await expect.poll(() => state((s) => s.samples.length)).toBe(count - 1);
  expect(lead.id).toBeTruthy();
});

test('no uncaught errors in the browser', async () => {
  expect(errors.filter((e) => !/favicon|Failed to load resource/.test(e))).toEqual([]);
});
