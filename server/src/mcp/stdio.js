#!/usr/bin/env node
// GreanTeaDawy MCP server over stdio (for Claude Desktop / Claude Code).
//
// If the GreanTeaDawy web server is running (GREANTEADAWY_URL, default http://127.0.0.1:3001),
// tool calls are forwarded to it so edits appear live in the browser. Authenticate with your
// personal API token (GREANTEADAWY_TOKEN, from Studio → Settings → API & MCP); without a token the
// server must allow "MCP without token".
// If the web server isn't running, it falls back to editing the project files on disk directly.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer } from './tools.js';
import { createLocalBackend, createRemoteBackend } from '../backend.js';
import { ProjectStore } from '../store.js';
import { SampleLibrary } from '../samples.js';
import { UserStore } from '../auth/users.js';
import { loadConfig, loadDotEnv } from '../config.js';
import { acquireMcpLock, serverClaim } from '../lockfile.js';

const log = (...a) => console.error('[greanteadawy-mcp]', ...a); // stdout is reserved for MCP messages

async function serverReachable(url) {
  try {
    const res = await fetch(`${url.replace(/\/$/, '')}/api/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

const refused = (e) => e?.cause?.code === 'ECONNREFUSED' || e?.code === 'ECONNREFUSED';

/** Backend that prefers the live server, re-checking periodically so starting the server later just works.
 *  Local calls run under the data directory's mcp lock and only while no web server claims it (lockfile.js), so a
 *  server starting mid-call waits for the call, and a call starting while the server loads goes to the server. */
export function createAutoBackend(url, token, localFactory, { dataDir, reachable = serverReachable, waitMs = 30000 } = {}) {
  const remote = createRemoteBackend(url, { token });
  let lastCheck = 0;
  let live = false;
  async function isLive() {
    const now = Date.now();
    if (now - lastCheck > 3000) {
      live = await reachable(url);
      lastCheck = now;
    }
    return live;
  }
  async function waitForServer() {
    const deadline = Date.now() + waitMs;
    while (!(await reachable(url))) {
      if (Date.now() > deadline) throw new Error('The GreanTeaDawy web server is starting but not answering yet; try again.');
      await new Promise((r) => setTimeout(r, 250));
    }
    live = true;
    lastCheck = Date.now();
  }
  // A fresh load for every call, inside the lock: the files may have changed since the last call (the web server ran
  // in between, or another stdio process edited them), and an old sample index in memory would overwrite that.
  // Calls of this process serialize on the lock too (acquireMcpLock waits for any live holder).
  async function runLocal(prop, args) {
    const release = await acquireMcpLock(dataDir);
    try {
      if (!(await serverClaim(dataDir))) return await (await localFactory())[prop](...args);
    } finally {
      release();
    }
    await waitForServer();
    return remote[prop](...args);
  }
  return new Proxy({}, {
    get(_, prop) {
      if (prop === 'describeSample') return remote.describeSample;
      if (prop === 'then') return undefined;
      return async (...args) => {
        if (!(await isLive())) return runLocal(prop, args);
        try {
          return await remote[prop](...args);
        } catch (e) {
          // only a refused connection proves the request never arrived: after a reset mid-request the server may
          // already have applied it, and running it again (locally or remotely) would apply the edit twice
          if (refused(e)) {
            lastCheck = 0;
            if (!(await isLive())) return runLocal(prop, args);
            return remote[prop](...args);
          }
          throw e;
        }
      };
    }
  });
}

/** Builds a local backend from the files as they are now (called for every local call, under the mcp lock). */
export function localFactory(dataDir, token) {
  return async () => {
    const users = await new UserStore(dataDir).init();
    const user = token ? users.findByToken(token) : users.settings.mcpWithoutToken ? users.mcpDefaultUser() : null;
    if (!user) {
      throw new Error(token
        ? 'GREANTEADAWY_TOKEN is not valid for this data directory.'
        : users.count() ? 'Set GREANTEADAWY_TOKEN (Studio → Settings → API & MCP): this server requires a token.' : 'No account exists yet: start the web server and create one first.');
    }
    const store = await new ProjectStore(dataDir, { saveDelay: 0, cache: false }).init();
    const samples = await new SampleLibrary(dataDir).init();
    return createLocalBackend({ store, samples, users, user });
  };
}

async function main() {
  loadDotEnv();
  const config = loadConfig();
  const url = process.env.GREANTEADAWY_URL || `http://127.0.0.1:${config.port}`;
  const token = process.env.GREANTEADAWY_TOKEN || '';
  let announced = false;
  const local = localFactory(config.dataDir, token);
  const backend = createAutoBackend(url, token, async () => {
    if (!announced) log(`web server not reachable at ${url}; editing files in ${config.dataDir} directly`);
    announced = true;
    return local();
  }, { dataDir: config.dataDir });
  const server = createMcpServer(backend);
  await server.connect(new StdioServerTransport());
  log(`ready (server: ${url}${token ? ', using API token' : ''})`);
}

// run as a program (also through the npm bin symlink), not when a test imports createAutoBackend
const isMain = (() => { try { return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href; } catch { return false; } })();
if (isMain) main().catch((e) => {
  log('fatal', e);
  process.exit(1);
});
