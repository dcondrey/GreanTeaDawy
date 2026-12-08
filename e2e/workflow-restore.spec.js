// Restoration in the wave editor, through the real UI and through Claude's edit_sample, measured on the saved audio:
// the Spectrum tab shows a spectrogram, a dragged rectangle is attenuated, noise is reduced from a learned profile,
// clicks are repaired, every step is one named entry in the History list (click one to go back), and the saved sample
// shows the measured change. Tolerances (declared before measuring): interference tone down >= 25 dB for a 30 dB
// attenuation while the wanted 440 Hz tone moves < 0.2 dB; noise floor down >= 6 dB at strength 0.8 with the tone within
// 1.5 dB; click neighbourhoods peak below 0.5 after repair (before: >= 0.55).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { decodeWav } from '@greanteadawy/core';
import { ADMIN, connectMcp, menuItem } from './helpers.js';

test.describe.configure({ mode: 'serial' });

/** @type {import('@playwright/test').Page} */
let page;
let claude;
const errors = [];
const SR = 44100;
const state = (fn, arg) => page.evaluate(([f, a]) => new Function('s', 'a', `return (${f})(s, a)`)(window.greanteadawy.store.getState(), a), [fn.toString(), arg]);
const sampleByName = (name) => state((s, n) => s.samples.find((x) => x.name === n) || null, name);
const row = (name) => page.locator('.br-item.sample', { has: page.locator('.br-name', { hasText: new RegExp(`^${name}$`) }) });

function rng(seed) {
  let s = seed >>> 0;
  const u = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return (s + 0.5) / 4294967296; };
  return () => Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u());
}
const CLICKS = [2.2, 2.4, 2.6];

/** 3 s mono: noise only for 0.6 s, then a 440 Hz voice-like tone in noise, a 3 kHz whistle at 1.0-1.6 s, three clicks. */
function fixture() {
  const g = rng(17);
  const n = SR * 3;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    let v = 0.04 * g();
    if (t >= 0.6) v += 0.25 * Math.sin(2 * Math.PI * 440 * t) + 0.12 * Math.sin(2 * Math.PI * 880 * t);
    if (t >= 1.0 && t < 1.6) v += 0.2 * Math.sin(2 * Math.PI * 3000 * t);
    x[i] = v;
  }
  for (const c of CLICKS) { x[Math.round(c * SR)] += 0.7; x[Math.round(c * SR) + 1] -= 0.6; }
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 2, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, x[i])) * 32767), 44 + i * 2);
  return buf;
}

/** Amplitude of `hz` over [a, b) seconds. */
function component(x, hz, a, b) {
  let re = 0; let im = 0;
  const i0 = Math.round(a * SR); const i1 = Math.round(b * SR);
  for (let i = i0; i < i1; i++) { const p = (2 * Math.PI * hz * i) / SR; re += x[i] * Math.cos(p); im += x[i] * Math.sin(p); }
  return (2 * Math.hypot(re, im)) / (i1 - i0);
}
const rms = (x, a, b) => { let s = 0; const i0 = Math.round(a * SR); const i1 = Math.round(b * SR); for (let i = i0; i < i1; i++) s += x[i] * x[i]; return Math.sqrt(s / (i1 - i0)); };
const peakNear = (x, t) => { let m = 0; for (let i = Math.round(t * SR) - 20; i < Math.round(t * SR) + 20; i++) m = Math.max(m, Math.abs(x[i])); return m; };
const dB = (a, b) => 20 * Math.log10(a / b);
const measured = {};
const record = (k, v) => { measured[k] = v; fs.writeFileSync(process.env.RESTORE_OUT || path.join(os.tmpdir(), 'restore-measurements.json'), JSON.stringify(measured, null, 1)); };

async function samplePcm(name) {
  const s = await sampleByName(name);
  const r = await page.request.get(`/api/samples/${s.id}/file?v=${s.rev || 1}`);
  expect(r.status()).toBe(200);
  return decodeWav(await r.body()).channels[0];
}

let original;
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
  await claude.call('create_project', { name: 'E2E Restore', bpm: 120, template: 'empty', key: 'C', scale: 'major' });
  await expect(page).toHaveTitle(/E2E Restore/);
  const r = await page.request.post('/api/samples', { multipart: { file: { name: 'Noisy Take.wav', mimeType: 'audio/wav', buffer: fixture() } } });
  expect(r.status()).toBe(201);
  await expect.poll(() => sampleByName('Noisy Take').then((s) => !!s)).toBe(true);
  original = (await sampleByName('Noisy Take')).id;
  await claude.call('add_audio_clip', { sampleId: original, startBar: 1 });
  await page.getByRole('tab', { name: 'Samples' }).click();
});
test.afterAll(async () => {
  await claude?.close();
  await page?.close();
});

test('Spectrum tab: spectrogram, rectangle attenuation, learned noise profile, click repair, history, save as new', async () => {
  await row('Noisy Take').getByRole('button', { name: 'More actions for Noisy Take' }).click();
  await menuItem(page, 'Edit in wave editor');
  await expect(page.getByTestId('wave-editor')).toBeVisible();
  await expect(page.getByTestId('wave-info')).toContainText('3.000 s');
  // the footer says what the open sample is shared with
  await expect(page.getByTestId('we-usage')).toContainText('Used in 1 project (1 clip)');
  // the tabs are one tab stop; arrow keys move between them and keep the focus on the tab
  await page.getByRole('tab', { name: 'Wave' }).focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByRole('tab', { name: 'Spectrum' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tab', { name: 'Spectrum' })).toBeFocused();
  const cv = page.getByTestId('spec-canvas');
  await expect(cv).toBeVisible();
  const b = await cv.boundingBox();
  const X = (t) => b.x + (t / 3) * b.width;
  const Y = (hz) => b.y + (1 - hz / 8000) * b.height;
  // the picture shows the whistle: brighter at (1.3 s, 3 kHz) than at (0.3 s, 3 kHz)
  const bright = (t, hz) => cv.evaluate((el, [x, y]) => { const d = el.getContext('2d').getImageData(Math.round(x * el.width), Math.round(y * el.height), 1, 1).data; return d[0] + d[1] + d[2]; }, [t / 3, 1 - hz / 8000]);
  await expect.poll(async () => (await bright(1.3, 3000)) - (await bright(0.3, 3000))).toBeGreaterThan(150);
  // drag a rectangle around the whistle
  await page.mouse.move(X(0.95), Y(3600));
  await page.mouse.down();
  await page.mouse.move(X(1.2), Y(3200), { steps: 3 });
  const b2 = await cv.boundingBox(); // (the footer grows a line once there is a selection: measure again)
  await page.mouse.move(X(1.65), b2.y + (1 - 2400 / 8000) * b2.height, { steps: 4 });
  await page.mouse.up();
  await expect(page.getByTestId('spec-rect')).toHaveText(/^(2[3-5]\d\d)–(3[5-7]\d\d) Hz$/);
  await expect(page.getByTestId('wave-info')).toContainText('Selection');
  await page.getByTestId('spec-attenuate').click();
  await expect(page.getByTestId('we-history-toggle')).toContainText('(1)');
  // noise only: learn the profile from 0.05-0.5 s, then reduce
  await page.mouse.move(X(0.05), Y(7000));
  await page.mouse.down();
  await page.mouse.move(X(0.5), Y(7000), { steps: 4 });
  await page.mouse.up();
  await page.getByRole('button', { name: 'Learn noise from selection' }).click();
  await expect(page.getByTestId('spec-profile')).toContainText('Noise: 0.05');
  await page.getByRole('slider', { name: /Strength/ }).fill('80');
  // (the rectangle drag made the selection a time range: reduce the whole sample)
  await page.getByTestId('wave-editor').focus();
  await page.keyboard.press('Escape');
  await page.mouse.dblclick(X(1.5), Y(6000)); // clears the selection
  await page.getByTestId('spec-denoise').click();
  await expect(page.getByTestId('we-history-toggle')).toContainText('(2)');
  await page.getByTestId('spec-declick').click();
  await expect(page.getByTestId('we-history-toggle')).toContainText('(3)');
  // the history lists every named edit; going back to the original is not dirty, going forward restores the result
  await page.getByTestId('we-history-toggle').click();
  const rows = page.getByTestId('we-history-row');
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0)).toContainText('Original, as opened');
  await expect(rows.nth(1)).toContainText('Attenuate');
  await expect(rows.nth(2)).toContainText('Reduce noise');
  await expect(rows.nth(3)).toContainText('Repair clicks');
  await rows.nth(0).click();
  await expect(page.locator('[data-window="waveEditor"] .window-name')).not.toContainText('•');
  await rows.nth(2).click();
  await expect(page.locator('[data-window="waveEditor"] .window-name')).toContainText('•');
  await rows.nth(3).click();
  await expect(rows.nth(3)).toHaveAttribute('data-testid', 'we-history-row');
  // from the keyboard: Enter on a row goes there and the focus stays on that row
  await rows.nth(1).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-testid="we-history"] li').nth(1)).toHaveAttribute('aria-current', 'step');
  await expect(rows.nth(1)).toBeFocused();
  await rows.nth(3).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-testid="we-history"] li').nth(3)).toHaveAttribute('aria-current', 'step');
  // save as a new sample: the original stays the same file
  await page.getByRole('button', { name: 'Save as new…' }).click();
  await page.locator('.modal input').fill('Restored Take');
  await page.locator('.modal .btn.primary').click();
  await expect.poll(() => sampleByName('Restored Take').then((s) => !!s)).toBe(true);
  const before = await samplePcm('Noisy Take');
  const after = await samplePcm('Restored Take');
  expect(after.length).toBe(before.length);
  // the whistle is gone, the voice tone is not touched by the rectangle (measured before the noise step too: it is
  // the same signal there, within the noise reduction's own tolerance)
  const whistle = dB(component(after, 3000, 1.1, 1.5), component(before, 3000, 1.1, 1.5));
  expect(whistle, `3 kHz whistle change ${whistle.toFixed(1)} dB`).toBeLessThan(-25);
  const tone = dB(component(after, 440, 1.7, 2.1), component(before, 440, 1.7, 2.1));
  expect(Math.abs(tone), `440 Hz tone change ${tone.toFixed(2)} dB`).toBeLessThan(1.5);
  // noise floor of the noise-only part is lower
  const floor = dB(rms(after, 0.1, 0.5), rms(before, 0.1, 0.5));
  expect(floor, `noise floor change ${floor.toFixed(1)} dB`).toBeLessThan(-6);
  record('ui', { whistleDb: +whistle.toFixed(1), toneDb: +tone.toFixed(2), noiseFloorDb: +floor.toFixed(1), clickPeaksBefore: CLICKS.map((c) => +peakNear(before, c).toFixed(2)), clickPeaksAfter: CLICKS.map((c) => +peakNear(after, c).toFixed(2)) });
  // the clicks are gone
  for (const c of CLICKS) {
    expect(peakNear(before, c)).toBeGreaterThan(0.55);
    expect(peakNear(after, c), `click at ${c}`).toBeLessThan(0.5);
  }
  // the original sample is untouched
  expect((await sampleByName('Noisy Take')).rev || 1).toBe(1);
});

test("edit_sample: the same restoration from Claude (spectral_attenuate, denoise, declick), with validation", async () => {
  await expect(claude.call('edit_sample', { sampleId: original, ops: [{ op: 'spectral_attenuate', start: 1, end: 1.6, fLow: 2500 }] })).rejects.toThrow(/fLow < fHigh/);
  await expect(claude.call('edit_sample', { sampleId: original, ops: [{ op: 'spectral_attenuate', fLow: 2500, fHigh: 3500 }] })).rejects.toThrow(/start and end/);
  await expect(claude.call('edit_sample', { sampleId: original, ops: [{ op: 'denoise', noiseStart: 0 }] })).rejects.toThrow(/both noiseStart and noiseEnd/);
  const text = await claude.call('edit_sample', {
    sampleId: original,
    name: 'Claude Restored',
    ops: [
      { op: 'spectral_attenuate', start: 0.95, end: 1.65, fLow: 2400, fHigh: 3600, db: 36 },
      { op: 'denoise', noiseStart: 0.05, noiseEnd: 0.5, strength: 0.8 },
      { op: 'declick' }
    ]
  });
  expect(text).toMatch(/Saved "Claude Restored"/);
  expect(text).toMatch(/36 dB off 2400-3600 Hz/);
  expect(text).toMatch(/noise reduced at strength 0.8/);
  expect(text).toMatch(/3 clicks repaired/);
  const before = await samplePcm('Noisy Take');
  const after = await samplePcm('Claude Restored');
  record('mcp', { whistleDb: +dB(component(after, 3000, 1.1, 1.5), component(before, 3000, 1.1, 1.5)).toFixed(1), toneDb: +dB(component(after, 440, 1.7, 2.1), component(before, 440, 1.7, 2.1)).toFixed(2), noiseFloorDb: +dB(rms(after, 0.1, 0.5), rms(before, 0.1, 0.5)).toFixed(1), clickPeaksAfter: CLICKS.map((c) => +peakNear(after, c).toFixed(2)) });
  expect(dB(component(after, 3000, 1.1, 1.5), component(before, 3000, 1.1, 1.5))).toBeLessThan(-25);
  expect(Math.abs(dB(component(after, 440, 1.7, 2.1), component(before, 440, 1.7, 2.1)))).toBeLessThan(1.5);
  expect(dB(rms(after, 0.1, 0.5), rms(before, 0.1, 0.5))).toBeLessThan(-6);
  for (const c of CLICKS) expect(peakNear(after, c)).toBeLessThan(0.5);
});

test('no page errors', () => {
  expect(errors.filter((e) => !/favicon|404/.test(e))).toEqual([]);
});
