// The GPU worker (docs/gpu-worker.md): heavy models run on a RunPod Serverless endpoint, or in the same worker
// container on this computer. The studio only sends JSON jobs and reads JSON results; the worker never calls back,
// so a studio behind a home router works too.
import http from 'node:http';
import https from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';

const RUNPOD_API = 'https://api.runpod.ai/v2';
/** RunPod's request limit for /run: a bigger job is refused before it is sent. */
export const GPU_MAX_PAYLOAD = 10 * 1024 * 1024;
const MAX_RESPONSE = 32 * 1024 * 1024;
const HTTP_TIMEOUT_MS = 30000;
const POLL_MS = [500, 5000];

/** A short, single-line message from whatever a worker or the API said about a failure. */
function workerMessage(e) {
  if (typeof e === 'string' && e.trim().startsWith('{')) {
    try { e = JSON.parse(e); } catch { /* plain text */ }
  }
  const text = typeof e === 'string' ? e : e && typeof e === 'object' ? e.error_message ?? e.message ?? e.error ?? JSON.stringify(e) : String(e);
  const lines = String(typeof text === 'string' ? text : JSON.stringify(text)).split('\n').map((l) => l.trim()).filter(Boolean);
  const line = lines[0]?.startsWith('Traceback') ? lines[lines.length - 1] : lines[0]; // a traceback ends with what went wrong
  // a failure message can quote its input: never carry audio (long base64 runs) into logs or replies
  return (line || 'no details').replace(/[A-Za-z0-9+/=]{80,}/g, '[data]').slice(0, 300);
}

/**
 * fetch's shape over node:http, for the worker container: its /runsync answers only when the job is done, and Node's
 * fetch gives up on any reply that takes more than 300 s to start (undici's headersTimeout). Only `signal` ends this.
 */
export function patientFetch(url, { method = 'GET', headers, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const req = (new URL(url).protocol === 'https:' ? https : http).request(url, { method, headers, signal }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (b) => {
        size += b.length;
        if (size > MAX_RESPONSE) req.destroy(new Error('The GPU worker sent too large a reply'));
        else chunks.push(b);
      });
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: { get: (name) => res.headers[name.toLowerCase()] ?? null },
        text: async () => Buffer.concat(chunks).toString('utf8')
      }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * A client for the configured GPU worker, or null when there is none.
 * - mode 'runpod': POST /run, then GET /status/{id} until the job ends. A submission is never repeated (RunPod would
 *   run and bill it twice); polls are retried until the deadline. A job past its deadline, or aborted, is cancelled.
 * - mode 'local': POST {url}/runsync on the container's local server (`--rp_serve_api`), whose /run and /status don't
 *   behave like the hosted ones.
 */
export function createGpuClient({ mode, url = '', endpointId = '', apiKey = '', timeoutMs = 600000, fetchImpl = mode === 'local' ? patientFetch : fetch, pollMs = POLL_MS } = {}) {
  if (mode === 'runpod') {
    if (!/^[a-z0-9-]{1,100}$/i.test(endpointId)) throw new Error('RUNPOD_ENDPOINT_ID must be the id of a RunPod Serverless endpoint');
    if (!apiKey) throw new Error('RUNPOD_API_KEY is required for a RunPod GPU worker');
  } else if (mode === 'local') {
    let u;
    try { u = new URL(url); } catch { u = null; }
    if (!u || !/^https?:$/.test(u.protocol)) throw new Error('GPU_WORKER_URL must be an http(s) address such as http://127.0.0.1:8000');
  } else return null;
  const base = mode === 'runpod' ? `${RUNPOD_API}/${endpointId}` : url.replace(/\/+$/, '');
  const headers = { 'content-type': 'application/json', ...(mode === 'runpod' && { authorization: `Bearer ${apiKey}` }) };

  /** One HTTP call: { status, body } (body parsed JSON, or null). Network failures throw. */
  async function call(method, path, body, { signal, timeout = HTTP_TIMEOUT_MS } = {}) {
    const res = await fetchImpl(`${base}${path}`, {
      method, headers, body, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout)
    });
    if (Number(res.headers.get('content-length')) > MAX_RESPONSE) throw new Error('The GPU worker sent too large a reply');
    const text = await res.text();
    if (text.length > MAX_RESPONSE) throw new Error('The GPU worker sent too large a reply');
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not JSON: judged by the status code */ }
    return { status: res.status, body: json, text };
  }

  /** The output of a finished job, or a thrown error that says why it isn't there. */
  function settle(job) {
    if (job?.status === 'COMPLETED') {
      if (job.output && typeof job.output === 'object' && 'error' in job.output) throw new Error(`The GPU job failed: ${workerMessage(job.output.error)}`);
      return job.output;
    }
    if (job?.status === 'FAILED') throw new Error(`The GPU job failed: ${workerMessage(job.error ?? job.output)}`);
    if (job?.status === 'CANCELLED') throw new Error('The GPU job was cancelled');
    if (job?.status === 'TIMED_OUT') throw new Error('The GPU job timed out on the worker (no worker took it in time, or it ran too long)');
    throw new Error(`The GPU worker answered with an unknown job state (${workerMessage(job?.status ?? job)})`);
  }

  async function runLocal(body, { signal, deadline, limit }) {
    let r;
    try {
      r = await call('POST', '/runsync', body, { signal, timeout: Math.max(1000, deadline - Date.now()) });
    } catch (e) {
      if (signal?.aborted) throw new Error('The GPU job was stopped');
      // the container has no /cancel: the job runs on there, and the next one waits for it
      if (Date.now() >= deadline - 1000 || [e.name, e.cause?.name].includes('TimeoutError')) {
        throw new Error(`The GPU job took longer than ${Math.round(limit / 1000)} s (GPU_TIMEOUT_SEC)`);
      }
      throw new Error(`The GPU worker at ${base} did not answer (${e.cause?.code || e.code || e.message})`);
    }
    if (r.status !== 200 || !r.body) throw new Error(`The GPU worker answered HTTP ${r.status}: ${workerMessage(r.body ?? r.text)}`);
    return settle(r.body);
  }

  async function runHosted(body, { signal, deadline, limit, onProgress }) {
    let r;
    try {
      r = await call('POST', '/run', body, { signal });
    } catch (e) {
      if (signal?.aborted) throw new Error('The GPU job was stopped');
      // the request may have reached RunPod before the reply was lost: its job id is unknown, so it can be neither polled
      // nor cancelled, and submitting again could bill twice
      throw new Error(`RunPod did not confirm the job (${e.cause?.code || e.code || e.name || 'no reply'}). It may still be running there; it was NOT submitted again. Check the endpoint's requests in the RunPod console.`);
    }
    if (r.status === 401 || r.status === 403) throw new Error('RunPod refused the API key (RUNPOD_API_KEY)');
    if (r.status === 200 && (typeof r.body?.id !== 'string' || !r.body.id)) {
      throw new Error('RunPod answered without a job id. The job may have been created; it was NOT submitted again. Check the endpoint\'s requests in the RunPod console.');
    }
    if (r.status !== 200) throw new Error(`RunPod didn't take the job (HTTP ${r.status}: ${workerMessage(r.body ?? r.text)})`);
    const id = r.body.id;
    const path = `/status/${encodeURIComponent(id)}`;
    let wait = pollMs[0];
    let last = r.body.status;
    let ended = false; // the provider has said the job is over: there is nothing left to cancel
    onProgress?.({ status: last });
    /** One status call: the job's state, or null when it could not be read (a dropped poll, 429/5xx). */
    async function poll(opts) {
      let s;
      try {
        s = await call('GET', path, undefined, opts);
      } catch (e) {
        if (signal?.aborted) throw e;
        return null; // a dropped poll: the job itself is still fine
      }
      if (s.status === 404) { ended = true; throw new Error('The GPU job is gone from RunPod (it expired before it finished)'); }
      if (s.status === 429 || s.status >= 500 || !s.body) return null;
      if (s.status !== 200) throw new Error(`RunPod answered HTTP ${s.status} about the job: ${workerMessage(s.body ?? s.text)}`);
      return s.body;
    }
    const finish = (job) => { ended = true; return settle(job); };
    try {
      for (;;) {
        const left = deadline - Date.now();
        if (left <= 0) {
          // the job may have finished just now: one last look before it is cancelled (and its result lost)
          const job = await poll({ timeout: 5000 }).catch(() => null);
          if (job?.status === 'COMPLETED') return finish(job);
          throw new Error(`The GPU job took longer than ${Math.round(limit / 1000)} s and was cancelled`);
        }
        await sleep(Math.min(wait, left), undefined, { signal });
        wait = Math.min(pollMs[1], Math.round(wait * 1.5));
        const job = await poll({ signal });
        if (!job) continue;
        if (job.status !== last) onProgress?.({ status: (last = job.status) });
        if (job.status === 'IN_QUEUE' || job.status === 'IN_PROGRESS') continue;
        return finish(job);
      }
    } catch (e) {
      // stop it (best effort, never waited on for long) so it doesn't run on, and bill, for nothing; a job the provider
      // already ended needs no cancel, and a late COMPLETED after this point is nobody's: the caller has moved on
      if (!ended) await call('POST', `/cancel/${encodeURIComponent(id)}`, undefined, { timeout: 5000 }).catch(() => {});
      throw signal?.aborted ? new Error('The GPU job was stopped') : e;
    }
  }

  return {
    mode,
    /** Where jobs go, for status replies (never the key). */
    describe: () => (mode === 'runpod' ? `RunPod endpoint ${endpointId}` : `the worker container at ${base}`),
    /**
     * Run one job ({ kind, ... }) and resolve with its output. `timeoutMs` covers queueing and running; `onProgress`
     * hears the RunPod job state as it changes.
     */
    async run(input, { signal, onProgress, timeoutMs: limit = timeoutMs } = {}) {
      if (!input || typeof input !== 'object' || typeof input.kind !== 'string') throw new Error('A GPU job needs an input such as { kind: "echo" }');
      const body = JSON.stringify(mode === 'runpod' ? { input, policy: { executionTimeout: limit, ttl: limit + 600000 } } : { input });
      const size = Buffer.byteLength(body);
      if (size > GPU_MAX_PAYLOAD) throw new Error(`The GPU job is too large (${(size / 1048576).toFixed(1)} MB; at most 10 MB): send the audio in parts`);
      const deadline = Date.now() + limit;
      return mode === 'runpod' ? runHosted(body, { signal, deadline, limit, onProgress }) : runLocal(body, { signal, deadline, limit });
    }
  };
}
