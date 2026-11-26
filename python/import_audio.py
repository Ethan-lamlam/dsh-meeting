"""Import an existing recording (phone/other) into a dsh-meeting session.

Decodes any container PyAV understands (m4a/mp3/wav/flac/ogg/mp4...), resamples
to 16 kHz mono, VAD-segments into utterance WAVs under <dir>/mic/, and prints the
same chunk events as capture.py so the host can reuse its transcription loop.
"""

import argparse
import json
import os
import sys
import wave

import numpy as np

SR = 16000
FRAME = 320
PREROLL = 15
START_FRAMES = 3
END_SILENCE = 15
MAX_UTT = 30.0
MIN_UTT = 0.35


def emit(**kw):
    print(json.dumps(kw, ensure_ascii=False), flush=True)


def decode(path):
    import av

    container = av.open(path)
    stream = next((s for s in container.streams if s.type == "audio"), None)
    if stream is None:
        raise RuntimeError("no audio stream")
    resampler = av.AudioResampler(format="s16", layout="mono", rate=SR)
    chunks = []
    for frame in container.decode(stream):
        for out in resampler.resample(frame):
            chunks.append(out.to_ndarray().reshape(-1))
    container.close()
    if not chunks:
        return np.zeros(0, dtype=np.int16)
    return np.concatenate(chunks)


def write_wav(path, pcm):
    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(pcm.astype(np.int16).tobytes())


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--file", required=True)
    ap.add_argument("--dir", required=True)
    args = ap.parse_args()

    import webrtcvad

    pcm = decode(args.file)
    if len(pcm) == 0:
        print(json.dumps({"event": "error", "error": "decoded 0 samples"}, ensure_ascii=False))
        return 1
    duration = len(pcm) / SR
    emit(event="decoded", seconds=round(duration, 1))

    vad = webrtcvad.Vad(2)
    out_dir = os.path.join(args.dir, "mic")
    os.makedirs(out_dir, exist_ok=True)
    meta = {"startedAt": "", "sampleRate": SR, "vad": "webrtc", "source": "import", "file": args.file, "tracks": ["mic"]}
    with open(os.path.join(args.dir, "meta.json"), "w", encoding="utf-8") as fh:
        json.dump(meta, fh, ensure_ascii=False, indent=2)
    emit(event="started", dir=os.path.abspath(args.dir), tracks=["mic"])

    def emit_chunks(utt, start):
        if len(utt) / SR < MIN_UTT:
            return
        name = f"{start:010.3f}.wav"
        write_wav(os.path.join(out_dir, name), utt)
        emit(event="chunk", track="mic", file=name, offset=round(start, 3), seconds=round(len(utt) / SR, 2))

    state = "idle"
    pre = []
    utt = []
    utt_start = 0.0
    speech = 0
    silence = 0
    for i in range(0, len(pcm) - FRAME + 1, FRAME):
        frame = pcm[i:i + FRAME]
        voiced = vad.is_speech(frame.tobytes(), SR)
        now = i / SR
        if state == "idle":
            pre.append(frame)
            if len(pre) > PREROLL:
                pre.pop(0)
            if voiced:
                speech += 1
                if speech >= START_FRAMES:
                    state = "speech"
                    utt = list(pre)
                    utt_start = max(0.0, now - len(pre) * FRAME / SR)
                    silence = 0
                    speech = 0
            else:
                speech = 0
        else:
            utt.append(frame)
            if voiced:
                silence = 0
            else:
                silence += 1
                if silence >= END_SILENCE:
                    emit_chunks(np.concatenate(utt), utt_start)
                    utt = []
                    state = "idle"
                    silence = 0
            if len(utt) / SR >= MAX_UTT:
                emit_chunks(np.concatenate(utt), utt_start)
                utt = []
                state = "idle"
                silence = 0
    if state == "speech" and utt:
        emit_chunks(np.concatenate(utt), utt_start)

    emit(event="stopped", seconds=round(duration, 1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
