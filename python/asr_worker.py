"""Persistent ASR worker for dsh-meeting.

Reads one JSON request per line on stdin:
  {"id": 1, "wav": "C:\\...\\000008.000.wav", "offset": 8.0, "track": "mic"}

Writes one JSON response per line on stdout:
  {"id": 1, "text": "...", "segments": [{"start":8.0,"end":8.9,"text":"..."}]}

Model stays loaded; this is the only process that pays the load cost.
"""

import argparse
import json
import os
import re
import sys
import time

os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

HALLUCINATION = re.compile(r"(请不吝|点赞|订阅|转发|打赏|明镜|点点栏目|字幕由|感谢观看|谢谢观看|Amara\.org|字幕组|优酷|腾讯视频)")


def emit(obj):
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def pick_device(requested: str):
    """Return (device, compute_type) with a safe CPU fallback."""
    if requested == "cuda":
        try:
            import ctranslate2

            if ctranslate2.get_cuda_device_count() > 0:
                return "cuda", "int8_float16"
        except Exception:  # noqa: BLE001
            pass
        emit({"event": "warn", "message": "CUDA unavailable, falling back to CPU"})
    return "cpu", "int8"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default=r"D:\Zihan\VoiceNote\models\large-v3")
    ap.add_argument("--device", default="cuda")
    ap.add_argument("--language", default="zh")
    args = ap.parse_args()

    device, compute = pick_device(args.device)
    t0 = time.time()
    from faster_whisper import WhisperModel

    model = WhisperModel(args.model, device=device, compute_type=compute)
    emit({"event": "ready", "device": device, "compute": compute, "loadSeconds": round(time.time() - t0, 1)})

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception as exc:  # noqa: BLE001
            emit({"event": "error", "error": f"bad request: {exc}"})
            continue
        if req.get("cmd") == "quit":
            break
        try:
            segments, info = model.transcribe(
                req["wav"],
                language=args.language,
                vad_filter=False,
                vad_parameters={"min_silence_duration_ms": 300},
                beam_size=1,
                condition_on_previous_text=False,
                no_speech_threshold=0.6,
                log_prob_threshold=-1.0,
                compression_ratio_threshold=2.4,
                initial_prompt="以下是普通话会议或访谈的录音，请输出简体中文，保留专有名词。",
            )
            offset = float(req.get("offset") or 0.0)
            out = []
            for seg in segments:
                if getattr(seg, "no_speech_prob", 0.0) > 0.6 and getattr(seg, "avg_logprob", 0.0) < -1.0:
                    continue
                text = (seg.text or "").strip()
                if not text:
                    continue
                if len(text) <= 40 and HALLUCINATION.search(text):
                    continue
                out.append({"start": round(offset + seg.start, 2), "end": round(offset + seg.end, 2), "text": text})
            emit({"id": req.get("id"), "track": req.get("track"), "offset": offset, "segments": out, "language": info.language})
        except Exception as exc:  # noqa: BLE001
            emit({"id": req.get("id"), "event": "error", "error": str(exc)})
    return 0


if __name__ == "__main__":
    sys.exit(main())
