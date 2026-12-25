#!/usr/bin/env python3
"""VoxCPM worker: persists the model across dsh-pet synthesis requests.

Protocol on the original stdout fd:
  @@RESULT@@{"event":"ready"}
  @@RESULT@@{"id":1,"ok":true,"audioBase64":"..."}
All other stdout/stderr output (model progress, logs) goes to stderr.
"""
import argparse
import base64
import io
import json
import os
import sys
import traceback

# Keep a private handle to stdout for the protocol, then point fd 1 at stderr so
# noisy model/library output cannot corrupt the JSON stream.
proto_fd = os.dup(1)
os.dup2(2, 1)
proto = os.fdopen(proto_fd, "w", encoding="utf-8", buffering=1)


def emit(obj):
    proto.write("@@RESULT@@" + json.dumps(obj, ensure_ascii=False) + "\n")
    proto.flush()


parser = argparse.ArgumentParser()
parser.add_argument("--model", default="openbmb/VoxCPM2")
parser.add_argument("--device", default="mps")
args = parser.parse_args()

numba_dir = os.environ.get("NUMBA_CACHE_DIR")
if numba_dir:
    os.makedirs(numba_dir, exist_ok=True)

try:
    from voxcpm import VoxCPM
except Exception as exc:  # pragma: no cover - surfaced through the worker protocol
    emit({"event": "load-error", "error": str(exc), "trace": traceback.format_exc()[-4000:]})
    sys.exit(1)

model = None


def get_model():
    global model
    if model is None:
        model = VoxCPM.from_pretrained(
            args.model,
            load_denoiser=False,
            device=args.device,
            optimize=False,
            local_files_only=True,
        )
    return model


emit({"event": "loading"})
try:
    get_model()
    emit({"event": "ready"})
except Exception as exc:
    emit({"event": "load-error", "error": str(exc), "trace": traceback.format_exc()[-4000:]})
    sys.exit(1)

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = None
    req_id = None
    try:
        req = json.loads(line)
        req_id = req.get("id")
        text = req.get("text", "")
        reference = req.get("referenceWavPath", "")
        if not text or not reference:
            raise ValueError("text and referenceWavPath are required")

        import soundfile as sf

        current = get_model()
        # 如果参考音频旁边有同名 .prompt.txt，就走「续写/极致克隆」模式，
        # 让模型继承参考音频的口音与语气，而不只是音色。
        prompt_text = req.get("promptText")
        if not prompt_text:
            prompt_file = os.path.splitext(reference)[0] + ".prompt.txt"
            if os.path.exists(prompt_file):
                with open(prompt_file, "r", encoding="utf-8") as fh:
                    prompt_text = fh.read().strip() or None
        if prompt_text:
            wav = current.generate(
                text=text,
                prompt_wav_path=reference,
                prompt_text=prompt_text,
                cfg_value=float(req.get("cfg", 2.0)),
                inference_timesteps=int(req.get("steps", 10)),
                seed=int(req.get("seed", 42)),
            )
        else:
            wav = current.generate(
                text=text,
                reference_wav_path=reference,
                cfg_value=float(req.get("cfg", 2.0)),
                inference_timesteps=int(req.get("steps", 10)),
                seed=int(req.get("seed", 42)),
            )
        sample_rate = current.tts_model.sample_rate
        buffer = io.BytesIO()
        sf.write(buffer, wav, sample_rate, format="WAV", subtype="PCM_16")
        audio = buffer.getvalue()
        emit(
            {
                "id": req_id,
                "ok": True,
                "audioBase64": base64.b64encode(audio).decode("ascii"),
                "sampleRate": sample_rate,
            }
        )
    except Exception as exc:
        emit(
            {
                "id": req_id,
                "ok": False,
                "error": str(exc),
                "trace": traceback.format_exc()[-4000:],
            }
        )
