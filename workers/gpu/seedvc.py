# SPDX-License-Identifier: GPL-3.0-or-later
"""Seed-VC singing voice conversion for GreanTeaDawy's GPU worker.

Seed-VC (https://github.com/Plachtaa/seed-vc) is GPL-3.0. This file follows its inference.py with the 44.1 kHz
F0-conditioned model, and is GPL-3.0-or-later like it; the worker image that contains Seed-VC is GPL-3.0 as a whole
(docs/gpu-worker.md). It differs from inference.py where the worker needs it to:

- the models load once, from the files fetch_models.py pinned and checked, and never from the network;
- a CPU runs everything in full precision (half precision there is slow or has no kernels);
- audio comes in and goes out as arrays, never through files;
- a passage with no pitched voice in it (whispered, breathy) keeps its unvoiced pitch track, where inference.py stops on
  the median of no frames.
"""

import os
import sys
import threading

import numpy as np
import torch
import torchaudio
import yaml
from huggingface_hub import hf_hub_download

from fetch_models import MODELS

RATE = 44100
HOP = 512
CONTEXT = RATE // HOP * 30  # frames of reference and passage the model attends to at once
OVERLAP = 16  # frames shared by consecutive windows of a long passage, cross-faded
MAX_SOURCE = 30 * RATE  # Whisper hears 30 s at a time
MAX_REFERENCE = 25 * RATE
CFG_RATE = 0.7
CHECKPOINT = "DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth"
CONFIG = "config_dit_mel_seed_uvit_whisper_base_f0_44k.yml"
SILENT = 1e-4  # peak below which a passage is silence (-80 dBFS): nothing to convert
F0_MIN, F0_MAX = 50.0, 1100.0  # modules/length_regulator.py f0_min / f0_max

SEED_VC_DIR = os.environ.get("SEED_VC_DIR", "/opt/seed-vc")
sys.path.insert(0, SEED_VC_DIR)
from modules.audio import mel_spectrogram  # noqa: E402
from modules.bigvgan import bigvgan  # noqa: E402
from modules.campplus.DTDNN import CAMPPlus  # noqa: E402
from modules.commons import build_model, load_checkpoint, recursive_munch  # noqa: E402
from modules.rmvpe import RMVPE  # noqa: E402
from transformers import AutoFeatureExtractor, WhisperModel  # noqa: E402


def model_file(repo, name):
    """A file fetch_models.py fetched, at its pinned revision."""
    for r, revision, where, files in MODELS:
        if r == repo and name in files:
            cache = os.path.join(SEED_VC_DIR, "checkpoints") if where == "seed-vc" else os.environ["HF_HUB_CACHE"]
            return hf_hub_download(repo_id=repo, filename=name, revision=revision, cache_dir=cache,
                                   local_files_only=True)
    raise ValueError(f"{repo}/{name} is not in the image: rebuild it (fetch_models.py)")


def model_folder(repo):
    """The folder of a repository fetch_models.py fetched (what from_pretrained loads)."""
    for r, _, _, files in MODELS:
        if r == repo:
            return os.path.dirname(model_file(repo, next(iter(files))))
    raise ValueError(f"{repo} is not in the image: rebuild it (fetch_models.py)")


def crossfade(tail, head):
    """`head` with `tail` faded out over its start (equal power, as inference.py)."""
    n = min(len(tail), len(head))
    out = head.copy()
    t = np.linspace(0, np.pi / 2, len(tail))[:n]
    out[:n] = head[:n] * np.sin(t) ** 2 + tail[:n] * np.cos(t) ** 2
    return out


class SeedVC:
    def __init__(self, device):
        self.device = device
        self.half = device.type == "cuda"
        with open(model_file("Plachta/Seed-VC", CONFIG)) as f:
            config = yaml.safe_load(f)
        params = recursive_munch(config["model_params"])
        params.dit_type = "DiT"
        pre = config["preprocess_params"]
        if pre["sr"] != RATE or pre["spect_params"]["hop_length"] != HOP:
            raise ValueError("unexpected Seed-VC model: rebuild the image")
        self.model, _, _, _ = load_checkpoint(build_model(params, stage="DiT"), None,
                                              model_file("Plachta/Seed-VC", CHECKPOINT), load_only_params=True,
                                              ignore_modules=[], is_distributed=False)
        for key in self.model:
            self.model[key].eval()
            self.model[key].to(device)
        self.model.cfm.estimator.setup_caches(max_batch_size=1, max_seq_length=8192)
        spect = pre["spect_params"]
        self.mel_args = {
            "n_fft": spect["n_fft"], "win_size": spect["win_length"], "hop_size": HOP, "num_mels": spect["n_mels"],
            "sampling_rate": RATE, "fmin": spect.get("fmin", 0),
            "fmax": None if spect.get("fmax", "None") == "None" else 8000, "center": False,
        }

        whisper = model_folder(params.speech_tokenizer.name)
        self.whisper = WhisperModel.from_pretrained(
            whisper, torch_dtype=torch.float16 if self.half else torch.float32).to(device)
        del self.whisper.decoder
        self.features = AutoFeatureExtractor.from_pretrained(whisper)

        self.campplus = CAMPPlus(feat_dim=80, embedding_size=192)
        self.campplus.load_state_dict(torch.load(model_file("funasr/campplus", "campplus_cn_common.bin"),
                                                 map_location="cpu"))
        self.campplus.eval().to(device)

        self.vocoder = bigvgan.BigVGAN.from_pretrained(model_folder(params.vocoder.name), use_cuda_kernel=False)
        self.vocoder.remove_weight_norm()
        self.vocoder = self.vocoder.eval().to(device)

        self.rmvpe = RMVPE(model_file("lj1995/VoiceConversionWebUI", "rmvpe.pt"), is_half=False, device=device)

    def content(self, wave16k):
        """Whisper's encoding of at most 30 s of 16 kHz audio: what is sung, without who sings it."""
        inputs = self.features([wave16k[0].cpu().numpy()], return_tensors="pt", return_attention_mask=True,
                               sampling_rate=16000)
        features = self.whisper._mask_input_features(inputs.input_features, attention_mask=inputs.attention_mask)
        out = self.whisper.encoder(features.to(self.device, self.whisper.encoder.dtype), head_mask=None,
                                   output_attentions=False, output_hidden_states=False, return_dict=True)
        return out.last_hidden_state.to(torch.float32)[:, :wave16k.size(-1) // 320 + 1]

    def pitch(self, wave16k):
        return torch.from_numpy(self.rmvpe.infer_from_audio(wave16k[0], thred=0.03)).float().to(self.device)[None]

    @torch.inference_mode()
    def convert(self, source, reference, steps, pitch_shift=0, auto_pitch=False):
        """`source` (at most 30 s) sung in the voice of `reference` (past 25 s is not used): float32 mono arrays at
        44.1 kHz in, one out, as long as `source` less what is past its last whole frame (under 512 samples).
        `auto_pitch` moves the melody to the reference's register; `pitch_shift` then moves it by semitones."""
        if len(source) > MAX_SOURCE:
            raise ValueError("the passage is longer than 30 s: send it in parts")
        frames = len(source) // HOP
        if frames < 2 or np.abs(source).max() < SILENT:
            return np.zeros(frames * HOP, np.float32)
        src = torch.from_numpy(np.ascontiguousarray(source, np.float32))[None].to(self.device)
        ref = torch.from_numpy(np.ascontiguousarray(reference[:MAX_REFERENCE], np.float32))[None].to(self.device)
        src16 = torchaudio.functional.resample(src, RATE, 16000)
        ref16 = torchaudio.functional.resample(ref, RATE, 16000)
        mel = mel_spectrogram(src, **self.mel_args)
        mel2 = mel_spectrogram(ref, **self.mel_args)
        fbank = torchaudio.compliance.kaldi.fbank(ref16, num_mel_bins=80, dither=0, sample_frequency=16000)
        style = self.campplus((fbank - fbank.mean(dim=0, keepdim=True))[None])

        f0_ref, f0 = self.pitch(ref16), self.pitch(src16)
        voiced, ref_voiced = f0 > 1, f0_ref > 1
        if auto_pitch and voiced.any() and ref_voiced.any():
            log_f0 = torch.log(f0[voiced] + 1e-5)
            f0[voiced] = torch.exp(log_f0 - log_f0.median() + torch.log(f0_ref[ref_voiced] + 1e-5).median())
        if pitch_shift:
            f0[voiced] = f0[voiced] * 2 ** (pitch_shift / 12)
        # the model hears 50-1100 Hz: past that a pitch lands in no bin at all (f0_to_coarse gives 0), so hold it there
        f0[voiced] = f0[voiced].clamp(F0_MIN, F0_MAX)

        cond = self.model.length_regulator(self.content(src16), ylens=torch.LongTensor([mel.size(2)]).to(self.device),
                                           n_quantizers=3, f0=f0)[0]
        prompt = self.model.length_regulator(self.content(ref16),
                                             ylens=torch.LongTensor([mel2.size(2)]).to(self.device),
                                             n_quantizers=3, f0=f0_ref)[0]
        window = CONTEXT - mel2.size(2)
        overlap = OVERLAP * HOP
        pieces, tail, done = [], None, 0
        while done < cond.size(1):
            last = done + window >= cond.size(1)
            both = torch.cat([prompt, cond[:, done:done + window]], dim=1)
            with torch.autocast(device_type=self.device.type, dtype=torch.float16, enabled=self.half):
                out = self.model.cfm.inference(both, torch.LongTensor([both.size(1)]).to(self.device), mel2, style,
                                               None, steps, inference_cfg_rate=CFG_RATE)[:, :, mel2.size(-1):]
            wave = self.vocoder(out.float()).reshape(-1).cpu().numpy()
            if last:
                pieces.append(wave if tail is None else crossfade(tail, wave))
                break
            body = wave[:-overlap]
            pieces.append(body if tail is None else crossfade(tail, body))
            tail = wave[-overlap:]
            done += out.size(2) - OVERLAP
        return np.concatenate(pieces).astype(np.float32)


_lock = threading.Lock()
_model = None


def convert(source, reference, steps, pitch_shift=0, auto_pitch=False):
    """SeedVC.convert with the models loaded on first use, one job at a time (a second would double the memory)."""
    global _model
    with _lock:
        if _model is None:
            _model = SeedVC(torch.device("cuda" if torch.cuda.is_available() else "cpu"))
        return _model.convert(source, reference, steps, pitch_shift=pitch_shift, auto_pitch=auto_pitch)


def device_name():
    """"cuda" or "cpu": where the loaded model runs (what a job's result reports, so a CPU run is never taken for CUDA)."""
    return _model.device.type if _model is not None else None
