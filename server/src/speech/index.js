// Speech analysis service: a small pool of worker threads (each keeps its native models loaded), a job queue and the
// model store. Everything is optional: without sherpa-onnx or the model files the rest of the studio is unaffected.
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { requiredSpeechModels } from '@greanteadawy/core';
import { httpError } from '../errors.js';
import { SPEECH_MODELS, SPEECH_FEATURES, modelPaths, speechModelStatus, installSpeechModel } from './models.js';

const IDLE_MS = 5 * 60 * 1000;
const JOB_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_QUEUED = 8;

/** Threads per native session: more than four barely speeds up one analysis (measured), so the rest of the cores serve other jobs. */
export function defaultSpeechThreads(cores = os.availableParallelism()) {
  return Math.max(1, Math.min(4, cores - 1));
}

function engineInstalled() {
  try {
    createRequire(import.meta.url).resolve('sherpa-onnx-node');
    createRequire(import.meta.url).resolve(`sherpa-onnx-${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`);
    return true;
  } catch {
    return false;
  }
}

/** config: { dataDir, speechThreads (0 = automatic), speechJobs } */
export function createSpeech({ dataDir, threads = 0, jobs = 0 }) {
  const modelsDir = path.join(dataDir, 'models');
  const perJob = threads > 0 ? threads : defaultSpeechThreads();
  const maxWorkers = jobs > 0 ? jobs : Math.max(1, Math.min(2, Math.floor(os.availableParallelism() / perJob)));
  const idle = [];
  const busy = new Set();
  const queue = [];
  let nextId = 1;

  function spawn() {
    const worker = new Worker(new URL('./worker.js', import.meta.url), { workerData: { threads: perJob }, resourceLimits: { maxOldGenerationSizeMb: 1536 } });
    worker.unref();
    worker.once('exit', () => {
      const i = idle.indexOf(worker);
      if (i >= 0) idle.splice(i, 1);
      busy.delete(worker);
      pump(); // a worker that crashed or timed out frees its slot: queued jobs must not wait for the next request
    });
    return worker;
  }

  function release(worker) {
    busy.delete(worker);
    idle.push(worker);
    worker.idleTimer = setTimeout(() => { if (idle.includes(worker)) worker.terminate(); }, IDLE_MS);
    worker.idleTimer.unref();
    pump();
  }

  function pump() {
    while (queue.length && (idle.length || busy.size < maxWorkers)) {
      const job = queue.shift();
      const worker = idle.pop() ?? spawn();
      clearTimeout(worker.idleTimer);
      busy.add(worker);
      run(worker, job);
    }
  }

  function run(worker, { bytes, options, paths, resolve, reject }) {
    const id = nextId++;
    const timer = setTimeout(() => { worker.terminate(); reject(httpError(504, 'Speech analysis took too long and was stopped')); }, JOB_TIMEOUT_MS);
    const done = () => { clearTimeout(timer); worker.off('message', onMessage); worker.off('error', onError); worker.off('exit', onExit); };
    const onMessage = (m) => {
      if (m.id !== id) return;
      done();
      release(worker);
      if (m.ok) resolve({ ...m.result, stems: m.result.stems.map((s) => ({ speaker: s.speaker, wav: Buffer.from(s.wav.buffer, s.wav.byteOffset, s.wav.byteLength) })) });
      else reject(workerError(m));
    };
    const onError = (e) => { done(); reject(httpError(500, `Speech analysis failed: ${e.message}`)); };
    const onExit = (code) => { done(); reject(httpError(500, `Speech analysis stopped unexpectedly (exit ${code})`)); };
    worker.on('message', onMessage);
    worker.once('error', onError);
    worker.once('exit', onExit);
    // the copy is the worker's: transfer it instead of cloning it again (samples go up to 1.5 GB)
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    worker.postMessage({ id, bytes: copy, options, paths }, [copy]);
  }

  function workerError(m) {
    if (m.code === 'EMODEL') return httpError(409, `${m.error}. Install it with "npm run speech:models" or from the studio's Samples menu.`);
    if (m.code === 'EUNAVAILABLE') return httpError(409, m.error);
    if (m.code === 'ESCRIPT' || m.code === 'ESPEECH') return httpError(422, m.error);
    return httpError(400, m.error);
  }

  async function installedPaths(ids) {
    const paths = {};
    for (const id of ids) paths[id] = await modelPaths(modelsDir, id);
    return paths;
  }

  return {
    modelsDir,
    threads: perJob,
    workers: maxWorkers,
    async status() {
      const models = await speechModelStatus(modelsDir);
      const have = new Set(models.filter((m) => m.installed).map((m) => m.id));
      const engine = engineInstalled();
      return {
        engine,
        threads: perJob,
        models,
        features: Object.fromEntries(Object.entries(SPEECH_FEATURES).map(([f, ids]) => [f, engine && ids.every((id) => have.has(id))]))
      };
    },
    install: (id, onProgress) => installSpeechModel(modelsDir, id, onProgress),
    /**
     * Analyse a WAV (Buffer): diarize, align a script, or use marked turns (see pipeline.js options). Resolves
     * { mode, duration, sampleRate, speakers, segments, overlaps, turns, stems: [{ speaker, wav: Buffer }] }.
     */
    async analyze(bytes, options = {}) {
      if (!engineInstalled()) throw httpError(409, 'Speech analysis needs the optional sherpa-onnx-node package (npm install in the server folder, on Windows, macOS or glibc Linux).');
      let need;
      try {
        need = requiredSpeechModels(options);
      } catch (e) {
        throw httpError(422, e.message);
      }
      const paths = await installedPaths(need);
      const missing = need.filter((id) => !paths[id]);
      if (missing.length) {
        throw httpError(409, `Missing speech model${missing.length > 1 ? 's' : ''}: ${missing.map((id) => SPEECH_MODELS[id].label).join('; ')}. Install with "npm run speech:models" or from the Samples menu.`);
      }
      if (queue.length >= MAX_QUEUED) throw httpError(429, 'Too many speech analyses are waiting; try again in a minute');
      return new Promise((resolve, reject) => {
        queue.push({ bytes, options, paths, resolve, reject });
        pump();
      });
    }
  };
}
