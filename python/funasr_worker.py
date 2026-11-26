"""Fun-ASR-Nano worker for dsh-meeting (same JSON-lines protocol as asr_worker.py).

Loads FunAudioLLM/Fun-ASR-Nano-2512 once, then transcribes utterance WAVs sent
on stdin. Falls back to CPU if CUDA is unavailable.
"""

import argparse
import json
import os
import sys
import time
import wave

os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("MODELSCOPE_CACHE", r"D:\Zihan\VoiceNote\models\ms-cache")


def emit(obj):
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def wav_seconds(path):
    try:
        with wave.open(path, "rb") as wf:
            return wf.getnframes() / float(wf.getframerate())
    except Exception:  # noqa: BLE001
        return 0.0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default=r"D:\Zihan\VoiceNote\models\Fun-ASR-Nano-2512")
    ap.add_argument("--device", default="cuda")
    ap.add_argument("--language", default="zh")
    args = ap.parse_args()

    import torch
    from funasr import AutoModel

    device = "cuda:0" if args.device == "cuda" and torch.cuda.is_available() else "cpu"
    t0 = time.time()
    model = AutoModel(model=args.model, device=device, disable_update=True)
    emit({"event": "ready", "device": device, "engine": "funasr", "loadSeconds": round(time.time() - t0, 1)})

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
            wav = req["wav"]
            offset = float(req.get("offset") or 0.0)
            dur = wav_seconds(wav)
            try:
                res = model.generate(input=[wav], cache={}, batch_size=1, language=args.language)
            except TypeError:
                res = model.generate(input=[wav], cache={}, batch_size=1)
            text = ""
            if res:
                first = res[0] if isinstance(res, list) else res
                text = str(first.get("text", "") if isinstance(first, dict) else first).strip()
            text = " ".join(text.split())
            segments = []
            if text:
                segments.append({"start": round(offset, 2), "end": round(offset + dur, 2), "text": text})
            emit({"id": req.get("id"), "track": req.get("track"), "offset": offset, "segments": segments})
        except Exception as exc:  # noqa: BLE001
            emit({"id": req.get("id"), "event": "error", "error": str(exc)})
    return 0


if __name__ == "__main__":
    sys.exit(main())
