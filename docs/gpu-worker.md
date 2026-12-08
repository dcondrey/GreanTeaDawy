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
- A job larger than RunPod's 10 MB request limit is refused before it is sent.
- The API key is only read from the environment and only sent to RunPod, in the `authorization` header; it never
  appears in logs or error messages.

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
