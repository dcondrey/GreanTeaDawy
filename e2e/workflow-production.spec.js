// The integrated production workflow in ONE project, every audio claim measured on real rendered buffers (the browser's
// offline renderer; the final check is the exported WAV). In order: a performance (voiced-like harmonic tone + clicks over a
// tonal accompaniment) is placed and a range selected in Fine mode; vocals/accompaniment are separated; the vocal passage is
// edited (split, trim, clip gain, Shift+E envelope dip), the accompaniment is crossfaded, an ad-lib moves with its envelope
// (Alt+E); a voice is converted and discarded, then converted and accepted; takes are comped, a click repaired with
// edit_sample, a Timeslice crossfade made; the whole chain is undone and redone, the page reloaded, a second browser context
// follows live, and Claude (MCP) and a script (REST) edit the same project; finally the export is compared with the arrangement.
//
// STUBS (labelled in the test names): (1) the vocal/accompaniment separation model is not installed on the test server, so
// the two stems are uploaded as separate samples and placed with the server's own planStemPlacement: this tests the studio's
// placement/undo/alignment, NOT separation quality; (2) the GPU worker (e2e/serve.mjs) answers voice-convert with the audio
// it was sent: this tests accept/discard/alignment/neighbour-safety, NOT conversion quality.
import { test, expect } from '@playwright/test';
import { decodeWav, envelopeDb } from '@greanteadawy/core';
import { planStemPlacement } from '../server/src/replacePlan.js';
import { ADMIN, connectMcp, makeWav, voiceWav, storeState, uploadSample, menuItem, RENDER_START } from './helpers.js';

test.describe.configure({ mode: 'serial', timeout: 120_000 });
test.use({ actionTimeout: 15_000 });

/** @type {import('@playwright/test').Page} */
let page;
let page2;
let ctx2;
let claude;
let projectId;
const errors = [];
const SR = 44100;
const TPS = 192; // ticks per second at 120 BPM (PPQ 96, a beat is 0.5 s)
const state = (fn, arg) => storeState(page, fn, arg);
const ids = {};
const stages = []; // { name, json, past } after each stage, for the undo/redo walk

// ---------- the synthetic performance (generated here, nothing downloaded; free of any copyright) ----------
function wav16(x) {
  const buf = Buffer.alloc(44 + x.length * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + x.length * 2, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 2, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(x.length * 2, 40);
  for (let i = 0; i < x.length; i++) buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, x[i])) * 32767), 44 + i * 2);
  return buf;
}
function performance() {
  const n = 6 * SR;
  const vocals = new Float32Array(n);
  const accomp = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    if (t >= 0.2 && t <= 5.8) {
      const env = Math.min(1, (t - 0.2) / 0.01, (5.8 - t) / 0.01);
      vocals[i] = 0.25 * env * (Math.sin(2 * Math.PI * 220 * t) + 0.5 * Math.sin(2 * Math.PI * 440 * t));
    }
    accomp[i] = 0.2 * Math.sin(2 * Math.PI * 150 * t);
  }
  const k = 5 * SR; // a click in the vocal at 5.0 s
  vocals[k] += 0.3; vocals[k + 1] -= 0.25;
  // what is uploaded is quantised to 16 bits; the stems and the mix are quantised separately
  const mix = vocals.map((v, i) => v + accomp[i]);
  return { mix: wav16(mix), vocals: wav16(vocals), accomp: wav16(accomp) };
}
function takeWav(freq, click) {
  const n = 4 * SR;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = 0.25 * Math.sin(2 * Math.PI * freq * (i / SR));
  if (click) { x[Math.round(1.2 * SR)] += 0.6; x[Math.round(1.2 * SR) + 1] -= 0.5; }
  return wav16(x);
}

// ---------- measurements on rendered buffers ----------
const at = (t) => Math.round((t + RENDER_START) * SR);
/** Amplitude of `f` Hz in a window centred on song time t (whole cycles: 4410 samples for 150/220/330, 4400 for 441/882). */
function amp(x, f, t) {
  const n = f === 441 || f === 882 ? 4400 : 4410;
  const a = at(t) - n / 2;
  let re = 0; let im = 0;
  for (let i = 0; i < n; i++) { const p = (2 * Math.PI * f * (a + i)) / SR; re += x[a + i] * Math.cos(p); im += x[a + i] * Math.sin(p); }
  return (2 * Math.hypot(re, im)) / n;
}
const rms = (x, t0, t1) => { let s = 0; const a = at(t0); const b = at(t1); for (let i = a; i < b; i++) s += x[i] * x[i]; return Math.sqrt(s / (b - a)); };
const peak = (x, t0, t1) => { let m = 0; for (let i = at(t0); i < at(t1); i++) m = Math.max(m, Math.abs(x[i])); return m; };
const maxDiff = (x, y, t0, t1) => { let m = 0; for (let i = at(t0); i < Math.min(at(t1), x.length, y.length); i++) m = Math.max(m, Math.abs(x[i] - y[i])); return m; };
function corr(x, y, t0, t1, lag = 0) {
  let sxy = 0; let sxx = 0; let syy = 0;
  for (let i = at(t0); i < at(t1); i++) { sxy += x[i + lag] * y[i]; sxx += x[i + lag] ** 2; syy += y[i] ** 2; }
  return sxy / Math.sqrt(sxx * syy);
}
const dB = (a, b) => 20 * Math.log10(a / b);

/** Render the open project (a clean master unless real) changed by edit(p) in the page; channel 0 and 1 as Float32Arrays. */
async function render(edit = () => {}, { real = false } = {}) {
  const r = await page.evaluate(async ([fn, clean]) => {
    const p = structuredClone(window.greanteadawy.store.getState().project);
    if (clean) { p.mixer[0].effects = []; p.mixer[0].volume = 1; p.mixer[0].pan = 0; }
    new Function('p', `(${fn})(p)`)(p);
    const { buffer } = await window.greanteadawy.render(p, { mode: 'song', encode: false, tail: 0.5 });
    const b64 = (x) => { const u8 = new Uint8Array(x.slice().buffer); let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
    return { L: b64(buffer.getChannelData(0)), R: b64(buffer.getChannelData(1)) };
  }, [edit.toString(), !real]);
  const dec = (s) => new Float32Array(new Uint8Array(Buffer.from(s, 'base64')).buffer);
  return { L: dec(r.L), R: dec(r.R) };
}

const canonJson = (p) => {
  const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
  const rest = { ...p };
  delete rest.rev;
  delete rest.updatedAt;
  return JSON.stringify(canon(rest));
};
const projectJson = (pg = page) => pg.evaluate((src) => new Function('p', `return (${src})(p)`)(window.greanteadawy.store.getState().project), canonJson.toString());
async function stage(name) { stages.push({ name, json: await projectJson(), past: await state((s) => s.past.length) }); }

const clipById = (id) => state((s, i) => s.project.playlist.clips.find((c) => c.id === i) || null, id);
const clipsOfSample = (sampleId) => state((s, i) => s.project.playlist.clips.filter((c) => c.refId === i).sort((a, b) => a.start - b.start), sampleId);
const clipLoc = (id) => page.locator(`.playlist-grid .clip[data-clip="${id}"]`);
const focusGrid = () => page.locator('.playlist-grid').evaluate((el) => el.focus({ preventScroll: true }));
async function selectClip(id) {
  const loc = clipLoc(id);
  await loc.scrollIntoViewIfNeeded();
  const b = await loc.boundingBox();
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  await expect(page.locator(`.playlist-grid .clip[data-clip="${id}"].sel`)).toHaveCount(1);
  await focusGrid();
}
const sampleByName = (name) => state((s, n) => s.samples.find((x) => x.name === n) || null, name);

test.beforeAll(async ({ browser, baseURL }) => {
  ctx2 = await browser.newContext();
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
  await claude.call('create_project', { name: 'E2E Production', bpm: 120, template: 'empty', key: 'C', scale: 'major' });
  await expect(page).toHaveTitle(/E2E Production/);
  projectId = await state((s) => s.project.id);
});
test.afterAll(async () => {
  await claude?.close();
  await ctx2?.close();
  await page?.close();
});

test('1 import a performance, place it, select a range in Fine mode; the arrangement renders as designed', async () => {
  const perf = performance();
  ids.perf = (await uploadSample(page, 'Performance', perf.mix)).id;
  ids.vocals = (await uploadSample(page, 'Lead vocals (stub stem)', perf.vocals)).id;
  ids.accomp = (await uploadSample(page, 'Lead accompaniment (stub stem)', perf.accomp)).id;
  ids.adlib = (await uploadSample(page, 'Ad-lib', makeWav({ seconds: 1, freq: 330, amp: 0.3, decay: 0, channels: 1 }))).id;
  ids.takeA = (await uploadSample(page, 'Take A', takeWav(441, true))).id;
  ids.takeB = (await uploadSample(page, 'Take B', takeWav(882, false))).id;
  ids.ben = (await uploadSample(page, 'Ben', voiceWav([{ hz: 330, dur: 3 }]))).id;
  await claude.call('add_audio_clip', { sampleId: ids.adlib, startBar: 4, track: 1 });
  await claude.call('add_audio_clip', { sampleId: ids.perf, startBar: 1, track: 2 });
  await claude.call('add_audio_clip', { sampleId: ids.takeA, startBar: 7, track: 3 });
  await claude.call('add_audio_clip', { sampleId: ids.takeB, startBar: 7, track: 4 });
  await expect.poll(() => state((s) => s.project.playlist.clips.length)).toBe(4);
  ids.perfClip = (await clipsOfSample(ids.perf))[0].id;
  ids.adlibClip = (await clipsOfSample(ids.adlib))[0].id;
  ids.takeAClip = (await clipsOfSample(ids.takeA))[0].id;
  ids.takeBClip = (await clipsOfSample(ids.takeB))[0].id;

  // navigation: Fine mode on, a Timeslice range dragged over the performance, the readout is in min:sec.ms
  await page.evaluate(() => window.greanteadawy.store.getState().openWindow('playlist'));
  const grid = page.locator('.playlist-grid');
  await expect(grid).toBeVisible();
  await clipLoc(ids.perfClip).scrollIntoViewIfNeeded();
  const fine = page.getByRole('button', { name: 'Fine time' });
  await fine.click();
  await expect(fine).toHaveAttribute('aria-pressed', 'true');
  const g = await grid.boundingBox();
  const cb = await clipLoc(ids.perfClip).boundingBox();
  const ppt = (cb.width + 1) / (6 * TPS);
  await focusGrid();
  await page.keyboard.press('w');
  await expect(page.locator('.tbtn.active[title^="Timeslice"]')).toHaveCount(1);
  const y = cb.y + cb.height / 2;
  await page.mouse.move(g.x + 100 * ppt, y);
  await page.mouse.down();
  await page.mouse.move(g.x + 500.5 * ppt, y, { steps: 6 });
  await page.mouse.up();
  await expect(page.locator('.pl-slice')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.locator('.pl-slice')).toHaveCount(0);
  await page.keyboard.press('w'); // back to Draw
  await fine.click();
  await expect(fine).toHaveAttribute('aria-pressed', 'false');

  // the design, measured: the performance's vocal (220 Hz) and accompaniment (150 Hz) at known times, silence elsewhere
  const ref = await render();
  ids.refA220 = amp(ref.L, 220, 2.5);
  ids.refA150 = amp(ref.L, 150, 2.5);
  expect(ids.refA220).toBeGreaterThan(0.1);
  expect(ids.refA150).toBeGreaterThan(0.05);
  expect(amp(ref.L, 220, 0.1)).toBeLessThan(0.01); // the singer starts at 0.2 s
  expect(rms(ref.L, 9.2, 11.8)).toBeLessThan(1e-4); // silent between the ad-lib and the takes
  expect(amp(ref.L, 330, 6.5)).toBeGreaterThan(0.05); // the ad-lib at bar 4
  expect(amp(ref.L, 441, 13)).toBeGreaterThan(0.05);
  expect(amp(ref.L, 882, 13)).toBeGreaterThan(0.05);
  expect(peak(ref.L, 13.1, 13.3)).toBeGreaterThan(0.7); // Take A's click at 1.2 s into the take
  ids.ref0 = ref;
  await stage('placed');
});

test('2 separate vocals (STUB stems): aligned on two new tracks, source muted, one undo step; the real tool says the model is missing', async () => {
  await expect(claude.call('separate_vocals', { sampleId: ids.perf })).rejects.toThrow(/Missing speech model|sherpa-onnx|model/i);
  const before = await state((s) => ({ past: s.past.length, tracks: s.project.playlist.tracks.length }));
  const project = await state((s) => s.project);
  const planned = planStemPlacement({ project, clipId: ids.perfClip, jobId: 'e2e-stub', stems: { vocals: ids.vocals, accompaniment: ids.accomp } });
  expect(planned.already).toBe(false);
  await state((s, ops) => s.dispatch(ops), planned.ops);
  ids.vClip = planned.clipIds.vocals;
  ids.aClip = planned.clipIds.accompaniment;
  await expect.poll(() => state((s) => s.past.length)).toBe(before.past + 1); // one undo step
  const [src, v, a] = await Promise.all([clipById(ids.perfClip), clipById(ids.vClip), clipById(ids.aClip)]);
  expect(src.mute).toBe(true);
  for (const stem of [v, a]) {
    expect([stem.start, stem.offset, stem.length]).toEqual([src.start, src.offset, src.length]); // aligned to the source
    expect(stem.mute).toBe(false);
  }
  expect([v.track, a.track]).toEqual([before.tracks, before.tracks + 1]);
  // measured: the two stems together sound like the performance did (16-bit rounding only), the muted source adds nothing
  const now = await render();
  expect(maxDiff(now.L, ids.ref0.L, 0, 6)).toBeLessThan(1e-3);
  expect(corr(now.L, ids.ref0.L, 0.5, 5.5)).toBeGreaterThan(0.9999);
  const sourceOnly = await render((p) => { p.playlist.clips = p.playlist.clips.filter((c) => !c.id.startsWith('vs-')); });
  expect(amp(sourceOnly.L, 220, 2.5)).toBeLessThan(1e-4); // source muted: with the stems gone nothing of the performance plays
  const vocalsOnly = await render((p) => { p.playlist.clips = p.playlist.clips.filter((c) => /^vs-.*-v$/.test(c.id)); });
  expect(amp(vocalsOnly.L, 220, 2.5)).toBeCloseTo(ids.refA220, 2);
  expect(amp(vocalsOnly.L, 150, 2.5)).toBeLessThan(1e-3); // the vocals track carries none of the accompaniment
  await stage('separated');
  // undo restores the unseparated song in one step, redo separates again
  await state((s) => s.undo());
  expect((await clipById(ids.perfClip)).mute).toBe(false);
  expect(await clipById(ids.vClip)).toBeNull();
  await state((s) => s.redo());
  expect((await clipById(ids.perfClip)).mute).toBe(true);
  expect(await clipById(ids.vClip)).not.toBeNull();
});

test('3 edit the vocal: split, trim, clip gain, Shift+E envelope dip; crossfade the accompaniment; Alt+E moves the ad-lib with its envelope', async () => {
  const v = await clipById(ids.vClip);
  const a = await clipById(ids.aClip);
  // split at 4 s and trim 0.5 s off the second piece's end: two ops batches
  ids.v2 = 'prod-v2';
  await state((s, [vc, id]) => s.dispatch([
    { type: 'clip/update', clips: [{ id: vc.id, length: 768 }] },
    { type: 'clip/add', clips: [{ ...vc, id, start: vc.start + 768, offset: vc.offset + 768, length: vc.length - 768 }] }
  ]), [v, ids.v2]);
  await state((s, id) => { const c = s.project.playlist.clips.find((x) => x.id === id); s.dispatch([{ type: 'clip/update', clips: [{ id, length: c.length - 96 }] }]); }, ids.v2);
  const v2 = await clipById(ids.v2);
  expect([v2.start, v2.length, v2.offset]).toEqual([768, 288, 768]);
  // clip gain through the keyboard: Alt+ArrowDown x6 = -6 dB, shown on the clip
  await selectClip(ids.v2);
  for (let i = 0; i < 6; i++) await page.keyboard.press('Alt+ArrowDown');
  await expect.poll(() => state((s, id) => Math.round(20 * Math.log10(s.project.playlist.clips.find((c) => c.id === id).gain) * 10) / 10, ids.v2)).toBe(-6);
  await expect(page.locator(`[data-gain="${ids.v2}"]`)).toHaveText('-6 dB');
  // Shift+E: points at the clip's edges; the two inner ones are selected: 6 x ArrowDown = a 6 dB dip on top of the gain
  await page.keyboard.press('Shift+E');
  const vTrack = v.track;
  const points = () => state((s, t) => s.project.playlist.tracks[t].envelopes?.volume, vTrack);
  await expect.poll(async () => (await points())?.length).toBe(4);
  for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowDown');
  const pts = await points();
  expect(pts.map((p) => p.t)).toEqual([756, 768, 1056, 1068]);
  const dipDb = envelopeDb(pts[1].v) - envelopeDb(pts[0].v);
  expect(dipDb).toBeCloseTo(-6, 0);

  // accompaniment: split at 4 s with a 0.5 s same-recording crossfade (linear shape: constant level)
  await state((s, [ac, id]) => s.dispatch([
    { type: 'clip/update', clips: [{ id: ac.id, length: 768 + 48, fadeOut: 96, fadeOutShape: 'linear' }] },
    { type: 'clip/add', clips: [{ ...ac, id, start: 720, offset: ac.offset + 720, length: ac.length - 720, fadeIn: 96, fadeInShape: 'linear' }] }
  ]), [a, 'prod-a2']);

  // Alt+E: the ad-lib's envelope points follow it when it moves a bar later
  const dip = [{ t: 1160, v: 0.9 }, { t: 1248, v: 0.5 }, { t: 1336, v: 0.9 }];
  await state((s, p) => s.dispatch([{ type: 'track/update', index: 0, patch: { envelopes: { volume: p } } }]), dip);
  await page.getByRole('button', { name: 'Show envelopes of Track 1', exact: true }).click();
  const grid = page.locator('.playlist-grid');
  await grid.evaluate((el) => { el.focus({ preventScroll: true }); el.parentElement?.scrollTo?.(0, 0); });
  const lc = clipLoc(ids.adlibClip);
  await lc.scrollIntoViewIfNeeded();
  const button = page.getByRole('button', { name: 'Move envelope points with clips' });
  await page.keyboard.press('Alt+e');
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  const ppt = ((await lc.boundingBox()).width + 1) / TPS;
  const b = await lc.boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2 + 384 * ppt, b.y + b.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await clipById(ids.adlibClip)).start).toBe(1152 + 384);
  expect(await state((s) => s.project.playlist.tracks[0].envelopes.volume)).toEqual(dip.map(({ t, v }) => ({ t: t + 384, v })));
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: 'Hide envelopes of Track 1', exact: true }).click();

  // measured against the first render: tolerances declared up front: untouched passages within 0.3 dB, the dip -12 dB +-1,
  // the trimmed tail silent, the accompaniment within 3% through the crossfade, the ad-lib dips and has left its old place
  const now = await render();
  const ref = ids.ref0;
  expect(Math.abs(dB(amp(now.L, 220, 2.5), amp(ref.L, 220, 2.5)))).toBeLessThan(0.3);
  expect(dB(amp(now.L, 220, 4.7), amp(ref.L, 220, 4.7))).toBeGreaterThan(-13);
  expect(dB(amp(now.L, 220, 4.7), amp(ref.L, 220, 4.7))).toBeLessThan(-11);
  expect(amp(now.L, 220, 5.8)).toBeLessThan(0.02 * ids.refA220); // the trimmed tail
  for (const t of [3.6, 3.8, 3.9, 4.0, 4.1, 4.2, 4.4, 5.5]) expect(amp(now.L, 150, t) / ids.refA150).toBeCloseTo(1, 1);
  expect(Math.abs(amp(now.L, 150, 4.0) / ids.refA150 - 1)).toBeLessThan(0.03); // mid-crossfade: no dip, no bump
  expect(amp(now.L, 330, 6.5)).toBeLessThan(1e-3); // moved away
  // the envelope is linear in dB between points and holds before/after: expected gain = its mean over each measuring window
  const moved = await state((s) => s.project.playlist.tracks[0].envelopes.volume);
  const envDb = (tk) => { if (tk <= moved[0].t) return envelopeDb(moved[0].v); for (let i = 1; i < moved.length; i++) if (tk <= moved[i].t) return envelopeDb(moved[i - 1].v) + (envelopeDb(moved[i].v) - envelopeDb(moved[i - 1].v)) * ((tk - moved[i - 1].t) / (moved[i].t - moved[i - 1].t)); return envelopeDb(moved[moved.length - 1].v); };
  const meanGain = (t) => { let sum = 0; for (let k = -50; k <= 50; k++) sum += 10 ** (envDb((t + k * 0.001) * TPS) / 20); return sum / 101; };
  expect(dB(amp(now.L, 330, 8.5) / meanGain(8.5), amp(now.L, 330, 8.1) / meanGain(8.1))).toBeCloseTo(0, 0); // same tone, level follows the curve
  expect(dB(amp(now.L, 330, 8.5), amp(now.L, 330, 8.1))).toBeLessThan(-10); // and it really dips
  // no discontinuity at the vocal split (the same recording continues across 4 s)
  expect(peak(now.L, 3.95, 4.05)).toBeLessThan(ref.L.reduce((m, x, i) => (i >= at(3.9) && i < at(4.1) ? Math.max(m, Math.abs(x)) : m), 0) * 1.05);
  await stage('edited');
});

test('4 convert voice (STUB worker): Discard leaves the project and the render untouched; Accept replaces one passage, one undo step, neighbours identical', async () => {
  await page.getByRole('tab', { name: 'Samples' }).click();
  const openVoice = async () => {
    await page.locator('.br-item.sample', { has: page.locator('.br-name', { hasText: /^Lead vocals \(stub stem\)$/ }) }).getByRole('button', { name: 'More actions for Lead vocals (stub stem)' }).click();
    await menuItem(page, 'Change voice…');
    const voice = page.locator('[data-window="speakers"]').getByRole('region', { name: 'Change a voice' });
    await voice.getByLabel('From', { exact: true }).fill('1');
    await voice.getByLabel('To', { exact: true }).fill('1.8');
    await voice.getByLabel('In the voice of').selectOption(ids.ben);
    await voice.getByLabel('Replace in').selectOption(ids.vClip);
    await voice.getByRole('button', { name: 'Convert' }).click();
    return voice;
  };
  const pre = await render();
  const jsonBefore = await projectJson();
  const samplesBefore = await state((s) => s.samples.length);

  // Discard: the converted sample goes, the song is the same project and the same audio, bit for bit
  let voice = await openVoice();
  let take = voice.locator('.rec-take').first();
  await expect(take).toContainText('(as Ben)');
  await expect(take.getByRole('button', { name: 'Accept' })).toBeVisible();
  await take.getByRole('button', { name: 'Discard' }).click();
  await expect(take).toContainText('Discarded');
  await expect.poll(() => state((s) => s.samples.length)).toBe(samplesBefore);
  expect(await projectJson()).toBe(jsonBefore);
  const afterDiscard = await render();
  expect(maxDiff(afterDiscard.L, pre.L, 0, 16)).toBe(0);

  // Accept
  const past = await state((s) => s.past.length);
  const countBefore = (await clipsOfSample(ids.vocals)).length;
  voice = await openVoice();
  take = voice.locator('.rec-take').filter({ has: page.getByRole('button', { name: 'Accept' }) }).first();
  await expect(take).toContainText('(as Ben)');
  await take.getByRole('button', { name: 'Accept' }).click();
  await expect.poll(async () => (await clipsOfSample(ids.vocals)).length).toBe(countBefore + 1);
  expect(await state((s) => s.past.length)).toBe(past + 1);
  const made = await state((s) => s.samples.find((x) => /\(as Ben\)/.test(x.name) && x.provenance?.kind === 'voice-conversion'));
  const [conv] = await clipsOfSample(made.id);
  const pieces = (await state((s, id) => s.project.playlist.clips.filter((c) => c.track === s.project.playlist.clips.find((x) => x.id === id).track).sort((a, b) => a.start - b.start), conv.id));
  const k = pieces.findIndex((c) => c.id === conv.id);
  const left = pieces[k - 1];
  const right = pieces[k + 1];
  expect(left.refId).toBe(ids.vocals);
  expect(right.refId).toBe(ids.vocals);
  const lo = conv.start / TPS - conv.fadeIn / TPS; // the audio may differ only inside the passage plus its crossfades
  const hi = (conv.start + conv.length) / TPS + conv.fadeOut / TPS;
  expect(conv.start / TPS).toBeGreaterThan(0.9);
  expect((conv.start + conv.length) / TPS).toBeLessThan(2);
  const post = await render();
  // before the passage: bit-identical. After it: the right-hand piece starts between two samples (its start is a fractional
  // tick) and Web Audio rounds a source's start to a whole frame while the buffer offset stays exact, so it may sit up to
  // half a sample off: bounded by half a sample of the loudest slope (0.375 * 2*pi*440/44100 / 2 ~ 0.01)
  expect(maxDiff(post.L, pre.L, 0, lo - 0.005)).toBe(0);
  const after = maxDiff(post.L, pre.L, hi + 0.005, 16);
  expect(after).toBeLessThan(0.01);
  ids.subSample = after;
  // the replacement is audible, aligned (stub = same audio: the replaced window correlates with the original) and in time
  expect(amp(post.L, 220, 1.4)).toBeGreaterThan(0.5 * ids.refA220);
  expect(corr(post.L, pre.L, 1.1, 1.7)).toBeGreaterThan(0.99);
  expect(amp(post.L, 150, 1.4) / ids.refA150).toBeCloseTo(1, 1); // the accompaniment, another track, is untouched
  // undo is one step and restores the clips; redo puts the replacement back
  await state((s) => s.undo());
  expect((await clipsOfSample(ids.vocals)).length).toBe(countBefore);
  expect(await projectJson()).toBe(jsonBefore);
  await state((s) => s.redo());
  expect((await clipsOfSample(made.id)).length).toBe(1);
  await stage('voice replaced');
});

test('5 comp two takes, repair a click with edit_sample, Timeslice crossfade, export the mix', async () => {
  // take A (track 3) 12-14 s, take B (track 4) 14-16 s, a 0.5 s crossfade; takes muted so only the master track plays
  expect(await claude.call('comp_takes', { regions: [{ track: 3, bar: 7 }, { track: 4, seconds: 14 }], untilBar: 9, crossfadeMs: 500 })).toMatch(/master track/);
  await claude.call('update_track', { track: 3, mute: true });
  await claude.call('update_track', { track: 4, mute: true });
  await expect.poll(() => state((s) => s.project.playlist.clips.filter((c) => c.kind === 'section').length)).toBe(2);
  const comped = await render();
  expect(amp(comped.L, 441, 12.6)).toBeGreaterThan(0.15);
  expect(amp(comped.L, 882, 12.6)).toBeLessThan(0.01);
  expect(amp(comped.L, 882, 15.5)).toBeGreaterThan(0.15);
  const before = peak(comped.L, 13.1, 13.3);
  expect(before).toBeGreaterThan(0.7); // the click is in the comp
  // declick through Claude: a NEW sample, measured on the saved file, then take A's clip plays it
  const text = await claude.call('edit_sample', { sampleId: ids.takeA, name: 'Take A declicked', ops: [{ op: 'declick', start: 0.8, end: 1.6 }] });
  expect(text).toMatch(/Saved "Take A declicked"/);
  expect(text).toMatch(/1 click/);
  const fixed = await sampleByName('Take A declicked');
  const pcm = decodeWav(await (await page.request.get(`/api/samples/${fixed.id}/file?v=${fixed.rev || 1}`)).body()).channels[0];
  let maxNear = 0;
  for (let i = Math.round(1.2 * SR) - 20; i < Math.round(1.2 * SR) + 20; i++) maxNear = Math.max(maxNear, Math.abs(pcm[i]));
  expect(maxNear).toBeLessThan(0.4);
  await state((s, [id, ref]) => s.dispatch([{ type: 'clip/update', clips: [{ id, refId: ref }] }]), [ids.takeAClip, fixed.id]);
  const repaired = await render();
  expect(peak(repaired.L, 13.1, 13.3)).toBeLessThan(0.4);
  expect(amp(repaired.L, 441, 12.6) / amp(comped.L, 441, 12.6)).toBeCloseTo(1, 1); // the tone itself is kept

  // Timeslice across the transition (13.5-14.5 s): F crossfades across exactly it
  const master = await state((s) => s.project.playlist.tracks.findIndex((t) => t.comp));
  const grid = page.locator('.playlist-grid');
  await page.evaluate(() => window.greanteadawy.store.getState().openWindow('playlist'));
  const head = page.locator('.pl-track-head').nth(master);
  await head.scrollIntoViewIfNeeded();
  const hb = await head.boundingBox();
  const g = await grid.boundingBox();
  const cb = await clipLoc(ids.takeAClip).boundingBox();
  const ppt = (cb.width + 1) / (4 * TPS);
  const x = (tick) => g.x + tick * ppt;
  await grid.evaluate((el) => el.focus({ preventScroll: true }));
  await page.keyboard.press('w');
  await page.mouse.move(x(2592), hb.y + hb.height / 2);
  await page.mouse.down();
  await page.mouse.move(x(2784), hb.y + hb.height / 2, { steps: 6 });
  await page.mouse.up();
  await page.keyboard.press('f');
  const secs = () => state((s) => s.project.playlist.clips.filter((c) => c.kind === 'section').sort((p, q) => p.start - q.start).map((c) => [c.start, c.start + c.length, c.fadeIn, c.fadeOut]));
  await expect.poll(async () => { const [a, b] = await secs(); return [a[1], b[0], a[3], b[2]]; }).toEqual([2784, 2592, 192, 192]);
  await page.keyboard.press('Escape');
  await page.keyboard.press('w');
  const xf = await render();
  const ref441 = amp(xf.L, 441, 12.6);
  // equal power at the middle of the crossfade (log shape between different takes): each at -3 dB
  expect(amp(xf.L, 441, 14.0) / ref441).toBeCloseTo(Math.SQRT1_2, 1);
  expect(amp(xf.L, 882, 14.0) / ref441).toBeCloseTo(Math.SQRT1_2, 1);
  expect(amp(xf.L, 441, 13.0) / ref441).toBeCloseTo(1, 1);
  expect(amp(xf.L, 882, 15.2) / ref441).toBeCloseTo(1, 1);
  await stage('comped');
});

test('6a undo and redo the whole chain back and forth: every stage returns exactly', async () => {
  expect(stages.length).toBeGreaterThanOrEqual(5);
  const last = stages[stages.length - 1];
  expect(await projectJson()).toBe(last.json);
  // back, stage by stage
  for (let k = stages.length - 2; k >= 0; k--) {
    await state((s, target) => { const st = () => window.greanteadawy.store.getState(); while (st().past.length > target) st().undo(); }, stages[k].past);
    expect(await state((s) => s.past.length), `past at ${stages[k].name}`).toBe(stages[k].past);
    expect(await projectJson(), `project at ${stages[k].name}`).toBe(stages[k].json);
  }
  // the very first stage is the performance placed and nothing else: the clips of the first render
  expect(await state((s) => s.project.playlist.clips.length)).toBe(4);
  const start = await render();
  expect(maxDiff(start.L, ids.ref0.L, 0, 16)).toBe(0); // deterministic replay: the same project renders the same samples
  // forward again
  for (let k = 1; k < stages.length; k++) {
    await state((s, target) => { const st = () => window.greanteadawy.store.getState(); while (st().past.length < target) { const n = st().past.length; st().redo(); if (st().past.length === n) break; } }, stages[k].past);
    expect(await projectJson(), `redo to ${stages[k].name}`).toBe(stages[k].json);
  }
  await expect.poll(async () => canonJson((await (await page.request.get(`/api/projects/${projectId}`)).json()))).toBe(last.json); // the server holds it
});

test('6b reload: the project is the same; a second browser context opens it and follows live edits both ways', async () => {
  const before = await projectJson();
  await page.reload();
  await expect(page.locator('.toolbar')).toBeVisible();
  await expect(page).toHaveTitle(/E2E Production/);
  expect(await projectJson()).toBe(before);

  page2 = await ctx2.newPage();
  page2.on('pageerror', (e) => errors.push(`page2: ${e.message}`));
  await page2.goto('/');
  await page2.request.post('/api/auth/login', { data: { username: ADMIN.username, password: ADMIN.password } });
  await page2.goto('/');
  await expect(page2.locator('.toolbar')).toBeVisible();
  await expect(page2).toHaveTitle(/E2E Production/);
  expect(await projectJson(page2)).toBe(before);
  // an edit in the first context shows up in the second, and back
  await state((s) => s.dispatch([{ type: 'track/update', index: 5, patch: { name: 'Context One' } }]));
  await expect.poll(() => page2.evaluate(() => window.greanteadawy.store.getState().project.playlist.tracks[5].name)).toBe('Context One');
  await page2.evaluate(() => window.greanteadawy.store.getState().dispatch([{ type: 'track/update', index: 6, patch: { name: 'Context Two' } }]));
  await expect.poll(() => state((s) => s.project.playlist.tracks[6].name)).toBe('Context Two');
  expect(await projectJson(page2)).toBe(await projectJson());
});

test('6c Claude (MCP) edits and a REST edit agree with the UI; tools are discoverable and validated', async () => {
  const { tools } = await claude.client.listTools();
  const names = tools.map((t) => t.name);
  for (const n of ['separate_vocals', 'convert_voice', 'comp_takes', 'edit_sample', 'update_clips', 'update_track', 'set_markers', 'render_mix', 'speech_status']) expect(names).toContain(n);
  const schema = tools.find((t) => t.name === 'update_track').inputSchema;
  expect(schema.required).toContain('track');
  // schema validation: a bad call changes nothing
  const snapshot = await projectJson();
  await expect(claude.call('update_track', { track: 0, name: 'x' })).rejects.toThrow();
  await expect(claude.call('update_clips', { clips: [{ clipId: 'no-such-clip', mute: true }] })).rejects.toThrow(/Unknown clip/);
  expect(await projectJson()).toBe(snapshot);

  // two MCP edits
  await claude.call('update_track', { track: 8, name: 'Claude Bus' });
  await claude.call('set_markers', { add: [{ bar: 7, name: 'Comped Hook' }] });
  await expect.poll(() => state((s) => s.project.playlist.tracks[7].name)).toBe('Claude Bus');
  await expect.poll(() => state((s) => s.project.markers.map((m) => m.name))).toContain('Comped Hook');
  await expect(page.locator('.pl-track-head', { hasText: 'Claude Bus' })).toHaveCount(1);
  // one REST edit with the session cookie: a clip gain of -3 dB on the ad-lib
  const gain = 10 ** (-3 / 20);
  const r = await page.request.post(`/api/projects/${projectId}/ops`, { data: { ops: [{ type: 'clip/update', clips: [{ id: ids.adlibClip, gain }] }], source: 'api' } });
  expect(r.status()).toBe(200);
  await expect.poll(() => state((s, id) => s.project.playlist.clips.find((c) => c.id === id).gain, ids.adlibClip)).toBeCloseTo(gain, 5);
  await expect(page.locator(`[data-gain="${ids.adlibClip}"]`)).toHaveText('-3 dB');
  // an invalid REST op is refused and changes nothing
  const bad = await page.request.post(`/api/projects/${projectId}/ops`, { data: { ops: [{ type: 'clip/update', clips: [{ id: 'nope', mute: true }] }] } });
  expect(bad.status()).toBeGreaterThanOrEqual(400);
  // the second context sees every one of them; the project JSON agrees everywhere, server included
  await expect.poll(async () => (await projectJson(page2))).toBe(await projectJson());
  expect(canonJson(await (await page.request.get(`/api/projects/${projectId}`)).json())).toBe(await projectJson());
  const summary = await claude.call('get_project'); // Claude's view of the project agrees with the UI: the REST gain and the MCP marker
  expect(summary).toContain('Comped Hook @ bar 7');
  expect(summary).toMatch(/Track 1: audio:\S+ \(-3 dB\) at bar 5/);
});

test('7 export the mix and compare it with the arrangement', async () => {
  const text = await claude.call('render_mix', { save: true, stems: false });
  const url = text.match(/\/api\/exports\/[^\s)\]"']+/)?.[0];
  expect(url).toBeTruthy();
  const exported = decodeWav(await (await page.request.get(url)).body());
  const x = exported.channels[0];
  const sr = exported.sampleRate;
  expect(sr).toBe(SR);
  // the exported file is the same project as the in-page render with the real master (limiter and all)
  const real = await render(() => {}, { real: true });
  let best = { lag: 0, c: -1 };
  for (let lag = -2000; lag <= 2000; lag += 1) {
    let sxy = 0; let sxx = 0; let syy = 0;
    for (let i = at(0.5); i < at(0.5) + 20000; i++) { sxy += x[i + lag] * real.L[i]; sxx += x[i + lag] ** 2; syy += real.L[i] ** 2; }
    const c = sxy / Math.sqrt(sxx * syy);
    if (c > best.c) best = { lag, c };
  }
  expect(best.c).toBeGreaterThan(0.999);
  const e = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) e[i] = x[i - best.lag] ?? 0;
  expect(corr(e, real.L, 0.3, 15.5)).toBeGreaterThan(0.999);
  // against the expected arrangement at known regions (levels relative to the vocal at 2.5 s)
  const v = amp(e, 220, 2.5);
  const level = (f, t) => amp(e, f, t) / v;
  expect(level(150, 2.5) / (ids.refA150 / ids.refA220)).toBeCloseTo(1, 1); // the accompaniment keeps its balance to the vocal
  expect(dB(amp(e, 220, 4.7), v)).toBeLessThan(-11); // the dipped, attenuated passage
  expect(amp(e, 220, 5.8)).toBeLessThan(0.05 * v); // trimmed tail
  expect(amp(e, 330, 6.5)).toBeLessThan(0.01 * v); // the ad-lib moved from bar 4...
  expect(amp(e, 330, 8.1)).toBeGreaterThan(0.2 * v); // ...to bar 5
  expect(rms(e, 9.3, 11.8)).toBeLessThan(0.001); // silence between
  expect(amp(e, 441, 12.6) / v).toBeGreaterThan(0.2); // take A
  expect(peak(e, 13.1, 13.3)).toBeLessThan(0.4); // clicks repaired in the exported file too
  expect(amp(e, 882, 15.5) / v).toBeGreaterThan(0.2); // take B
  expect(amp(e, 882, 12.6) / v).toBeLessThan(0.02); // not before its section
});

test('8 wave editor opened from a clip: "Save as new for this clip only" re-points that clip alone, in one undo step', async () => {
  const sameSample = (await clipsOfSample(ids.adlib)).length;
  expect(sameSample).toBeGreaterThanOrEqual(1);
  const clipId = ids.adlibClip;
  await claude.call('set_markers', { clear: true }); // the marker button sits over the clip where the sticky ruler overlaps
  await expect.poll(() => state((s) => s.project.markers.length)).toBe(0);
  await page.locator('.playlist-grid').evaluate((el) => { for (let n = el; n; n = n.parentElement) n.scrollTop = 0; });
  await clipLoc(clipId).scrollIntoViewIfNeeded();
  const cbox = await clipLoc(clipId).boundingBox();
  await page.mouse.click(cbox.x + cbox.width / 2, cbox.y + cbox.height / 2, { button: 'right' }); // the grid takes the pointer, not the clip element
  await menuItem(page, 'Edit in wave editor');
  const ed = page.getByTestId('wave-editor');
  await expect(ed).toBeVisible();
  const saveClip = ed.getByRole('button', { name: 'Save as new for this clip only…' });
  await expect(saveClip).toBeVisible();
  const others = await state((s, id) => s.project.playlist.clips.filter((c) => c.id !== id).map((c) => [c.id, c.refId]), clipId);
  const past = await state((s) => s.past.length);
  await saveClip.click();
  await page.locator('.modal input').fill('Ad-lib for this clip');
  await page.locator('.modal .btn.primary').click();
  const made = await expect.poll(() => sampleByName('Ad-lib for this clip')).not.toBeNull().then(() => sampleByName('Ad-lib for this clip'));
  await expect.poll(async () => (await clipById(clipId)).refId).toBe(made.id);
  expect(await state((s, id) => s.project.playlist.clips.filter((c) => c.id !== id).map((c) => [c.id, c.refId]), clipId)).toEqual(others); // every other clip keeps its sample
  expect(await state((s) => s.past.length)).toBe(past + 1);
  await state((s) => s.undo());
  expect((await clipById(clipId)).refId).toBe(ids.adlib);
  await page.locator('[data-window="waveEditor"] .wbtn.close').click();
});

test('no uncaught errors in either browser', async () => {
  expect(errors.filter((m) => !/favicon|Failed to load resource/.test(m))).toEqual([]);
});
