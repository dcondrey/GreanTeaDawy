// <DATA_DIR>/server.lock marks a running server (pid + port), so maintenance commands don't edit data under it.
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

// <DATA_DIR>/mcp.lock is held by the stdio MCP server for each tool call it runs on the files directly (no web
// server). Both sides create their own lock first and then look for the other's, so at least one of them sees the
// other: the stdio server backs off to the web server, a starting web server waits before loading any data.
const mcpLockPath = (dataDir) => path.join(dataDir, 'mcp.lock');
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** Pid of a live holder of the mcp lock, or null. A lock that can't be parsed is only stale once it is a few seconds
 *  old (its holder may be writing it right now). */
function mcpHolder(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  let pid;
  try { pid = JSON.parse(text).pid; } catch { /* half-written */ }
  if (Number.isInteger(pid)) return alive(pid) ? pid : null;
  try { return Date.now() - fs.statSync(file).mtimeMs < 5000 ? -1 : null; } catch { return null; }
}

/** Take the mcp lock (waiting for another stdio process that holds it); returns the release function. */
export async function acquireMcpLock(dataDir, { timeoutMs = 30000 } = {}) {
  const file = mcpLockPath(dataDir);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid }), { flag: 'wx' });
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (mcpHolder(file) === null) { fs.rmSync(file, { force: true }); continue; }
      if (Date.now() > deadline) throw new Error(`${file} is held by another process; try again`);
      await delay(50);
    }
  }
  return () => {
    try {
      if (JSON.parse(fs.readFileSync(file, 'utf8')).pid === process.pid) fs.rmSync(file, { force: true });
    } catch { /* already gone */ }
  };
}

/** Wait until no stdio MCP process is editing the files; false on timeout. */
export async function waitForMcpWriters(dataDir, { timeoutMs = 60000 } = {}) {
  const file = mcpLockPath(dataDir);
  const deadline = Date.now() + timeoutMs;
  while (mcpHolder(file) !== null) {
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
