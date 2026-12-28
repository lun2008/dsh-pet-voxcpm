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
import math
import os
import signal
import stat
import sys
import traceback
import tempfile
from contextlib import ExitStack
from pathlib import Path

# Keep a private handle to stdout for the protocol, then point fd 1 at stderr so
# noisy model/library output cannot corrupt the JSON stream.
proto_fd = os.dup(1)
os.dup2(2, 1)
# Use a single LF on every platform. The binary reader also accepts CRLF.
proto = os.fdopen(proto_fd, "w", encoding="utf-8", newline="\n", buffering=1)


def emit(obj):
    try:
        proto.write("@@RESULT@@" + json.dumps(obj, ensure_ascii=False) + "\n")
        proto.flush()
    except OSError:
        # The parent has gone away. Never report a write error over the same pipe.
        raise SystemExit(1) from None


def debug_trace(exc):
    """Keep bounded frame locations without filenames, source, locals or exception text."""
    category = next((kind.__name__ for kind in (
        FileNotFoundError, PermissionError, ImportError, MemoryError,
        OSError, ValueError, TypeError, RuntimeError,
    ) if isinstance(exc, kind)), "Exception")
    frames = []
    for frame, lineno in traceback.walk_tb(exc.__traceback__):
        origin = "worker" if frame.f_globals is globals() else "dependency"
        frames.append(f"{origin}:{lineno}")
        if len(frames) == 12:
            break
    return f"Traceback {category} " + " ".join(frames)


def select_device(value, torch):
    value = value.strip().lower()
    if value == "cpu":
        return value
    if value in ("auto", "cuda") or value.startswith("cuda:"):
        try:
            if torch.cuda.is_available():
                if ":" not in value:
                    return "cuda"
                index = value.split(":", 1)[1]
                if index.isdecimal() and int(index) < torch.cuda.device_count():
                    return f"cuda:{int(index)}"
        except (RuntimeError, OSError) as exc:
            if value != "auto":
                raise RuntimeError("CUDA probe failed") from exc
            print("CUDA probe failed", file=sys.stderr)
    if value in ("auto", "mps"):
        try:
            mps = getattr(getattr(torch, "backends", None), "mps", None)
            if mps and mps.is_available():
                return "mps"
        except Exception as exc:
            if value != "auto":
                raise RuntimeError("MPS probe failed") from exc
            print("MPS probe failed", file=sys.stderr)
    if value == "auto":
        return "cpu"
    raise ValueError("VOXCPM_DEVICE invalid or unavailable (auto/cpu/mps/cuda/cuda:N)")


parser = argparse.ArgumentParser()
parser.add_argument("--model", default="openbmb/VoxCPM2")
parser.add_argument("--device", default="auto")
parser.add_argument("--voices-dir", action="append", help="Authorized direct parent of reference files")
parser.add_argument("--download-only", action="store_true")
args = parser.parse_args()


# Includes the line ending. Keep in sync with MAX_REQUEST_BYTES in index.js.
MAX_REQUEST_BYTES = 1024 * 1024
MAX_PROMPT_BYTES = 1024 * 1024
START_DIR = Path.cwd()


def requests():
    # Decode each bounded frame separately. TextIOWrapper can read ahead and
    # lose valid neighbouring frames if a later line contains malformed UTF-8.
    stream = sys.stdin.buffer
    while True:
        try:
            raw = stream.readline(MAX_REQUEST_BYTES + 1)
            if not raw:
                return
            if len(raw) > MAX_REQUEST_BYTES:
                while raw and not raw.endswith(b"\n"):
                    raw = stream.readline(65536)
                emit({"id": None, "ok": False, "error": "Request frame too large."})
                continue
        except OSError:
            print("worker stdin failed", file=sys.stderr)
            sys.exit(1)
        try:
            if not raw.endswith(b"\n"):
                emit({"id": None, "ok": False, "error": "Incomplete request."})
                return
            yield raw.decode("utf-8-sig")
        except UnicodeError:
            emit({"id": None, "ok": False, "error": "Invalid UTF-8 request."})
        finally:
            del raw


def authorized_roots():
    dsh = Path(os.getenv("DSH_HOME") or Path.home() / ".dsh")
    roots = args.voices_dir or [
        os.getenv("VOXCPM_VOICES_DIR") or dsh / "dsh-pet-voxcpm" / "voices",
        Path(__file__).resolve().parent / "assets",
    ]
    allowed = {}
    for root in roots:
        try:
            if not stat.S_ISDIR(Path(root).lstat().st_mode):
                continue
            directory = Path(root).resolve(strict=True)
            # Node supplies already canonical roots. Reject a redirected root.
            if args.voices_dir and directory != Path(root).absolute():
                continue
            info = directory.lstat()
            if stat.S_ISDIR(info.st_mode):
                allowed[directory] = info
        except (OSError, RuntimeError):
            continue
    return allowed


def regular(info):
    return stat.S_ISREG(info.st_mode) and not (
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def checked_reference(value, allowed):
    path = START_DIR / value
    if ".." in path.parts or (os.name == "nt" and ":" in path.name):
        raise ValueError("Invalid reference")
    parent = path.parent.resolve(strict=True)
    expected = allowed.get(parent)
    if expected is None or not os.path.samestat(expected, parent.lstat()):
        raise ValueError("Unauthorized directory")
    file = parent / path.name
    if not regular(file.lstat()):
        raise ValueError("Invalid reference")
    return file, expected


def read_prompt(reference, expected):
    # Pin the authorized directory on POSIX, and compare file identities on
    # every platform before reading bytes. Never open a FIFO or follow a link.
    prompt = reference.with_suffix(".prompt.txt")
    directory = None
    try:
        if os.name == "posix":
            directory = os.open(prompt.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            if not os.path.samestat(expected, os.fstat(directory)):
                raise ValueError("Directory changed")
        path = prompt.name if directory is not None else prompt
        try:
            before = os.stat(path, dir_fd=directory, follow_symlinks=False)
        except FileNotFoundError:
            return None
        if not regular(before) or before.st_nlink != 1 or before.st_size > MAX_PROMPT_BYTES:
            raise ValueError("Invalid prompt file")

        def open_regular(filename, flags):
            flags |= getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
            return os.open(filename, flags, dir_fd=directory)

        with open(path, "rb", opener=open_regular) as fh:
            current = os.fstat(fh.fileno())
            if (not regular(current) or not os.path.samestat(before, current)
                    or not os.path.samestat(expected, prompt.parent.lstat())
                    or prompt.parent.resolve(strict=True) != prompt.parent):
                raise ValueError("Prompt file changed")
            data = fh.read(MAX_PROMPT_BYTES + 1)
    finally:
        if directory is not None:
            os.close(directory)
    if len(data) > MAX_PROMPT_BYTES:
        raise ValueError("Prompt too large")
    return data.decode("utf-8-sig").replace("\r\n", "\n").replace("\r", "\n").strip() or None


def standalone_workspace(stack):
    # Node owns and removes its own directories, including on Worker crashes.
    # Direct CLI invocations use the same isolation policy with Python cleanup.
    if os.environ.pop("VOXCPM_MANAGED_WORKSPACE", "") == "1":
        return
    scratch = stack.enter_context(tempfile.TemporaryDirectory(prefix="dsh-voxcpm-"))
    for key in ("TMP", "TEMP", "TMPDIR"):
        os.environ[key] = scratch
    tempfile.tempdir = scratch
    for key in ("NUMBA_CACHE_DIR", "CUDA_CACHE_PATH", "TORCHINDUCTOR_CACHE_DIR",
                "TRITON_CACHE_DIR", "TORCH_EXTENSIONS_DIR"):
        parent = Path(os.getenv(key) or scratch).absolute()
        parent.mkdir(parents=True, exist_ok=True)
        os.environ[key] = stack.enter_context(
            tempfile.TemporaryDirectory(dir=parent, prefix="jit-"))
    for key in ("HF_HOME", "HF_HUB_CACHE", "HUGGINGFACE_HUB_CACHE", "HF_ASSETS_CACHE",
                "TRANSFORMERS_CACHE", "TORCH_HOME", "XDG_CACHE_HOME"):
        if os.getenv(key):
            os.environ[key] = os.path.abspath(os.path.expanduser(os.environ[key]))
    os.chdir(scratch)
    stack.callback(os.chdir, START_DIR)


def run(stack):
    emit({"event": "loading"})
    public_error = "Worker initialization failed. Check VOXCPM_PYTHON and dependencies."
    try:
        args.model = os.path.expanduser(args.model)
        if args.download_only:
            public_error = "Model download failed. Check the model ID and cache permissions."
            if not os.path.isdir(args.model):
                from huggingface_hub import snapshot_download

                snapshot_download(repo_id=args.model)
            emit({"event": "ready"})
            sys.exit(0)

        os.environ["HF_HUB_OFFLINE"] = "1"
        os.environ["TRANSFORMERS_OFFLINE"] = "1"
        os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
        os.environ["HF_HUB_DISABLE_IMPLICIT_TOKEN"] = "1"
        allowed = authorized_roots()
        if os.path.isdir(args.model):
            args.model = os.path.abspath(args.model)
        standalone_workspace(stack)

        import torch
        from voxcpm import VoxCPM

        public_error = "VOXCPM_DEVICE invalid or unavailable. Check the device and driver."
        device = select_device(args.device, torch)
        public_error = "Offline model load failed. Check VOXCPM_MODEL and local cache."
        model = VoxCPM.from_pretrained(
            args.model,
            load_denoiser=False,
            device=device,
            optimize=False,
            local_files_only=True,
        )
        emit({"event": "ready", "device": device})
    except Exception as exc:
        emit({"event": "load-error", "error": public_error, "trace": debug_trace(exc)})
        sys.exit(1)

    for line in requests():
        if line.strip():
            process_request(model, line, allowed)
        del line


def process_request(model, line, allowed):
    # Keep waveforms, Base64 and request data out of the long-lived model loop.
    req_id = None
    public_error = "Invalid synthesis request. Check text, reference and parameters."
    try:
        req = json.loads(line)
        candidate = req.get("id")
        if isinstance(candidate, str):
            if not candidate or len(candidate.encode("utf-8")) > 256:
                raise ValueError("Invalid request id")
        elif type(candidate) is not int or abs(candidate) > 2**53 - 1:
            raise ValueError("Invalid request id")
        req_id = candidate
        text = req.get("text", "")
        reference = req.get("referenceWavPath", "")
        if not isinstance(text, str) or not text.strip() or not isinstance(reference, str) or not reference:
            raise ValueError("text and referenceWavPath are required")

        cfg = float(req.get("cfg", 2.0))
        steps = int(req.get("steps", 10))
        seed = int(req.get("seed", 42))
        if not math.isfinite(cfg) or steps <= 0:
            raise ValueError("cfg must be finite and steps must be positive")
        public_error = "VoxCPM synthesis failed. Check reference audio and dependencies."
        import soundfile as sf

        # 如果参考音频旁边有同名 .prompt.txt，就走「续写/极致克隆」模式，
        # 让模型继承参考音频的口音与语气，而不只是音色。
        path, expected = checked_reference(reference, allowed)
        reference = str(path)
        prompt_text = req.get("promptText")
        if prompt_text is not None and not isinstance(prompt_text, str):
            raise ValueError("Invalid prompt text")
        if not prompt_text:
            prompt_text = read_prompt(path, expected)
        conditioning = (
            {"prompt_wav_path": reference, "prompt_text": prompt_text}
            if prompt_text else {"reference_wav_path": reference}
        )
        wav = model.generate(
            text=text,
            cfg_value=cfg,
            inference_timesteps=steps,
            seed=seed,
            **conditioning,
        )
        sample_rate = model.tts_model.sample_rate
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
                "error": public_error,
                "trace": debug_trace(exc),
            }
        )


def terminate(signum, frame):
    # Run Python finalizers even if the parent had to interrupt a busy worker.
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    # Windows TerminateProcess cannot run a Python signal handler.
    if os.name != "nt":
        signal.signal(signal.SIGTERM, terminate)
    try:
        with ExitStack() as resources:
            run(resources)
    finally:
        try:
            proto.close()
        except OSError:
            pass
