"""Download the voice-convert model weights into the image at fixed revisions and check them (run once while the image
is built; the worker runs offline). Seed-VC's loaders find them by repository and file name: its own downloads in
<SEED_VC_DIR>/checkpoints, the Hugging Face models (Whisper, BigVGAN) in HF_HUB_CACHE.

The .pt/.pth/.bin files are pickles that torch.load runs as code, so each one must match its SHA-256.
"""

import hashlib
import logging
import os
import sys

from huggingface_hub import hf_hub_download

log = logging.getLogger("fetch_models")

# repository, revision, where Seed-VC looks for it, {file: SHA-256 (None: small text file, pinned by the revision)}
MODELS = [
    ("Plachta/Seed-VC", "257283f9f41585055e8f858fba4fd044e5caed6e", "seed-vc", {
        "DiT_seed_v2_uvit_whisper_base_f0_44k_bigvgan_pruned_ft_ema_v2.pth":
            "42aef93ffe65857c840d270252fa040f7ba04514945ec460f3ac1ac2a96de684",
        "config_dit_mel_seed_uvit_whisper_base_f0_44k.yml": None,
    }),
    ("lj1995/VoiceConversionWebUI", "e6d0c1a17da07c33557852f9dfa2bd44cc75737d", "seed-vc", {
        "rmvpe.pt": "6d62215f4306e3ca278246188607209f09af3dc77ed4232efdd069798c4ec193",
    }),
    ("funasr/campplus", "e4b6ede7ce16997aff4ae69fbca1f0175e2afede", "seed-vc", {
        "campplus_cn_common.bin": "3388cf5fd3493c9ac9c69851d8e7a8badcfb4f3dc631020c4961371646d5ada8",
    }),
    ("openai/whisper-small", "973afd24965f72e36ca33b3055d56a652f456b4d", "hf", {
        "config.json": None,
        "preprocessor_config.json": None,
        "model.safetensors": "1d7734884874f1a1513ed9aa760a4f8e97aaa02fd6d93a3a85d27b2ae9ca596b",
    }),
    ("nvidia/bigvgan_v2_44khz_128band_512x", "95a9d1dcb12906c03edd938d77b9333d6ded7dfb", "hf", {
        "config.json": None,
        "bigvgan_generator.pt": "d9fe7ec6bd0b44ed9d66973d5012d8181c1570b01e5c72df51973e241dccd357",
    }),
]


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def main():
    caches = {"seed-vc": os.path.join(os.environ["SEED_VC_DIR"], "checkpoints"), "hf": os.environ["HF_HUB_CACHE"]}
    for repo, revision, where, files in MODELS:
        cache = caches[where]
        for name, digest in files.items():
            path = hf_hub_download(repo_id=repo, filename=name, revision=revision, cache_dir=cache)
            if digest and sha256(path) != digest:
                sys.exit(f"{repo}/{name} does not match its SHA-256: not using it")
            log.info("%s/%s", repo, name)
        # the loaders ask for "main": point it at the revision fetched here (what a download of main would record)
        refs = os.path.join(cache, "models--" + repo.replace("/", "--"), "refs")
        os.makedirs(refs, exist_ok=True)
        with open(os.path.join(refs, "main"), "w") as f:
            f.write(revision)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    main()
