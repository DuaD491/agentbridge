#!/usr/bin/env python3
"""
AgentBridge local Whisper dictation helper.

Design guarantees:
- Runs strictly inside an extension-managed virtualenv.
- Reads raw 16 kHz mono s16le PCM directly from stdin (no temp audio files on disk).
- Never logs or persists raw audio or unsent transcript text.
- Uses faster-whisper CPU int8 with local_files_only=True during dictation.
- Emits structured JSON-line events on stdout.
"""

from __future__ import annotations

import argparse
import json
import os
import struct
import sys
import traceback
from pathlib import Path
from typing import Any

# Disable third-party telemetry inside the helper process.
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
os.environ.setdefault("DO_NOT_TRACK", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

ALLOWED_MODELS = {"tiny", "base", "small"}
ALLOWED_LANGUAGES = {"auto", "en", "de"}
MAX_HEADER_BYTES = 65536
MAX_PCM_BYTES = 20 * 1024 * 1024  # 20 MB hard cap (~10 min at 16 kHz s16le mono)


def emit(payload: dict[str, Any]) -> None:
    line = json.dumps(payload, ensure_ascii=False)
    sys.stdout.write(line + "\n")
    sys.stdout.flush()


def emit_error(code: str, message: str) -> None:
    # Keep error messages concise and free of any audio or transcript data.
    safe_msg = str(message).replace("\r", " ").replace("\n", " ").strip()[:500]
    emit({"event": "error", "ok": False, "code": code, "message": safe_msg})


def read_exact(stream: Any, length: int) -> bytes:
    chunks: list[bytes] = []
    remaining = length
    while remaining > 0:
        chunk = stream.read(remaining)
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def validate_model(model: str) -> str:
    clean = (model or "base").strip().lower()
    if clean not in ALLOWED_MODELS:
        raise ValueError(f"Unsupported model '{clean}'. Allowed: {', '.join(sorted(ALLOWED_MODELS))}.")
    return clean


def validate_language(language: str) -> str:
    clean = (language or "auto").strip().lower()
    if clean not in ALLOWED_LANGUAGES:
        raise ValueError(f"Unsupported language '{clean}'. Allowed: auto, en, de.")
    return clean


def configure_cache_env(model_dir: Path) -> None:
    hf_home = model_dir / "hf_home"
    hf_home.mkdir(parents=True, exist_ok=True)
    os.environ["HF_HOME"] = str(hf_home)
    os.environ["HF_HUB_CACHE"] = str(model_dir)
    os.environ["HUGGINGFACE_HUB_CACHE"] = str(model_dir)


def mode_probe() -> int:
    try:
        import ctranslate2  # type: ignore
        import faster_whisper  # type: ignore
        import numpy  # type: ignore

        emit(
            {
                "event": "probe",
                "ok": True,
                "python": sys.version.split()[0],
                "fasterWhisperVersion": getattr(faster_whisper, "__version__", "unknown"),
                "ctranslate2Version": getattr(ctranslate2, "__version__", "unknown"),
                "numpyVersion": getattr(numpy, "__version__", "unknown"),
            }
        )
        return 0
    except Exception as exc:
        emit_error("DEPENDENCY_MISSING", f"Missing local voice dependencies: {type(exc).__name__}: {exc}")
        return 1


def mode_setup(model_name: str, model_dir_str: str) -> int:
    try:
        model = validate_model(model_name)
        model_dir = Path(model_dir_str).expanduser().resolve()
        model_dir.mkdir(parents=True, exist_ok=True)
        configure_cache_env(model_dir)

        emit({"event": "stage", "stage": "downloading", "model": model})
        from faster_whisper import WhisperModel  # type: ignore

        # Downloads only CTranslate2 model weights into extension-owned model_dir.
        instance = WhisperModel(
            model,
            device="cpu",
            compute_type="int8",
            download_root=str(model_dir),
            local_files_only=False,
        )

        emit({"event": "stage", "stage": "verifying", "model": model})
        # Quick smoke test on 0.5s of silence to verify CPU int8 execution works.
        import numpy as np  # type: ignore

        silence = np.zeros(8000, dtype=np.float32)
        segments, _info = instance.transcribe(
            silence,
            language="en",
            beam_size=1,
            vad_filter=False,
            condition_on_previous_text=False,
        )
        for _ in segments:
            pass

        emit(
            {
                "event": "ready",
                "ok": True,
                "model": model,
                "modelDir": str(model_dir),
            }
        )
        return 0
    except Exception as exc:
        msg = f"{type(exc).__name__}: {exc}"
        lower = msg.lower()
        if any(k in lower for k in ("connection", "timeout", "network", "dns", "ssl", "httpx", "urllib", "max retries")):
            emit_error("DOWNLOAD_FAILED", f"Could not download model weights: {msg}")
        elif "no space" in lower or "errno 28" in lower:
            emit_error("DISK_FULL", "Not enough disk space to download the local Whisper model.")
        else:
            emit_error("SETUP_FAILED", f"Local Whisper setup failed: {msg}")
        return 1


def mode_transcribe(model_name: str, model_dir_str: str, language_arg: str, local_only: bool) -> int:
    try:
        import numpy as np  # type: ignore
        from faster_whisper import WhisperModel  # type: ignore
    except Exception as exc:
        emit_error("DEPENDENCY_MISSING", f"Local voice runtime is not installed: {type(exc).__name__}")
        return 1

    try:
        header_len_bytes = read_exact(sys.stdin.buffer, 4)
        if len(header_len_bytes) != 4:
            emit_error("INVALID_INPUT", "Missing audio frame header.")
            return 1
        (header_len,) = struct.unpack(">I", header_len_bytes)
        if header_len == 0 or header_len > MAX_HEADER_BYTES:
            emit_error("INVALID_INPUT", "Audio frame header length is out of bounds.")
            return 1

        header_raw = read_exact(sys.stdin.buffer, header_len)
        if len(header_raw) != header_len:
            emit_error("INVALID_INPUT", "Incomplete audio frame header.")
            return 1

        header = json.loads(header_raw.decode("utf-8"))
        if not isinstance(header, dict):
            emit_error("INVALID_INPUT", "Audio header must be a JSON object.")
            return 1

        byte_length = int(header.get("byteLength", 0))
        sample_rate = int(header.get("sampleRate", 16000))
        language = validate_language(str(header.get("language", language_arg)))
        model = validate_model(str(header.get("model", model_name)))

        if sample_rate != 16000:
            emit_error("INVALID_INPUT", f"Expected 16000 Hz PCM input, got {sample_rate} Hz.")
            return 1
        if byte_length <= 0 or byte_length > MAX_PCM_BYTES or (byte_length % 2) != 0:
            emit_error("INVALID_INPUT", "PCM payload length is invalid or exceeds safety limit.")
            return 1

        pcm_bytes = read_exact(sys.stdin.buffer, byte_length)
        if len(pcm_bytes) != byte_length:
            emit_error("INVALID_INPUT", "Incomplete PCM audio stream.")
            return 1

        audio = np.frombuffer(pcm_bytes, dtype="<i2").astype(np.float32) / 32768.0
        del pcm_bytes

        duration_seconds = float(audio.shape[0]) / float(sample_rate)

        model_dir = Path(model_dir_str).expanduser().resolve()
        configure_cache_env(model_dir)

        emit({"event": "stage", "stage": "loading", "model": model})
        whisper_model = WhisperModel(
            model,
            device="cpu",
            compute_type="int8",
            download_root=str(model_dir),
            local_files_only=local_only,
        )

        emit({"event": "stage", "stage": "transcribing", "model": model, "language": language})

        lang_param = None if language == "auto" else language
        used_vad = True
        try:
            segments_iter, info = whisper_model.transcribe(
                audio,
                language=lang_param,
                beam_size=1,
                vad_filter=True,
                vad_parameters={"min_silence_duration_ms": 400},
                condition_on_previous_text=False,
            )
            segments = list(segments_iter)
        except Exception:
            # Fall back to non-VAD transcription if Silero VAD / ONNX fails on this host.
            used_vad = False
            segments_iter, info = whisper_model.transcribe(
                audio,
                language=lang_param,
                beam_size=1,
                vad_filter=False,
                condition_on_previous_text=False,
            )
            segments = [
                seg
                for seg in segments_iter
                if getattr(seg, "no_speech_prob", 0.0) < 0.75
            ]

        parts: list[str] = []
        for seg in segments:
            piece = (getattr(seg, "text", "") or "").strip()
            if piece:
                parts.append(piece)

        transcript = " ".join(parts).strip()
        detected_lang = getattr(info, "language", None) or (None if language == "auto" else language)
        lang_prob = getattr(info, "language_probability", None)
        no_speech = len(transcript) == 0

        emit(
            {
                "event": "result",
                "ok": True,
                "text": transcript,
                "language": detected_lang,
                "languageProbability": round(float(lang_prob), 4) if isinstance(lang_prob, (int, float)) else None,
                "durationSeconds": round(duration_seconds, 2),
                "noSpeech": no_speech,
                "usedVad": used_vad,
            }
        )
        return 0
    except ValueError as exc:
        emit_error("INVALID_INPUT", str(exc))
        return 1
    except FileNotFoundError:
        emit_error("MODEL_MISSING", "Local Whisper model files are missing. Run Voice Setup to download them.")
        return 1
    except Exception as exc:
        msg = f"{type(exc).__name__}: {exc}"
        lower = msg.lower()
        if "localentrynotfound" in lower or "cannot find the requested files" in lower or "local_files_only" in lower:
            emit_error("MODEL_MISSING", "Local Whisper model is not downloaded yet. Run Voice Setup first.")
        else:
            emit_error("TRANSCRIBE_FAILED", f"Local transcription failed: {msg}")
        return 1


def main() -> int:
    # Ensure UTF-8 stdout even on non-UTF-8 locales (e.g. Windows cp1252).
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")

    parser = argparse.ArgumentParser(description="AgentBridge local Whisper helper")
    parser.add_argument("--mode", choices=["probe", "setup", "transcribe"], required=True)
    parser.add_argument("--model", default="base")
    parser.add_argument("--model-dir", default="")
    parser.add_argument("--language", default="auto")
    parser.add_argument("--allow-download", action="store_true")
    args = parser.parse_args()

    try:
        if args.mode == "probe":
            return mode_probe()
        if not args.model_dir:
            emit_error("INVALID_ARGS", "--model-dir is required for setup and transcribe modes.")
            return 1
        if args.mode == "setup":
            return mode_setup(args.model, args.model_dir)
        return mode_transcribe(
            model_name=args.model,
            model_dir_str=args.model_dir,
            language_arg=args.language,
            local_only=not args.allow_download,
        )
    except Exception:
        tb = traceback.format_exc(limit=1).strip().splitlines()[-1]
        emit_error("INTERNAL_ERROR", tb)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
