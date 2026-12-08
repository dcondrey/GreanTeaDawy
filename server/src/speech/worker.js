// Worker thread: owns the native speech sessions (loaded once, reused by every job on this worker) and runs analyses.
import fs from 'node:fs';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { resampleChannels } from '@greanteadawy/core';
import { analyzeSpeakers, separateVocals } from './pipeline.js';

const require = createRequire(import.meta.url);
const { threads } = workerData;
let sherpa = null;
const sessions = new Map();

const native = () => {
  try {
    sherpa ??= require('sherpa-onnx-node');
  } catch (e) {
    throw Object.assign(new Error(`The speech engine (sherpa-onnx-node) could not be loaded: ${e.message.split('\n')[0]}`), { code: 'EUNAVAILABLE' });
  }
  return sherpa;
};
const session = (key, make) => {
  if (!sessions.has(key)) sessions.set(key, make());
  return sessions.get(key);
};

function makeEngine(paths) {
  const need = (id) => {
    if (!paths[id]) throw Object.assign(new Error(`The "${id}" speech model is not installed`), { code: 'EMODEL', model: id });
    return paths[id];
  };
  return {
    diarizer(shift) {
      const seg = need('segmentation').model;
      const emb = need('embedding').model;
      const sd = session(`diarize:${seg}:${emb}:${shift}`, () => new (native().OfflineSpeakerDiarization)({
        segmentation: { pyannote: { model: seg, windowShiftRatio: shift }, numThreads: threads },
        embedding: { model: emb, numThreads: threads },
        clustering: { numClusters: -1, threshold: 0.5 },
        minDurationOn: 0.2,
        minDurationOff: 0.5
      }));
      return {
        run(signal, clustering) {
          sd.setConfig({ clustering });
          return sd.process(signal);
        }
      };
    },
    aligner() {
      const { dir, lexicon } = need('aligner');
      const fa = session(`align:${dir}`, () => new (native().ForcedAligner)({ modelDir: dir, lexicon }));
      return {
        align(signal, text) {
          const stream = fa.createStream();
          stream.acceptWaveform({ sampleRate: 16000, samples: signal });
          return fa.compute(stream, text).tiers.find((t) => t.name === 'words')?.intervals ?? [];
        }
      };
    },
    // both stems, back at the input's rate and length (the model works at 44.1 kHz stereo)
    separate(channels, sampleRate) {
      const { vocals, accompaniment } = need('vocals');
      const ss = session(`vocals:${vocals}`, () => new (native().OfflineSourceSeparation)({ model: { spleeter: { vocals, accompaniment }, numThreads: threads } }));
      // a mono input goes in as both channels; the model's stereo output is averaged back to one
      const input = channels.length === 1 ? [channels[0], channels[0]] : channels.slice(0, 2);
      const out = ss.process({ samples: input, sampleRate, enableExternalBuffer: false });
      const length = channels[0].length;
      const names = ['vocals', 'accompaniment'];
      return Object.fromEntries(names.map((name, k) => {
        const stem = out.stems[k];
        // same rate: the model's frame size makes it a few hundred samples short, so pad or trim (no stretching)
        const fitted = out.sampleRate === sampleRate ? stem.map((c) => { const f = new Float32Array(length); f.set(c.subarray(0, length)); return f; }) : resampleChannels(stem, length);
        if (channels.length !== 1) return [name, fitted];
        const mono = new Float32Array(length);
        for (let i = 0; i < length; i++) mono[i] = (fitted[0][i] + (fitted[1]?.[i] ?? fitted[0][i])) / 2;
        return [name, [mono]];
      }));
    },
    // vocals only (the music taken out before diarization)
    vocals(channels, sampleRate) {
      return this.separate(channels, sampleRate).vocals;
    }
  };
}

// `stems`: { dir, tag } when speakers are isolated. Each track is written to a file as soon as it is made, so one is in
// memory at a time however many people talk; the service removes the files (also those of a failed job).
parentPort.on('message', ({ id, bytes, options, paths, stems }) => {
  try {
    if (options.separate) {
      const saveStem = (kind, wav) => {
        const file = path.join(stems.dir, `${stems.tag}-${kind}.wav`);
        fs.writeFileSync(file, wav);
        return { kind, file };
      };
      parentPort.postMessage({ id, ok: true, result: separateVocals(new Uint8Array(bytes), options, makeEngine(paths), saveStem) });
      return;
    }
    const save = stems ? (speaker, wav, n) => {
      const file = path.join(stems.dir, `${stems.tag}-${n}.wav`);
      fs.writeFileSync(file, wav);
      return { speaker, file };
    } : undefined;
    const result = analyzeSpeakers(new Uint8Array(bytes), options, makeEngine(paths), save);
    parentPort.postMessage({ id, ok: true, result });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: e.message, code: e.code, model: e.model });
  }
});
