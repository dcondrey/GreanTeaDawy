"""GreanTeaDawy's GPU worker: the jobs the studio sends to a RunPod Serverless endpoint, or to this container on the
studio's own computer (docs/gpu-worker.md).

A job's input is {"kind": ..., ...}. Audio travels as a base64 16-bit PCM WAV inside the JSON, which keeps a job under
RunPod's 10 MB request limit; the studio splits longer audio. Bad input raises, so the job is reported as FAILED with
the message.

handler.py is MIT like the studio. voice-convert runs Seed-VC (GPL-3.0) through seedvc.py, which is GPL-3.0-or-later,
so an image with them in it is GPL-3.0 as a whole.
"""

import array
import base64
import binascii
import io
import math
import platform
import shutil
import subprocess
import sys
import wave

WORKER_VERSION = "1"
MAX_WAV_BYTES = 7 * 1024 * 1024  # a decoded WAV per job: its base64 (4/3 larger) stays under RunPod's 10 MB
MAX_CHANNELS = 8
WAVE_FORMAT_EXTENSIBLE = 0xFFFE
KSDATAFORMAT_SUBTYPE_PCM = bytes.fromhex("0100000000001000800000aa00389b71")


def gpu_name():
    """The first NVIDIA GPU's name, or None on a computer without one."""
    if not shutil.which("nvidia-smi"):
        return None
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"],
                             capture_output=True, text=True, timeout=10, check=True).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    return out.strip().splitlines()[0] if out.strip() else None


def plain_pcm(raw):
    """The WAV with a WAVE_FORMAT_EXTENSIBLE PCM header marked as plain PCM. The studio writes extensible headers for
    more than 2 channels, and Python's wave module reads them only from 3.12 on (model images often ship older ones)."""
    if raw[:4] != b"RIFF" or raw[8:12] != b"WAVE":
        return raw
    pos = 12
    while pos + 8 <= len(raw):
        size = int.from_bytes(raw[pos + 4:pos + 8], "little")
        if raw[pos:pos + 4] == b"fmt ":
            fmt = pos + 8
            if (size >= 40 and int.from_bytes(raw[fmt:fmt + 2], "little") == WAVE_FORMAT_EXTENSIBLE
                    and raw[fmt + 24:fmt + 40] == KSDATAFORMAT_SUBTYPE_PCM):
                return raw[:fmt] + b"\x01\x00" + raw[fmt + 2:]
            return raw
        pos += 8 + size + (size & 1)
    return raw


def read_wav(data):
    """(sample rate, channels, samples as a signed 16-bit array, interleaved) from a base64 WAV."""
    if not isinstance(data, str):
        raise ValueError("audio must be a base64 WAV string")
    if len(data) > MAX_WAV_BYTES * 4 // 3 + 4:
        raise ValueError(f"audio is larger than {MAX_WAV_BYTES // (1024 * 1024)} MB: send it in parts")
    try:
        raw = plain_pcm(base64.b64decode(data, validate=True))
    except (binascii.Error, ValueError) as e:
        raise ValueError("audio is not valid base64") from e
    try:
        with wave.open(io.BytesIO(raw), "rb") as w:
            if w.getsampwidth() != 2 or w.getcomptype() != "NONE":
                raise ValueError("audio must be 16-bit PCM WAV")
            channels, rate = w.getnchannels(), w.getframerate()
            if not 1 <= channels <= MAX_CHANNELS or not 8000 <= rate <= 192000:
                raise ValueError("audio must have 1-8 channels at 8-192 kHz")
            frames = w.readframes(w.getnframes())
    except (wave.Error, EOFError) as e:
        raise ValueError(f"audio is not a readable WAV ({e})") from e
    samples = array.array("h")
    samples.frombytes(frames[: len(frames) - len(frames) % 2])
    if sys.byteorder == "big":
        samples.byteswap()
    return rate, channels, samples


def write_wav(rate, channels, samples):
    """A base64 16-bit PCM WAV."""
    if sys.byteorder == "big":
        samples = array.array("h", samples)
        samples.byteswap()
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(samples.tobytes())
    return base64.b64encode(buf.getvalue()).decode("ascii")


def echo(_inp):
    """What runs this worker: a cheap check that jobs get through."""
    return {"kind": "echo", "worker": WORKER_VERSION, "python": platform.python_version(), "gpu": gpu_name()}


def gain(inp):
    """The audio `db` decibels louder or quieter (clipped at full scale): the smallest real audio round trip."""
    db = inp.get("db")
    if not isinstance(db, (int, float)) or isinstance(db, bool) or not math.isfinite(db) or not -60 <= db <= 24:
        raise ValueError("db must be a number from -60 to 24")
    rate, channels, samples = read_wav(inp.get("audio"))
    k = 10 ** (db / 20)
    out = array.array("h", (max(-32768, min(32767, round(s * k))) for s in samples))
    return {"kind": "gain", "audio": write_wav(rate, channels, out), "sampleRate": rate, "channels": channels,
            "frames": len(out) // channels}


VOICE_RATE = 44100


def mono_44k(data, name, shortest, longest):
    """A base64 mono 44.1 kHz WAV as float32 samples, from `shortest` to `longest` seconds long."""
    import numpy as np

    rate, channels, samples = read_wav(data)
    if rate != VOICE_RATE or channels != 1:
        raise ValueError(f"{name} must be mono at 44.1 kHz (it is {channels} channel(s) at {rate} Hz)")
    if not shortest * rate <= len(samples) <= longest * rate:
        raise ValueError(f"{name} must be {shortest} to {longest} s long (it is {len(samples) / rate:.1f} s)")
    return np.frombuffer(samples, dtype=np.int16).astype(np.float32) / 32768


def whole(value, name, low, high, default):
    if value is None:
        return default
    if not isinstance(value, int) or isinstance(value, bool) or not low <= value <= high:
        raise ValueError(f"{name} must be a whole number from {low} to {high}")
    return value


def voice_convert(inp):
    """`audio` (a passage: mono, 44.1 kHz, at most 30 s) sung or spoken in the voice heard in `voice` (mono, 44.1 kHz,
    1 to 30 s; past 25 s is not used), with Seed-VC, zero-shot. The melody stays; `autoPitch` moves it into the other
    voice's register, then `pitchShift` moves it by semitones. `steps` (4-100) trade speed for quality. The result is
    as long as `audio` to within 512 samples."""
    import numpy as np

    steps = whole(inp.get("steps"), "steps", 4, 100, 30)
    shift = whole(inp.get("pitchShift"), "pitchShift", -24, 24, 0)
    auto = inp.get("autoPitch", False)
    if not isinstance(auto, bool):
        raise ValueError("autoPitch must be true or false")
    source = mono_44k(inp.get("audio"), "audio", 0, 30)
    reference = mono_44k(inp.get("voice"), "voice", 1, 30)
    if np.abs(reference).max() < 1e-3:
        raise ValueError("voice is silent: send a few seconds of the person singing or talking")
    import seedvc  # torch and the models load with the first voice job, never for echo or gain

    out = seedvc.convert(source, reference, steps, pitch_shift=shift, auto_pitch=auto)
    samples = array.array("h", (np.clip(np.round(out * 32768), -32768, 32767)).astype(np.int16).tobytes())
    return {"kind": "voice-convert", "audio": write_wav(VOICE_RATE, 1, samples), "sampleRate": VOICE_RATE,
            "channels": 1, "frames": len(samples), "device": seedvc.device_name(), "workerVersion": WORKER_VERSION}


JOBS = {"echo": echo, "gain": gain, "voice-convert": voice_convert}


def handler(job):
    inp = job.get("input")
    if not isinstance(inp, dict):
        raise ValueError("the job input must be an object such as {\"kind\": \"echo\"}")
    run = JOBS.get(inp.get("kind"))
    if run is None:
        raise ValueError(f"unknown job kind {inp.get('kind')!r} (kinds: {', '.join(JOBS)})")
    return run(inp)


if __name__ == "__main__":
    import runpod

    runpod.serverless.start({"handler": handler})
