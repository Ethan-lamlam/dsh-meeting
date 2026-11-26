"""Post-session speaker diarization for dsh-meeting.

Uses sherpa-onnx CAM++ (3D-Speaker zh-CN) embeddings to cluster utterances per
track. Mic speakers become 本地 / 说话人1..N, system speakers 对方 / 远端1..N.

Reads/writes <session>/transcript.json and rewrites transcript.txt.
"""

import argparse
import json
import os
import sys
import wave

import numpy as np


def load_wav(path):
    with wave.open(path, "rb") as wf:
        sr = wf.getframerate()
        n = wf.getnframes()
        data = np.frombuffer(wf.readframes(n), dtype=np.int16).astype(np.float32) / 32768.0
    return sr, data


def cosine(a, b):
    na = float(np.linalg.norm(a)) or 1.0
    nb = float(np.linalg.norm(b)) or 1.0
    return float(np.dot(a, b) / (na * nb))


def cluster(segments, extractor, threshold):
    """Return a label per segment; empty string when there is no audio."""
    embs = {}
    for s in segments:
        key = s.get("wav")
        if not key or key in embs:
            continue
        try:
            sr, data = load_wav(key)
            stream = extractor.create_stream()
            stream.accept_waveform(sr, data)
            stream.input_finished()
            embs[key] = np.asarray(extractor.compute(stream), dtype=np.float32)
        except Exception:
            embs[key] = None

    centroids = []
    assign = []
    for s in segments:
        emb = embs.get(s.get("wav"))
        if emb is None:
            assign.append(-1)
            continue
        best, best_score = -1, -1.0
        for idx, c in enumerate(centroids):
            score = cosine(emb, c)
            if score > best_score:
                best, best_score = idx, score
        if best >= 0 and best_score >= threshold:
            assign.append(best)
            centroids[best] = (centroids[best] * 3 + emb) / 4.0
        else:
            assign.append(len(centroids))
            centroids.append(emb.copy())

    order = {}
    for a in assign:
        if a >= 0 and a not in order:
            order[a] = len(order) + 1
    return assign, order


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", required=True)
    ap.add_argument("--model", default=r"D:\Zihan\VoiceNote\models\campplus_zh.onnx")
    ap.add_argument("--threshold", type=float, default=0.5)
    args = ap.parse_args()

    tpath = os.path.join(args.dir, "transcript.json")
    if not os.path.exists(tpath):
        print(json.dumps({"event": "skip", "reason": "no transcript.json"}))
        return 0
    with open(tpath, "r", encoding="utf-8-sig") as fh:
        segments = json.load(fh)

    mic = [s for s in segments if s.get("track") != "system"]
    sysm = [s for s in segments if s.get("track") == "system"]
    if len(mic) + len(sysm) == 0:
        print(json.dumps({"event": "done", "speakers": 0, "segments": 0}))
        return 0

    import sherpa_onnx

    cfg = sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=args.model, num_threads=2)
    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(cfg)

    mic_assign, mic_order = cluster(mic, extractor, args.threshold) if len(mic) >= 2 else ([0] * len(mic), {0: 1})
    sys_assign, sys_order = cluster(sysm, extractor, args.threshold) if len(sysm) >= 2 else ([0] * len(sysm), {0: 1})

    for s, a in zip(mic, mic_assign):
        s["speaker"] = "本地" if len(mic_order) <= 1 or a < 0 else f"说话人{mic_order.get(a, 1)}"
    for s, a in zip(sysm, sys_assign):
        s["speaker"] = "对方" if len(sys_order) <= 1 or a < 0 else f"远端{sys_order.get(a, 1)}"

    write(args.dir, segments)
    print(json.dumps({"event": "done", "speakers": max(1, len(mic_order) + len(sys_order)), "segments": len(segments)}))
    return 0


def write(session_dir, segments):
    segments.sort(key=lambda s: s.get("start", 0))
    with open(os.path.join(session_dir, "transcript.json"), "w", encoding="utf-8") as fh:
        json.dump(segments, fh, ensure_ascii=False, indent=2)
    lines = []
    for s in segments:
        start = float(s.get("start", 0))
        h = int(start // 3600)
        m = int((start % 3600) // 60)
        sec = int(start % 60)
        who = s.get("speaker") or ("对方" if s.get("track") == "system" else "本地")
        lines.append(f"[{h:02d}:{m:02d}:{sec:02d}] {who}: {s.get('text', '')}")
    with open(os.path.join(session_dir, "transcript.txt"), "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + ("\n" if lines else ""))


if __name__ == "__main__":
    sys.exit(main())
