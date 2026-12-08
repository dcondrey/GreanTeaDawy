# Vocal tools: what each one does, what it does not, and under which licence

Four different operations get confused. The studio keeps them apart in its window, its MCP tools and its replies.

| Operation | What it answers | Tool | Model, where it runs | What it is NOT |
|---|---|---|---|---|
| **Diarization** | Who is active when | *Find speakers*, `diarize_sample` | pyannote segmentation 3.0 + WeSpeaker embeddings (ONNX via sherpa-onnx), on the server | It does not touch the audio. Built for speech; it can mislabel singing. |
| **Diarization routing** | One track per speaker | *Separate into tracks*, `isolate_speakers` | the same, then plain JS gating | The track is the **mixed** recording gated to that person's turns. Where voices overlap, every involved track keeps all of it: those stretches are reported as **unresolved overlap**, never as separated. |
| **Vocal / accompaniment separation** | Voice versus music | *Separate vocals from music*, `separate_vocals` | Spleeter 2-stem int8 (ONNX via sherpa-onnx), on the server, no GPU | Two stems only. Voices that sing together all land in the vocals stem. Stems are estimates with some bleed. |
| **Multi-singer separation** | Each of several simultaneous singers | none | none | **Not available** (see [below](#overlapping-singers-failed)). |
| **Voice conversion** | The same performance in another timbre | *Change a voice*, `convert_voice` | Seed-VC on the [GPU worker](gpu-worker.md) | It does not find or separate anyone: give it one voice. |

## Workflows

**Split a song and keep it in time.** *Separate vocals from music* (or `separate_vocals`) saves two samples in a folder
`Vocals · <name>`: the vocals and the accompaniment, each exactly as long as the source and starting where it starts.
Choose the clip that plays the recording and *Place at the clip, mute the clip*: both stems go on two new tracks at the
clip's position (same start, offset, length, rate, gain and fades) and the source clip is muted, in **one undo step**, so
nothing is counted twice and the original audio is still there. The job runs in the background like a conversion;
*Stop* abandons it (the native model call itself cannot be interrupted, so its result is thrown away and nothing is saved).
`GET /api/separation-jobs` lists a user's jobs after a reload.

**Replace a passage with a converted voice.** In *Change a voice* choose *Replace in* (a clip of the song that plays the
recording), the passage (*From*/*To*, default: what the clip plays), the voice and *Convert*. The result card has
**Original** and **Converted** (each plays just the passage), **Accept** and **Discard**.

- Accept is one undo step made of existing ops: the clip is split at the passage, the original audio of the passage leaves
  the playlist (the sample is untouched; undo brings it back), the converted audio goes in over it, and both joins are
  crossfades in the studio's own fades model (two overlapping clips whose fades span the overlap, 20 ms, log shape,
  centred on the passage's edges; the conversion carries 50 ms of extra audio on each side so there is audio to fade
  into). Other tracks and voices are untouched.
- A job is applied at most once: the new clips' ids derive from the job id, and a second Accept (another tab, a retry, a
  second MCP call) finds them and does nothing. A job cancelled while it ran never produces a result, and a result that
  arrives after the cancel is deleted.
- The new sample records its provenance (`provenance` on the library item): job id, model, device the worker reported
  (`cpu` / `cuda`), settings (pitch shift, steps, reference length, padding), source sample and range, reference sample.
- Nothing is silently shortened: a range past the end of the recording is refused; a passage over 30 s is cut in the
  breaths into parts of at most 30 s and joined again (up to 10 minutes per call). A clip with `rate` other than 1 is
  refused (reset the rate first).
- `convert_voice` with `replace: { clipId }` does the same from Claude, validating the clip and range before the GPU is
  asked for anything.

## Evaluating the separation (D4)

`scripts/eval/separation-eval.mjs` runs the product path (`createSpeech().separate` / `.analyze`, the real worker pool and
model) on mixtures built from clean sources, so the references are exact. Metrics (`scripts/eval/metrics.mjs`, no
dependencies): SI-SDR, SI-SDR improvement over the unprocessed mixture, interference ("crosstalk": the other source's
share inside the estimate, least-squares projection, lower is better) and alignment lag by FFT cross-correlation.

```bash
# fixtures are downloaded outside the repository and pinned by SHA-256 in the script
node scripts/eval/separation-eval.mjs --fixtures /Volumes/C/greanteadawy-cache/fixtures/vocalset \
  --data-dir /Volumes/C/greanteadawy-cache/data --out result.json
```

**Fixtures.** [VocalSet](https://doi.org/10.5281/zenodo.1193957) (Wilkins, Seetharaman, Wahl, Pardo; Zenodo record
1193957; **CC BY 4.0**, verified from the record's metadata): a cappella recordings of 20 professional singers, 44.1 kHz
mono. Used: `female1`, `female2`, `male3` "row, row, row your boat" excerpts and `male3` "dona nobis pacem" (straight
tone). Fetched by HTTP range request from the 2 GB archive into `/Volumes/C/greanteadawy-cache/fixtures/vocalset`, never
into the repository. Attribution: J. Wilkins, P. Seetharaman, A. Wahl, B. Pardo, *VocalSet: A Singing Voice Dataset*, ISMIR 2018.

**Limits of this evidence, stated first.** No openly licensed multitrack with real instruments was obtainable in this
session (MUSDB18-HQ and MedleyDB are not freely redistributable for this use; Cambridge-MT is educational-use only). So
the *accompaniment is synthetic* (a deterministic harmonic pad and plucked bass, `syntheticAccompaniment()`), mixed with a
**real** vocal at 0 dB. The result says how Spleeter separates a real singer from synthetic harmonic music; it does **not**
predict quality on a produced song. Owner action for that: supply stems you are entitled to use (a song's vocal and
backing tracks) and add them to `FIXTURES`; the script and criteria stay the same.

**Pass criteria, fixed before the first run** (also in the script header):

| Case | Criteria |
|---|---|
| vocal + accompaniment | vocals and accompaniment SI-SDRi >= 3 dB each; interference of the other source <= -6 dB in each stem; \|lag\| <= 44 samples (1 ms); output length equals input length |
| alternating singers (no overlap) | each singer's track SI-SDRi >= 6 dB, interference <= -10 dB, \|lag\| <= 44 samples |
| overlapping singers | each singer's best matching output (any stem, any track) SI-SDRi >= 6 dB and interference <= -10 dB; otherwise "overlapping singers are not separated" |

**Results** (2026-12-07, macOS arm64, CPU, Spleeter 2-stem int8 via sherpa-onnx-node 2.0.3):

| Case | Result |
|---|---|
| vocal + accompaniment, f1 vocal 14.2 s | **PASS.** Vocals SI-SDR 10.8 dB (mixture 0.05: +10.8 dB), interference -29.4 dB; accompaniment 10.9 dB (+10.9), -23.9 dB; lag 0 samples; length equal; mix reconstructed to -35.8 dB residual; 0.7 s runtime |
| vocal + accompaniment, m3 "dona" vocal 20.8 s | **PASS.** Vocals +9.8 dB, interference -24.4 dB; accompaniment +9.9 dB, -18.8 dB; lag 0; reconstruction -37.1 dB; 0.35 s |
| alternating singers f1 then m3, `isolate_speakers` (2 speakers) | **PASS.** SI-SDR 20.0 dB and 20.1 dB; interference <= -40 dB; lag 0. Easy case: one female then one male voice, a pause between, no music |
| overlapping singers f1 + m3, same tune, 0 dB | **FAIL, as expected.** Best match for either singer over every stem and track: SI-SDRi -0.19 dB (f1) and -0.05 dB (m3); interference ~0 dB. The vocals stem holds both singers. Diarization (asked for 2 speakers) split the recording into "Speaker 1" 10.7 s and "Speaker 2" 3.3 s with one overlap flag: a partition of time that has nothing to do with the two singers |

So: vocal/accompaniment separation works and stays aligned on this material; routing by diarization works for
alternating, clearly different voices; **overlapping singers are not separated by anything in the studio** and the UI, API
and docs say so. `server/test/separation-quality.test.js` pins the metric definitions and the job behaviour; the real-model
test there runs with `SPEECH_TEST_DATA_DIR=<a DATA_DIR with the vocal model>`.

## Voice conversion measured on CPU (E3)

One real run of the production path (`scripts/eval/voice-run.mjs` -> `convertSampleVoice` -> `gpu.js` -> the worker
container in `GPU_WORKER=local` mode) on **CPU only, in a Linux container (Colima, 9 GB limit, arm64 host, no CUDA)**.
This is **not a CUDA measurement** and says nothing about GPU speed or VRAM.

- Source: VocalSet `female1` "row, row, row your boat" (straight), seconds 1-7 (CC BY 4.0). Reference: `female2` same
  song, 14.08 s voiced. Settings: 30 diffusion steps, pitch shift 0, padding 0. Reported `device`: `cpu`.
- Runtime 417.6 s for 6 s of audio (about 70x real time). Container peak memory 5.64 GB (cgroup `memory.peak`,
  includes page cache).
- Pre-declared criteria (`scripts/eval/voice-eval.mjs` header) all passed: length exact (264600 samples); median F0 error
  9.3 cents (p90 46.5), 97.8% of voiced frames kept; 5 of 5 source onsets matched within 50 ms, median 5.0 ms;
  WeSpeaker cosine to the reference 0.395 -> 0.746 (the converted voice moved toward the reference; this model is
  speaker-, not singer-aware, so it is a sanity check only).
- Re-run 2026-12-07 on an image rebuilt from the committed `workers/gpu/` (`docker build -t greanteadawy-gpu:committed
  workers/gpu`), same fixture and settings: 260.2 s (about 43x real time), container peak 3.95 GB, median F0 error
  10.6 cents (p90 39.8), 98.8% voiced frames kept, onsets 5/5 (median 5.0 ms), cosine to the reference 0.395 -> 0.714,
  RMS ratio 1.00, all criteria pass. Runtimes vary with host load.
- Not measured: CUDA runtime/VRAM, a passage longer than 6 s, listening quality (the metrics do not judge
  naturalness). The sample is one singer pair; do not generalise.

## Overlapping singers: FAILED

Evidence: the table above (diarization and Spleeter both leave two simultaneous singers together). Options looked at, with
licences from the repositories' licence files and model cards (checked 2026-12-07):

| Option | Code | Weights | Why not integrated |
|---|---|---|---|
| Demucs (adefossez/demucs fork; facebookresearch archived 2024-04) | MIT (verified) | not re-checked | Vocals/drums/bass/other stems: no per-singer stems |
| Mel-Band / BS-RoFormer vocal models (ZFTurbo training repo MIT, lucidrains MIT) | MIT | community checkpoints, licence often unstated (the vocal checkpoint card checked has none) | Vocals versus rest, again not per singer; weights provenance unclear; large downloads |
| UVR karaoke / lead-backing models (Anjok07/ultimatevocalremovergui MIT) | MIT | per-checkpoint, mostly unstated | Lead versus backing vocal only (two roles, not arbitrary singers); provenance unclear |
| Speech target-speaker extraction: WeSep (Apache-2.0), SpeechBrain SepFormer (Apache-2.0, `sepformer-libri2mix` / `wsj02mix` cards say Apache-2.0) | Apache-2.0 | Apache-2.0 on the card, but trained on Libri2Mix / WSJ0-2mix (WSJ0 is LDC-licensed) | Trained on speech mixtures; no singing evidence; the right fix would be to test it on this fixture, which needs a new multi-hundred-MB download and a PyTorch worker job kind |
| Choir / ensemble separation research code | unstated | not released | not maintained |

None is both singing-capable for simultaneous singers and cleanly licensed with released weights, and testing one needs a
new model download and worker job. Status: **FAILED** for integration (no fake). What exists instead: diarization routing
for non-overlapping turns, vocal/accompaniment separation, and honest flags on overlaps. Owner decision if this matters:
supply a rights-cleared choir/duet fixture with stems, then evaluate WeSep or a fine-tuned SepFormer against it with
`separation-eval.mjs` before any integration.

## Licence assessment

Code licence, weights licence, training data and redistribution are separate questions. "Verified" means read from the
repository's licence file via the GitHub API or the Hugging Face model card API on 2026-12-07; anything else is marked.
This is an engineering inventory, **not legal advice**.

| Model | Code licence | Weights licence | Training data | Redistribution in this project |
|---|---|---|---|---|
| **Spleeter** 2-stem (`deezer/spleeter`; int8 ONNX conversion from k2-fsa/sherpa-onnx releases) | MIT (verified) | Distributed with the MIT repository; the ONNX/int8 conversion by sherpa-onnx (Apache-2.0 repository, verified) has no separate licence text of its own: treat as MIT, not separately verified | Deezer's in-house dataset per the Spleeter paper (not re-verified here); not released | Not bundled. Downloaded on request into `DATA_DIR/models`, size and SHA-256 checked (`speech/models.js`) |
| **pyannote segmentation 3.0** | pyannote-audio MIT (verified) | MIT per the model card (verified); the card is **gated** (accept-to-download, contact details shared) and the studio fetches a sherpa-onnx conversion hosted on GitHub instead | A mix of public diarization corpora per the model card (list not retrievable here: gated); each corpus has its own licence: **unverified** | Not bundled; per-user download |
| **WeSpeaker ResNet34 (VoxCeleb)** | wenet-e2e/wespeaker Apache-2.0 (verified) | CC-BY-4.0 per the card (verified): needs attribution | VoxCeleb2 dev, 5994 speakers (card, verified). VoxCeleb is built from YouTube videos; its terms are not a clean-room licence: **a risk to review before commercial redistribution of the weights** | Not bundled. Note: the sherpa-onnx release asset was re-uploaded on 2026-12-07 (26,530,550 to 26,530,589 bytes); the pin in `speech/models.js` was updated to the new SHA-256, which matches GitHub's own asset digest |
| **Montreal Forced Aligner English acoustic model + lexicon** (v3.1.0, via sherpa-onnx `fa-models`) | MFA MIT (verified) | mfa-models CC-BY-4.0 (verified: needs attribution); the lexicon (MFA English dictionary) has its own terms: not verified | Public English speech corpora (documentation of the specific v3.1.0 model not re-read): unverified | Not bundled; per-user download |
| **Seed-VC** `Plachtaa/seed-vc` at commit `51383efd`, singing model `DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth` | **GPL-3.0** (verified; repository archived, last push 2025-04-20) | `Plachta/Seed-VC` on Hugging Face: **gpl-3.0** (verified) | Not stated in the README as retrieved: unknown. A voice cloning model: use only reference voices you are authorised to use | The worker image contains GPL code and weights; see [the boundary](#the-seed-vc-gpl-boundary) |
| **Whisper-small** (speech tokenizer inside Seed-VC) | `openai/whisper` MIT (verified) | `openai/whisper-small` card says **apache-2.0** (verified); both permissive | 680k hours of weakly supervised web audio per OpenAI (not re-verified) | In the worker image only |
| **RMVPE** `rmvpe.pt` (pitch, from `lj1995/VoiceConversionWebUI`) | RVC repository MIT (verified) | HF repository card: MIT (verified; the repository is a bundle of many files under one blanket label) | Not stated: unverified | In the worker image only; a pickle, SHA-256 pinned in `fetch_models.py` |
| **CAM++** `campplus_cn_common.bin` (`funasr/campplus`) | FunASR / 3D-Speaker Apache-2.0 (3D-Speaker verified) | apache-2.0 per the card (verified) | Chinese-language speaker data per the file name (`cn_common`); not stated further: unverified | In the worker image only; a pickle, SHA-256 pinned |
| **BigVGAN v2** `nvidia/bigvgan_v2_44khz_128band_512x` | NVIDIA/BigVGAN MIT (verified) | MIT per the card (verified) | "Large-scale training" per the card; composition not re-read: unverified | In the worker image only |

Everything above is downloaded by the person who installs the optional feature; nothing is committed to the repository.
Checkpoints that are pickles (`.pt`/`.pth`/`.bin`) are only loaded after their SHA-256 matches (`workers/gpu/fetch_models.py`),
so a changed upstream file fails the image build instead of being run.

### The Seed-VC GPL boundary

- The studio is MIT and contains no Seed-VC code and no GPL dependency (a search of `server/`, `client/` and `packages/` finds only
  the names in comments and messages; no `package.json` lists a GPL package), and the worker is reached only over HTTP with JSON jobs (`server/src/gpu.js`).
- The **worker image** is a different matter. It contains Seed-VC (GPL-3.0), `seedvc.py` (GPL-3.0-or-later, written to drive
  it) and GPL-3.0 weights. An image built from `workers/gpu/` is GPL-3.0 as a whole. **Publishing such an image (Docker
  Hub, a registry RunPod pulls from) is distribution**: the corresponding source must be offered (this folder, the pinned
  Seed-VC commit and `fetch_models.py`'s revisions) and the GPL notice kept. Running the image yourself, on your own
  machine or your own RunPod account, is not distribution.
- Separating the processes does **not** by itself make the combination exempt. The GPL FAQ treats programs that
  communicate at arm's length (sockets, pipes, command lines) as normally separate works, but says that exchanging
  complex internal data structures can make them one. The studio sends a WAV and a few integers and reads a WAV; that
  points to separate programs, yet whether it is *legally* settled is a question for the owner's counsel, not something
  HTTP resolves. The studio's own licence is not changed by this document.
- GPL-3.0 has no network clause (AGPL does): offering conversion as a hosted service does not by itself trigger source
  duties for the worker; distributing the image does.
- Owner actions before releasing a public image: put the GPL-3.0 text and the source offer in the image
  (`workers/gpu/Dockerfile` already notes the licence), publish the source of the exact build, and obtain legal review of
  the boundary. Until then keep images private (your own RunPod registry).
- Maintenance risk: the upstream repository is archived; the studio pins its commit and checkpoint hashes, so it neither
  breaks nor improves. A replacement is only worth considering for a concrete reason (quality, licence); none was found.
