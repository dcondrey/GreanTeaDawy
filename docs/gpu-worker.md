# The GPU worker

Some jobs need models too heavy for the studio's own computer (voice conversion is the first). They run on
a **GPU worker**: a small container (`workers/gpu/`) that takes JSON jobs. It runs either as a
[RunPod Serverless](https://docs.runpod.io/serverless/overview) endpoint (a GPU in the cloud, paid per second of use on
your RunPod account) or on this computer with Docker (no GPU needed for the jobs that don't use one, and nothing to pay).

The studio only sends jobs and reads their results; the worker never connects back to the studio, so a studio behind a
home router works too. Without a GPU worker everything else works as before.

Jobs today: `echo` (what runs the worker: a connection check), `gain` (a WAV made louder or quieter: the smallest
real audio round trip) and [`voice-convert`](#voice-convert). Audio travels inside the job as a base64 16-bit PCM WAV
(1–8 channels, 8–192 kHz; the multichannel WAVs the studio writes included), at most 7 MB per WAV; longer audio is sent
in parts.

## On this computer

```bash
docker build -t greanteadawy-gpu workers/gpu
docker run --rm -p 127.0.0.1:8000:8000 greanteadawy-gpu python -u handler.py --rp_serve_api --rp_api_host 0.0.0.0
```

Then start the studio with `GPU_WORKER=local` (and `GPU_WORKER_URL` if the container isn't at `http://127.0.0.1:8000`).
The startup log says `GPU worker: the worker container at …`. `GPU_WORKER_URL=http://127.0.0.1:8000 npm test -w server`
also runs the test that sends real jobs to it.

## On RunPod Serverless

1. Build the image for RunPod's machines on a CUDA PyTorch base and push it to a registry RunPod can pull from (e.g.
   Docker Hub): `docker build --platform linux/amd64 --build-arg
   BASE_IMAGE=pytorch/pytorch:2.4.0-cuda12.4-cudnn9-runtime -t <you>/greanteadawy-gpu workers/gpu && docker push
   <you>/greanteadawy-gpu`. (This CUDA build has not been run on RunPod yet.)
2. In the RunPod console, create a **Serverless** endpoint from that image (queue-based). Its id is in the endpoint's
   URL and overview.
3. Create an API key in the RunPod console and start the studio with
   `GPU_WORKER=runpod RUNPOD_ENDPOINT_ID=<id> RUNPOD_API_KEY=<key>`.

How the studio uses the endpoint:

- It sends each job once (`/run`) and then asks for its state (`/status`) every 0.5–5 s. It never sends a job again
  after a network error, because RunPod would run and bill it twice.
- A job that is still queued or running after `GPU_TIMEOUT_SEC` (default 600) is cancelled (`/cancel`), and so is a job
  whose request was stopped.
- A job larger than RunPod's 10 MB request limit is refused before it is sent. The limit is checked on the JSON
  actually sent (audio as base64 plus the `policy`); the largest voice job (30 s part + 25 s reference) is about 6 MB.
- If the reply to `/run` is lost (network error, or a 200 without a job id) the job may exist on RunPod with an unknown
  id: the studio reports "it may still be running; it was NOT submitted again" and does not guess. Look at the
  endpoint's requests in the RunPod console.
- At the deadline one last status read rescues a job that finished meanwhile; otherwise it is cancelled once. A job
  RunPod already ended (failed, cancelled, timed out, expired) is not cancelled again. Error text is cut to one line,
  long base64 runs in it are replaced, and neither audio nor the key is logged.
- The API key is only read from the environment and only sent to RunPod, in the `authorization` header; it never
  appears in logs or error messages.
- The studio allows 3 running conversions per user (REST, MCP and the studio window share the cap) and 2 vocal
  separations; a cancelled job never turns into a result, and a result that arrives after the cancel is deleted.
  The container started with `GPU_WORKER=local` has no `/cancel`: Stop only abandons the request.
- All of this is tested against a **mocked provider** (`server/test/gpu.test.js`, `voice.test.js`). That proves the
  studio's handling of edge cases, not that RunPod or a CUDA GPU runs the model.

## voice-convert

What *Change voice…* and `convert_voice` send, one part at a time: `{"kind": "voice-convert", "audio": …, "voice": …,
"steps": 4–100 (default 30), "pitchShift": -24–24, "autoPitch": false}`. `audio` is a passage (mono, 44.1 kHz, at most
30 s) and `voice` the new voice (mono, 44.1 kHz, 1–30 s; past 25 s is not used). The reply's `audio` is the passage in
that voice, mono at 44.1 kHz, as long as `audio` less what is past its last whole 512-sample frame. The studio sends only
the voiced stretches of a passage, cut into parts in its breaths, and joins the results at the passage's own loudness.

It runs [Seed-VC](https://github.com/Plachtaa/seed-vc)'s 44.1 kHz singing model (zero-shot and pitch-conditioned:
Whisper-small hears the words, RMVPE the melody, CAM++ the voice, BigVGAN v2 makes the sound). The image build fetches
Seed-VC at a fixed commit and the weights at fixed revisions, each checked against its SHA-256 (`fetch_models.py`,
2.4 GB; the CPU image is 6.7 GB), so a job never touches the network. The first job loads the models; the worker keeps
them and converts one passage at a time. The melody stays within a few cents. A pitch the model can't sing (outside
50–1100 Hz after `pitchShift`) is held at the edge, and large shifts don't fully hold: +12 semitones on a voice singing
around 450 Hz came out only partly an octave up. `autoPitch` (the new voice's register) is the better way to change
range.

**Licence.** Seed-VC is GPL-3.0. `handler.py` and `fetch_models.py` are MIT like the studio. `seedvc.py`, which drives
Seed-VC, is GPL-3.0-or-later. An image built from this folder contains Seed-VC and is GPL-3.0 as a whole: whoever
distributes such an image must offer its source (this folder and Seed-VC's commit). The studio never contains or loads
Seed-VC.

**Without a GPU** (measured on Docker in a 4-CPU VM on an Apple Silicon Mac, with other work running): a 14.6 s sung
phrase against a 7 s voice took 252 s at 10 steps and 440 s at 30 steps, so 17–30 times as long as the audio. Loading
the models took about 45 s more. Expect several minutes per part, and more with a longer voice reference, which shares
the model's 30 s window: with the 15 s the studio sends by default, a 29 s part at 10 steps was still running after
12 minutes. Memory peaked at 6 GB; give Docker 8 GB. With `GPU_WORKER=local`, the per-job timeout (`GPU_TIMEOUT_SEC`)
defaults to an hour, and *Stop* only drops the request: the container has no `/cancel`, so it finishes the part it is
on, and the next conversion waits for it. **With a GPU** it is much faster, but this has not been measured yet, and
the CUDA image has not been run on RunPod.

## The worker

`workers/gpu/handler.py` is a [runpod-python](https://github.com/runpod/runpod-python) handler (MIT). A job is
`{"kind": …, …}`; bad input raises, so the job fails with that message. To add a job, add a function to `JOBS`, and
have it check every field it reads and the size of any audio. `test_input.json` is what the handler runs when you start
it with no arguments. `BASE_IMAGE` (a build argument) needs Python 3.11+ and pip; on a PyTorch CUDA runtime image
(see above) the worker uses the GPU, half precision included. The weights layer is built before the handler is copied
in, so changing `handler.py` or `seedvc.py` rebuilds in seconds; changing `fetch_models.py` downloads the weights again.

## Owner runbook: first live CUDA test

**Status: not run. Live CUDA execution is NOT verified** (no RunPod endpoint was created, nothing was uploaded or billed
while this was written). Everything below needs your explicit go-ahead, your RunPod account and your money. Nothing in
the repository runs it for you.

1. **Image.** On a machine with Docker (the build downloads about 2.4 GB of weights, each SHA-256 checked, and Seed-VC at a
   pinned commit; the result is GPL-3.0, so keep it in a *private* registry until the licence review in
   [vocal-tools.md](vocal-tools.md#the-seed-vc-gpl-boundary)):
   ```bash
   docker build --platform linux/amd64 --build-arg BASE_IMAGE=pytorch/pytorch:2.4.0-cuda12.4-cudnn9-runtime \
     -t <registry>/<you>/greanteadawy-gpu:0.1 workers/gpu
   docker login <registry> && docker push <registry>/<you>/greanteadawy-gpu:0.1
   ```
   Registry credentials (for a private image) go into RunPod's *Container Registry Auth*, not into the repository.
2. **Endpoint** (RunPod console, Serverless, queue-based): that image; GPU: one 24 GB class card (RTX 4090 / A5000 / L4).
   The CPU run peaked at 4-6 GB of RAM and the model set is about 2.4 GB of weights, so 16 GB of VRAM should be enough, but
   **VRAM use has not been measured**: watch it in the first run. Active workers 0, max workers 1, idle timeout 5 s,
   execution timeout 300 s, no network volume (the weights are in the image; expect a cold start of a few minutes to pull
   a 7+ GB image). Set a **spend limit** on the account before starting.
3. **Studio environment** (names only; put the values in the shell, never in a file in the repository):
   `GPU_WORKER=runpod`, `RUNPOD_ENDPOINT_ID`, `RUNPOD_API_KEY`, optionally `GPU_TIMEOUT_SEC` (default 600; use 300).
4. **Fixture.** One 6 s passage and a reference you are entitled to send to a third party. The CC-BY-4.0
   [VocalSet](https://doi.org/10.5281/zenodo.1193957) excerpts used by `scripts/eval/` qualify
   (`female1/excerpts/straight/f1_row_straight.wav`, seconds 1 to 7, reference `female2/.../f2_row_straight.wav`; they are
   not in the repository: see vocal-tools.md for how they are fetched and checked).
5. **Run** (bills a few GPU seconds plus the cold start; at 24 GB-class prices that is cents, but check the price you see):
   ```bash
   GPU_WORKER=runpod RUNPOD_ENDPOINT_ID=... RUNPOD_API_KEY=... node scripts/eval/voice-run.mjs \
     --data-dir "$(mktemp -d)" --source f1_row_straight.wav --voice f2_row_straight.wav --start 1 --end 7 --out cuda.wav
   node scripts/eval/voice-eval.mjs --source f1_row_straight.wav --source-start 1 --source-end 7 --converted cuda.wav \
     --reference f2_row_straight.wav --data-dir <DATA_DIR with the WeSpeaker model>
   ```
6. **Pass criteria.** The run's JSON reports `"device":"cuda"` (the worker reports it; `cpu` means the endpoint got no GPU);
   `voice-eval` passes every check in its header (exact length, finite and unclipped, median F0 error <= 100 cents with
   >= 80% of voiced frames kept, onsets within 50 ms, similarity gain >= 0.05); total time under 120 s after the cold
   start; the endpoint shows one request, COMPLETED, and a bill matching a few seconds.
7. **Logs.** RunPod console, endpoint, *Requests* and *Logs* (worker stdout, one line per job; the handler never prints
   audio); the studio's server log (job failures, never audio or the key); `--out` file and the JSON line from
   `voice-run.mjs`.
8. **Teardown.** Set the endpoint's max workers to 0 or delete it; delete the API key; check *Billing* shows no running
   pod and the expected charge; delete the image from the registry if it is not meant to stay.

Until step 6 passes, treat RunPod execution as `BLOCKED_EXTERNAL`: the code path is exercised against a mocked
provider and against the same container on CPU, which is not the same thing.
