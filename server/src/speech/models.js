// Optional speech models (diarization, forced alignment, vocal separation): a pinned registry and a downloader that
// verifies size and SHA-256 before anything is unpacked. Weights are never bundled; they are fetched on request into
// <dataDir>/models/<id>/ and every file is only ever read from there.
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { httpError } from '../errors.js';

const execFileP = promisify(execFile);
const RELEASES = 'https://github.com/k2-fsa/sherpa-onnx/releases/download';

/**
 * `files` are paths inside the installed folder; `archive` models are unpacked with the system `tar` (bzip2).
 * Licences: the model weights are only downloaded for the user who asks, never redistributed with this project.
 */
export const SPEECH_MODELS = {
  segmentation: {
    label: 'pyannote segmentation 3.0 (speaker activity and overlap)',
    license: 'MIT', source: 'https://huggingface.co/pyannote/segmentation-3.0',
    url: `${RELEASES}/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2`,
    bytes: 6958444, sha256: '24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488',
    archive: true, files: { model: 'sherpa-onnx-pyannote-segmentation-3-0/model.onnx' }
  },
  embedding: {
    label: 'WeSpeaker ResNet34 (English speaker embeddings, VoxCeleb)',
    license: 'CC-BY-4.0', source: 'https://huggingface.co/Wespeaker/wespeaker-voxceleb-resnet34-LM',
    url: `${RELEASES}/speaker-recongition-models/wespeaker_en_voxceleb_resnet34_LM.onnx`,
    // the release asset was re-uploaded 2026-12-07T14:23Z (26530550 -> 26530589 bytes); GitHub's own asset digest matches this pin
    bytes: 26530589, sha256: 'ce2c5db3fb2c438f1d58de35577c951bc27ea0d41ef74968de4a480a1a59e39b',
    archive: false, files: { model: 'wespeaker_en_voxceleb_resnet34_LM.onnx' }
  },
  aligner: {
    label: 'Montreal Forced Aligner English acoustic model and lexicon (scripts without timestamps)',
    license: 'CC-BY-4.0', source: 'https://github.com/MontrealCorpusTools/mfa-models',
    url: `${RELEASES}/fa-models/english-mfa-v3.1.0.tar.bz2`,
    bytes: 47559669, sha256: '945eb4c4a7e620c10ec26d85976b8c9a4221c5d739e01260893acecc0fa81f1f',
    archive: true, files: { dir: 'english-mfa-v3.1.0', lexicon: 'english-mfa-v3.1.0/lexicon.txt' }
  },
  vocals: {
    label: 'Spleeter 2-stem, int8 (vocals vs accompaniment)',
    license: 'MIT', source: 'https://github.com/deezer/spleeter',
    url: `${RELEASES}/source-separation-models/sherpa-onnx-spleeter-2stems-int8.tar.bz2`,
    bytes: 48623481, sha256: 'c5dc8edfa08cc9a6d82670fcca15cfe671e446385e1a28c9da8c1816d238ea17',
    archive: true, files: { vocals: 'sherpa-onnx-spleeter-2stems-int8/vocals.int8.onnx', accompaniment: 'sherpa-onnx-spleeter-2stems-int8/accompaniment.int8.onnx' }
  }
};
export const SPEECH_MODEL_IDS = Object.keys(SPEECH_MODELS);
/** What each feature needs. */
export const SPEECH_FEATURES = { diarize: ['segmentation', 'embedding'], align: ['aligner'], vocals: ['vocals'] };

const marker = (dir) => path.join(dir, '.installed.json');
const installing = new Map();

/** Absolute file paths of an installed model, or null when it isn't (completely) installed. */
export async function modelPaths(modelsDir, id) {
  const m = SPEECH_MODELS[id];
  if (!m) throw new Error(`Unknown speech model "${id}"`);
  const root = path.join(modelsDir, id);
  try {
    const info = JSON.parse(await fs.readFile(marker(root), 'utf8'));
    if (info.sha256 !== m.sha256) return null;
  } catch {
    return null;
  }
  return Object.fromEntries(Object.entries(m.files).map(([k, f]) => [k, path.join(root, f)]));
}

export async function speechModelStatus(modelsDir) {
  return Promise.all(SPEECH_MODEL_IDS.map(async (id) => {
    const { label, license, source, bytes } = SPEECH_MODELS[id];
    return { id, label, license, source, bytes, installed: !!(await modelPaths(modelsDir, id)) };
  }));
}

async function download(url, file, { bytes, sha256 }, onProgress) {
  if (new URL(url).protocol !== 'https:') throw new Error('Model downloads must use https');
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(20 * 60 * 1000) });
  if (!res.ok || !res.body) throw new Error(`Download failed (${res.status})`);
  const hash = createHash('sha256');
  let got = 0;
  const counter = async function* (source) {
    for await (const chunk of source) {
      got += chunk.length;
      if (got > bytes) throw new Error('Download is larger than expected');
      hash.update(chunk);
      onProgress?.(got / bytes);
      yield chunk;
    }
  };
  await pipeline(Readable.fromWeb(res.body), counter, createWriteStream(file, { mode: 0o644 }));
  if (got !== bytes || hash.digest('hex') !== sha256) throw new Error('Downloaded file does not match its checksum');
}

/**
 * Download and unpack one model (idempotent; concurrent calls share one download). `onProgress(0..1)` while fetching.
 * Resolves the file paths of the installed model.
 */
export function installSpeechModel(modelsDir, id, onProgress) {
  const m = SPEECH_MODELS[id];
  if (!m) return Promise.reject(httpError(400, `Unknown speech model "${id}". Models: ${SPEECH_MODEL_IDS.join(', ')}`));
  const key = `${modelsDir}\0${id}`;
  if (!installing.has(key)) {
    installing.set(key, (async () => {
      const done = await modelPaths(modelsDir, id);
      if (done) return done;
      const tmp = path.join(modelsDir, `.tmp-${id}-${process.pid}`);
      const root = path.join(modelsDir, id);
      await fs.rm(tmp, { recursive: true, force: true });
      await fs.mkdir(tmp, { recursive: true });
      try {
        const file = path.join(tmp, path.basename(new URL(m.url).pathname));
        await download(m.url, file, m, onProgress);
        if (m.archive) {
          await execFileP('tar', ['-xjf', file, '-C', tmp], { timeout: 5 * 60 * 1000, windowsHide: true });
          await fs.rm(file);
        }
        for (const f of Object.values(m.files)) await fs.access(path.join(tmp, f));
        await fs.writeFile(marker(tmp), JSON.stringify({ id, sha256: m.sha256, installed: new Date().toISOString() }));
        await fs.rm(root, { recursive: true, force: true });
        await fs.rename(tmp, root);
      } catch (e) {
        await fs.rm(tmp, { recursive: true, force: true });
        throw e;
      }
      return modelPaths(modelsDir, id);
    })().finally(() => installing.delete(key)));
  }
  return installing.get(key);
}
