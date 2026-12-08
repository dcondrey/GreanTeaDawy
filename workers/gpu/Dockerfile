# GreanTeaDawy's GPU worker (docs/gpu-worker.md).
#   On this computer (CPU):  docker build -t greanteadawy-gpu workers/gpu
#                            docker run --rm -p 127.0.0.1:8000:8000 greanteadawy-gpu \
#                              python -u handler.py --rp_serve_api --rp_api_host 0.0.0.0
#   For RunPod Serverless:   docker build --platform linux/amd64 \
#                              --build-arg BASE_IMAGE=pytorch/pytorch:2.4.0-cuda12.4-cudnn9-runtime \
#                              -t <you>/greanteadawy-gpu workers/gpu
# Voice conversion runs Seed-VC (GPL-3.0), fetched while the image is built together with its model weights (about
# 2.4 GB): an image built from this file is GPL-3.0 as a whole. The files in this folder are MIT, except seedvc.py
# (GPL-3.0-or-later), which drives Seed-VC.
ARG BASE_IMAGE=python:3.11-slim

# Seed-VC's code at a fixed commit (the repository is archived); git checks the files against the commit id
FROM --platform=$BUILDPLATFORM alpine:3.20 AS seed-vc
ARG SEED_VC_COMMIT=51383efd921027683c89e5348211d93ff12ac2a8
RUN apk add --no-cache git
WORKDIR /seed-vc
RUN git init -q && git fetch -q --depth 1 https://github.com/Plachtaa/seed-vc "$SEED_VC_COMMIT" \
 && git checkout -q --detach FETCH_HEAD && rm -rf .git assets examples

FROM ${BASE_IMAGE}
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PYTHONDONTWRITEBYTECODE=1
# OpenMP for PyTorch's ARM builds, libsndfile for soundfile (slim images have neither)
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 libsndfile1 && rm -rf /var/lib/apt/lists/*
# PyTorch: a CUDA base image brings its own; otherwise the CPU build
ARG TORCH_INDEX=https://download.pytorch.org/whl/cpu
RUN python -c "import torch, torchaudio" 2>/dev/null || pip install --index-url "$TORCH_INDEX" torch==2.4.0 torchaudio==2.4.0
WORKDIR /worker
COPY requirements.txt .
# descript-audiotools pins protobuf<3.20, which runpod's OpenTelemetry (protobuf>=5) can't share; nothing Seed-VC
# uses from them (dac.nn.quantize) needs the old protobuf, so they come without their pins and the import is checked
RUN pip install -r requirements.txt \
 && pip install --no-deps descript-audiotools==0.7.2 descript-audio-codec==1.0.0 \
 && python -c "import dac.nn.quantize"
COPY --from=seed-vc /seed-vc /opt/seed-vc
ENV SEED_VC_DIR=/opt/seed-vc HF_HUB_CACHE=/opt/seed-vc/checkpoints/hf_cache
# the weights come before the worker's own files, so editing those doesn't download them again
COPY fetch_models.py .
RUN python fetch_models.py
ENV HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1
COPY handler.py seedvc.py test_input.json ./
EXPOSE 8000
CMD ["python", "-u", "handler.py"]
