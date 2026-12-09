// <DATA_DIR>/server.lock marks a running server (pid + port), so maintenance commands don't edit data under it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const lockPath = (dataDir) => path.join(dataDir, 'server.lock');

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** Does anything accept connections on host:port? A refused connection proves the lock is stale; on a timeout we
 *  assume a (busy) server, which is the safe answer for maintenance commands. */
function listening(host, port, timeoutMs = 1500) {
  const target = !host || host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
  return new Promise((resolve) => {
    const socket = net.connect({ host: target, port });
    const done = (result) => { socket.destroy(); resolve(result); };
    socket.setTimeout(timeoutMs, () => done(true));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** { pid, port, host, file } of a live server using dataDir, or null. Stale lock files — dead pid, or a reused pid
 *  with nothing listening on the recorded port — are ignored. */
export async function runningServer(dataDir) {
  const file = lockPath(dataDir);
  let info;
  try {
    info = JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return null;
  }
  if (!Number.isInteger(info?.pid) || info.pid === process.pid || !alive(info.pid)) return null;
  if (Number.isInteger(info.port) && !(await listening(info.host, info.port))) return null;
  return { ...info, file };
}

/** Write the lock; returns a function that removes it (also called on process exit). */
export function writeLock(dataDir, port, host) {
  const file = lockPath(dataDir);
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, port, host, startedAt: new Date().toISOString() }));
  const remove = () => {
    try {
      const info = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (info.pid === process.pid) fs.rmSync(file, { force: true });
    } catch { /* already gone */ }
  };
  process.once('exit', remove);
  return remove;
}

// <DATA_DIR>/mcp-lock is held by the stdio MCP server for each tool call it runs on the files directly (no web
// server). Both sides create their own lock first and then look for the other's, so at least one of them sees the
// other: the stdio server backs off to the web server, a starting web server waits before loading any data.
//
// The lock is a directory holding one entry named after its holder (`<pid>.<nonce>`). It is staged under another name
// and renamed into place, so it never exists empty while held; it is only taken apart by deleting a dead holder's own
// entry and then removing the directory if it is empty (rmdir refuses otherwise). Neither step can remove a lock that
// another process has just taken, even when two processes clean up after the same dead holder at once. (Deleting a
// lock *file* can: by then the file may be the new holder's.)
const mcpLockPath = (dataDir) => path.join(dataDir, 'mcp-lock');
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
// what renaming onto the lock directory reports while it has an entry (Windows won't replace even an empty one)
const LOCK_TAKEN = new Set(process.platform === 'win32' ? ['EEXIST', 'ENOTEMPTY', 'EPERM'] : ['EEXIST', 'ENOTEMPTY']);

function holderAlive(entry) {
  const pid = Number(/^(\d+)\./.exec(entry)?.[1]);
  return pid > 0 && alive(pid);
}

/** Entries of the lock directory ([] when there is none). */
function lockEntries(dir) {
  try {
    return fs.readdirSync(dir);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

/** Delete the entries of dead holders among `entries` (as read before), then the lock directory if it is empty. */
export function clearDeadHolders(dir, entries) {
  for (const e of entries) if (!holderAlive(e)) fs.rmSync(path.join(dir, e), { recursive: true, force: true });
  try {
    fs.rmdirSync(dir);
  } catch (e) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e; // gone already, or a live holder is in it
  }
}

/** Take the mcp lock (waiting while another process, or another call of this one, holds it); returns the release function. */
export async function acquireMcpLock(dataDir, { timeoutMs = 30000 } = {}) {
  const dir = mcpLockPath(dataDir);
  const name = `${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const stage = path.join(dataDir, `.mcp-lock-${name}`);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // staged for each attempt (not across the wait), so a process killed while it waits leaves nothing behind
    fs.mkdirSync(stage);
    try {
      fs.writeFileSync(path.join(stage, name), '');
      fs.renameSync(stage, dir);
      break;
    } catch (e) {
      fs.rmSync(stage, { recursive: true, force: true });
      if (!LOCK_TAKEN.has(e.code)) throw e;
    }
    if (Date.now() > deadline) throw new Error(`${dir} is held by another process; try again`);
    const entries = lockEntries(dir);
    if (entries.some(holderAlive)) await delay(50);
    else clearDeadHolders(dir, entries); // what a dead holder left (or an empty directory): then try again at once
  }
  const entry = path.join(dir, name);
  return () => {
    fs.rmSync(entry, { force: true });
    try {
      fs.rmdirSync(dir);
    } catch { /* gone already, or the next holder has moved in */ }
  };
}

/** Wait until no stdio MCP process is editing the files; false on timeout. */
export async function waitForMcpWriters(dataDir, { timeoutMs = 60000 } = {}) {
  const dir = mcpLockPath(dataDir);
  const deadline = Date.now() + timeoutMs;
  while (lockEntries(dir).some(holderAlive)) {
    if (Date.now() > deadline) return false;
    await delay(50);
  }
  return true;
}

/** Is a web server running or starting on dataDir? Unlike runningServer it doesn't need the port to answer yet (a
 *  starting server writes its lock before loading data); a lock whose port never answered for a minute is stale. */
export async function serverClaim(dataDir) {
  let info;
  try {
    info = JSON.parse(await fs.promises.readFile(lockPath(dataDir), 'utf8'));
  } catch {
    return null;
  }
  if (!Number.isInteger(info?.pid) || info.pid === process.pid || !alive(info.pid)) return null;
  const age = Date.now() - Date.parse(info.startedAt);
  if (!(age < 60000) && Number.isInteger(info.port) && !(await listening(info.host, info.port))) return null;
  return info;
}
