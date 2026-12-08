// Runs the studio's own conversion path (voiceConvert.js -> gpu.js -> a worker container's /runsync) on files, then
// writes the converted WAV for voice-eval.mjs. Nothing is sent anywhere but GPU_WORKER_URL (a container on this computer).
//   GPU_WORKER_URL=http://127.0.0.1:8000 node scripts/eval/voice-run.mjs --data-dir <tmp DATA_DIR> --source a.wav \
//     --voice b.wav --start 1 --end 7 [--steps 30 --pitch-shift 0 --padding 0] --out out.wav
// GPU_WORKER=runpod RUNPOD_ENDPOINT_ID=... RUNPOD_API_KEY=... (names only here; the values stay in the environment) sends the
// same job to RunPod instead: that BILLS and uploads the audio, so it is the owner's first-live-test step in
// docs/gpu-worker.md and nothing else should run it.
import fs from 'node:fs';
import { SampleLibrary } from '../../server/src/samples.js';
import { createGpuClient } from '../../server/src/gpu.js';
import { convertSampleVoice } from '../../server/src/voiceConvert.js';

const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const runpod = process.env.GPU_WORKER === 'runpod';
const gpu = createGpuClient({
  mode: runpod ? 'runpod' : 'local', url: process.env.GPU_WORKER_URL, endpointId: process.env.RUNPOD_ENDPOINT_ID, apiKey: process.env.RUNPOD_API_KEY,
  timeoutMs: Number(arg('--timeout', runpod ? 300 : 3600)) * 1000
});
const samples = await new SampleLibrary(arg('--data-dir')).init();
const add = (file, name) => samples.add({ buffer: fs.readFileSync(file), originalName: `${name}.wav`, mime: 'audio/wav', ownerId: 'eval', name });
const [src, voice] = [await add(arg('--source'), 'source'), await add(arg('--voice'), 'voice')];
const t0 = Date.now();
const r = await convertSampleVoice({
  samples, gpu, userId: 'eval', sampleId: src.id, onProgress: (p) => console.error(`${((Date.now() - t0) / 1000).toFixed(0)} s: ${p.message}`),
  body: { voiceSampleId: voice.id, start: Number(arg('--start', 0)), end: arg('--end') ? Number(arg('--end')) : undefined, steps: Number(arg('--steps', 30)), pitchShift: Number(arg('--pitch-shift', 0)), padding: Number(arg('--padding', 0)) }
});
fs.copyFileSync(samples.filePath(r.sample.id, 'eval'), arg('--out'));
console.log(JSON.stringify({ seconds: (Date.now() - t0) / 1000, parts: r.parts, voicedSeconds: r.voicedSeconds, voiceSeconds: r.voiceSeconds, device: r.device, model: r.model, range: r.range, span: [r.start, r.end] }));
