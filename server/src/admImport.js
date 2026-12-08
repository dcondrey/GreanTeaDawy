// Import a BW64/ADM file (e.g. from the Unity ADM recorder): every track becomes a mono sample in a new folder, an audio
// clip on its own playlist track and a mixer insert; object tracks are 3D objects with position automation.
import { readWav, splitWavChannels, parseAdm, admImportOps } from '@greanteadawy/core';
import { httpError } from './errors.js';

const MAX_AXML_BYTES = 16 * 1024 * 1024;

/** Parse the file and plan the ops, without touching anything: throws on anything that can't be imported. */
export function planAdmImport(buffer) {
  let wav;
  try { wav = readWav(buffer); splitWavChannels(buffer, []); /* rejects encodings the split can't copy */ } catch (e) { throw httpError(400, e.message); }
  const { axml, chna } = wav.chunks;
  if (!axml || !chna) throw httpError(400, 'Not an ADM file: the WAV has no axml/chna chunks');
  if (axml.length > MAX_AXML_BYTES) throw httpError(400, 'ADM metadata is too large');
  // the chunk may be padded with NULs: drop them as bytes (/\0+$/ on the text is quadratic in a long run of them)
  let end = axml.length;
  while (end > 0 && axml[end - 1] === 0) end--;
  let adm;
  try { adm = parseAdm(new TextDecoder().decode(axml.subarray(0, end)), chna); } catch (e) { throw httpError(400, e.message); }
  const { channels, sampleRate, bitsPerSample } = wav.fmt;
  adm.tracks = adm.tracks.filter((t) => t.channel < channels);
  const seconds = Math.floor(wav.data.size / (channels * (bitsPerSample / 8))) / sampleRate;
  return { adm, seconds };
}

export async function importAdm({ buffer, name, store, samples, projectId, userId, startBar = 1 }) {
  const project = await store.getOwned(projectId, userId);
  const { adm, seconds } = planAdmImport(buffer);
  const dry = Object.fromEntries(adm.tracks.map((t) => [t.channel, { id: 'x', seconds }]));
  try { admImportOps(project, adm, dry, { startBar }); } catch (e) { throw httpError(400, e.message); }
  const base = (adm.title || String(name || 'ADM import').replace(/\.\w+$/, '')).slice(0, 60);
  const folder = await samples.addFolder(userId, `ADM ${base}`, { unique: true }).catch(() => null);
  const made = {};
  const created = [];
  try {
    for (const t of adm.tracks) {
      // one channel at a time, so the copies never add up to a second file in memory
      const [mono] = splitWavChannels(buffer, [t.channel]);
      const s = await samples.add({ buffer: Buffer.from(mono.buffer, mono.byteOffset, mono.byteLength), originalName: `${t.name}.wav`, mime: 'audio/wav', ownerId: userId, folderId: folder?.id ?? null, name: t.name });
      created.push(s.id);
      made[t.channel] = { id: s.id, seconds: s.duration || seconds };
    }
    // plan again against the project as it is now: it may have changed while the samples were being made
    await store.applyOps(projectId, admImportOps(await store.getOwned(projectId, userId), adm, made, { startBar }), { source: 'mcp', userId, undoable: true });
  } catch (e) {
    await samples.removeMany(created, userId).catch(() => {});
    if (folder) await samples.removeFolder(folder.id, userId).catch(() => {});
    throw e;
  }
  const objects = adm.tracks.filter((t) => t.kind === 'object').length;
  return { objects, beds: adm.tracks.length - objects, skipped: adm.skipped, seconds, folder: folder?.name ?? null };
}
