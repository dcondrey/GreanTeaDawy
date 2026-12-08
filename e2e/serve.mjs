// Starts a throwaway GreanTeaDawy server (fresh data dir) for the Playwright end-to-end tests.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/src/index.js';
import { loadConfig } from '../server/src/config.js';

const port = Number(process.env.E2E_PORT || 3199);
const dataDir = path.join(os.tmpdir(), `greanteadawy-e2e-${port}`);
fs.rmSync(dataDir, { recursive: true, force: true });

// A stand-in for the GPU worker's local server (docs/gpu-worker.md): voice-convert answers with the audio it was sent,
// so the studio's side of voice conversion runs for real without a model
const gpu = http.createServer((req, res) => {
  const parts = [];
  let size = 0;
  req.on('data', (b) => { size += b.length; if (size <= 20 * 1024 * 1024) parts.push(b); });
  req.on('end', () => {
    const { input } = JSON.parse(Buffer.concat(parts).toString() || '{}');
    const reply = req.url === '/runsync' && input?.kind === 'voice-convert'
      ? { status: 'COMPLETED', output: { kind: 'voice-convert', audio: input.audio, sampleRate: 44100, channels: 1 } }
      : { status: 'FAILED', error: JSON.stringify({ error_message: `unknown job kind '${input?.kind}'` }) };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
  });
});
await new Promise((resolve) => gpu.listen(0, '127.0.0.1', resolve));
// E2E_GPU_WORKER_URL points at a real worker container instead (e2e/voice-real.spec.js; never set in the normal gate)
const workerUrl = process.env.E2E_GPU_WORKER_URL || `http://127.0.0.1:${gpu.address().port}`;
const env = { ...process.env, HOST: '127.0.0.1', PORT: String(port), GPU_WORKER: 'local', GPU_WORKER_URL: workerUrl };
const { server } = await createServer({ ...loadConfig(env), dataDir });
server.listen(port, '127.0.0.1', () => console.log(`e2e server on http://127.0.0.1:${port} (data: ${dataDir})`));

const stop = () => {
  server.close();
  gpu.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
