// Jobs that outlive the request that started them (voice conversion, vocal separation): a per-user cap shared by every
// way of starting one, and a registry the client polls and cancels. Browsers and Node's fetch give up on a reply after
// about 5 minutes, and a job can take longer.
import { randomUUID } from 'node:crypto';
import { httpError } from './errors.js';

const KEEP_FINISHED_MS = 30 * 60 * 1000;

/** At most `max` running things per user; `take` reserves a slot (throws 429 when full) and returns its release. */
export function createSlots(max, what) {
  const running = new Map();
  const count = (userId) => running.get(userId) || 0;
  return {
    max,
    count,
    check(userId) {
      if (count(userId) >= max) throw httpError(429, `${max} ${what} are already running: wait for one to finish`);
    },
    take(userId) {
      this.check(userId);
      running.set(userId, count(userId) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const n = count(userId) - 1;
        if (n > 0) running.set(userId, n); else running.delete(userId);
      };
    }
  };
}

/**
 * A registry of jobs. `start(userId, kind, run)`: run({ jobId, signal, onProgress }) resolves the result. States only move
 * running -> done | failed | cancelled, once: a result that arrives after cancel() (or after a failure) is handed to
 * `discard(result)` and never shown. `cancel` answers at once; work that cannot be interrupted (a native call, a GPU job
 * already submitted) finishes in the background and its output is thrown away.
 */
export function createJobTracker({ slots, discard = async () => {}, now = Date.now } = {}) {
  const jobs = new Map();
  const view = ({ id, kind, state, progress, result, error, startedAt }) => ({ id, kind, state, progress, startedAt, ...(result && { result }), ...(error && { error }) });
  const mine = (id, userId) => {
    const job = jobs.get(id);
    if (!job || job.userId !== userId) throw httpError(404, 'No such job (finished ones are kept for 30 minutes)');
    return job;
  };
  const sweep = () => { for (const [id, j] of jobs) if (j.finishedAt && now() - j.finishedAt > KEEP_FINISHED_MS) jobs.delete(id); };
  return {
    start(userId, kind, run) {
      sweep();
      slots?.check(userId);
      const job = { id: randomUUID(), kind, userId, state: 'running', progress: { progress: 0, total: 1, message: 'Starting' }, stop: new AbortController(), startedAt: now(), finishedAt: 0 };
      jobs.set(job.id, job);
      // run() starts synchronously, so the slot it takes is held before the next start() checks the cap
      (async () => run({ jobId: job.id, signal: job.stop.signal, onProgress: (p) => { if (job.state === 'running') job.progress = p; } }))()
        .then(async (result) => {
          if (job.state !== 'running') { await discard(result, job).catch((e) => console.error('could not discard a late result:', e.message)); return; }
          job.state = 'done';
          job.result = result;
        })
        .catch((e) => {
          if (job.state !== 'running') return;
          job.state = 'failed';
          if (!e.status) console.error(`${kind} job failed:`, e);
          job.error = { status: e.status || 500, message: e.status ? e.message : `The ${kind} job failed (the server log has the details)` };
        })
        .finally(() => { job.finishedAt = now(); });
      return view(job);
    },
    get: (id, userId) => view(mine(id, userId)),
    list: (userId, kind) => [...jobs.values()].filter((j) => j.userId === userId && (!kind || j.kind === kind)).map(view),
    cancel(id, userId) {
      const job = mine(id, userId);
      if (job.state === 'running') {
        job.state = 'cancelled';
        job.error = { status: 499, message: 'Stopped' };
        job.finishedAt = now();
        job.stop.abort();
      }
      return view(job);
    }
  };
}
