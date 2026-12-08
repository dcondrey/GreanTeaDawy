// Speech analysis service: a small pool of worker threads (each keeps its native models loaded), a job queue and the
// model store. Everything is optional: without sherpa-onnx or the model files the rest of the studio is unaffected.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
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
const STALE_STEMS_MS = 24 * 3600 * 1000;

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

/**
 * Up to `size` workers made by `spawn()`, each kept for job after job until it has been idle for `idleMs`.
 * run(message, transfer) resolves with the worker's reply (the message it posts with the job's `id`). A worker that fails,
 * exits or runs past `timeoutMs` rejects its own job, once it has stopped, and the queue goes on with a new one.
 */
export function createWorkerPool(spawn, size, { idleMs = IDLE_MS, timeoutMs = JOB_TIMEOUT_MS } = {}) {
  const idle = [];
  const busy = new Set();
  const queue = [];
  let nextId = 1;

  function start() {
    const worker = spawn();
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
    worker.idleTimer = setTimeout(() => { if (idle.includes(worker)) worker.terminate(); }, idleMs);
    worker.idleTimer.unref();
    pump();
  }

  function pump() {
    while (queue.length && (idle.length || busy.size < size)) {
      const job = queue.shift();
      const worker = idle.pop() ?? start();
      clearTimeout(worker.idleTimer);
      busy.add(worker);
      run(worker, job);
    }
  }

  function run(worker, { message, transfer, resolve, reject }) {
    const id = nextId++;
    const done = () => { clearTimeout(timer); worker.off('message', onMessage); worker.off('error', onError); worker.off('exit', onExit); };
    const timer = setTimeout(() => {
      done();
      // terminate() can't interrupt a native call: fail now; `stopped` settles once the thread really has stopped
      const stopped = worker.terminate().catch(() => {});
      reject(Object.assign(httpError(504, 'Speech analysis took too long and was stopped'), { stopped }));
    }, timeoutMs);
    const onMessage = (m) => {
      if (m.id !== id) return;
      done();
      release(worker);
      resolve(m);
    };
    const onError = (e) => { done(); reject(httpError(500, `Speech analysis failed: ${e.message}`)); };
    const onExit = (code) => { done(); reject(httpError(500, `Speech analysis stopped unexpectedly (exit ${code})`)); };
    worker.on('message', onMessage);
    worker.once('error', onError);
    worker.once('exit', onExit);
    worker.postMessage({ ...message, id }, transfer);
  }

  return {
    get waiting() { return queue.length; },
    run: (message, transfer = []) => new Promise((resolve, reject) => {
      queue.push({ message, transfer, resolve, reject });
      pump();
    })
  };
}

/** config: { dataDir, speechThreads (0 = automatic), speechJobs } */
export function createSpeech({ dataDir, threads = 0, jobs = 0 }) {
  const modelsDir = path.join(dataDir, 'models');
  const perJob = threads > 0 ? threads : defaultSpeechThreads();
  const maxWorkers = jobs > 0 ? jobs : Math.max(1, Math.min(2, Math.floor(os.availableParallelism() / perJob)));
  const pool = createWorkerPool(
    () => new Worker(new URL('./worker.js', import.meta.url), { workerData: { threads: perJob }, resourceLimits: { maxOldGenerationSizeMb: 1536 } }),
    maxWorkers
  );
  // isolated speakers travel through files here (see worker.js). Another process may use the same data directory (stdio
  // MCP without the web server), so files are named by a random tag and only day-old ones (a crash's) are swept away.
  const stemsDir = path.join(dataDir, 'tmp', 'speech');
  async function stemFiles(keep) {
    const names = await fs.readdir(stemsDir).catch(() => []);
    await Promise.all(names.map(async (n) => {
      const file = path.join(stemsDir, n);
      if (!(await keep(n, file))) await fs.rm(file, { force: true });
    }));
  }
  async function prepareStems() {
    await fs.mkdir(stemsDir, { recursive: true });
    await stemFiles(async (n, file) => (await fs.stat(file).catch(() => null))?.mtimeMs > Date.now() - STALE_STEMS_MS);
  }
  const discardStems = (tag) => stemFiles((n) => !n.startsWith(`${tag}-`))
    .catch((e) => console.error('[speech] could not remove isolated tracks', e));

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
     * { mode, duration, sampleRate, speakers, segments, overlaps, turns, stems: [{ speaker, file }] }: with `isolate`,
     * each speaker's WAV is a file the caller reads and removes.
     */
    /**
     * Vocals and accompaniment of a WAV (Buffer), each as long as the input: resolves { mode, model, duration, sampleRate,
     * stems: [{ kind: 'vocals' | 'accompaniment', file }] }; the caller reads and removes the files. It does NOT tell
     * singers apart: every voice ends up in the vocals stem.
     */
    async separate(bytes, { bitDepth = 24 } = {}) {
      if (!engineInstalled()) throw httpError(409, 'Vocal separation needs the optional sherpa-onnx-node package (npm install in the server folder, on Windows, macOS or glibc Linux).');
      const paths = await installedPaths(['vocals']);
      if (!paths.vocals) throw httpError(409, `Missing speech model: ${SPEECH_MODELS.vocals.label}. Install with "npm run speech:models" or from the Samples menu.`);
      const stems = { dir: stemsDir, tag: randomUUID() };
      await prepareStems();
      if (pool.waiting >= MAX_QUEUED) throw httpError(429, 'Too many speech analyses are waiting; try again in a minute');
      const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      return pool.run({ bytes: copy, options: { separate: true, bitDepth }, paths, stems }, [copy]).then((m) => {
        if (!m.ok) throw workerError(m);
        return m.result;
      }).catch(async (e) => {
        if (e.stopped) e.stopped.then(() => discardStems(stems.tag));
        else await discardStems(stems.tag);
        throw e;
      });
    },
    async analyze(bytes, options = {}) {
      let need;
      try {
        need = requiredSpeechModels(options); // a bad script is the request's fault, whatever is installed
      } catch (e) {
        throw httpError(422, e.message);
      }
      if (!engineInstalled()) throw httpError(409, 'Speech analysis needs the optional sherpa-onnx-node package (npm install in the server folder, on Windows, macOS or glibc Linux).');
      const paths = await installedPaths(need);
      const missing = need.filter((id) => !paths[id]);
      if (missing.length) {
        throw httpError(409, `Missing speech model${missing.length > 1 ? 's' : ''}: ${missing.map((id) => SPEECH_MODELS[id].label).join('; ')}. Install with "npm run speech:models" or from the Samples menu.`);
      }
      const stems = options.isolate ? { dir: stemsDir, tag: randomUUID() } : null;
      if (stems) await prepareStems();
      if (pool.waiting >= MAX_QUEUED) throw httpError(429, 'Too many speech analyses are waiting; try again in a minute');
      // the copy is the worker's: transfer it instead of cloning it again (samples go up to 1.5 GB)
      const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      return pool.run({ bytes: copy, options, paths, stems }, [copy]).then((m) => {
        if (!m.ok) throw workerError(m);
        return m.result;
      }).catch(async (e) => {
        if (stems && e.stopped) e.stopped.then(() => discardStems(stems.tag)); // a timed-out worker may still be writing
        else if (stems) await discardStems(stems.tag);
        throw e;
      });
    }
  };
}
