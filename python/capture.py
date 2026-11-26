"""Dual-track meeting capture for dsh-meeting (VAD-segmented, pausable).

Records microphone and system loopback (WASAPI) as 16 kHz mono WAV
utterances cut on speech pauses (WebRTC VAD). While <dir>/.pause exists the
capture drops audio and flushes any in-progress utterance.

Layout:
  <dir>/mic/<start-seconds>.wav
  <dir>/system/<start-seconds>.wav
  <dir>/meta.json
"""

import argparse
import json
import os
import sys
import threading
import time
import wave

import numpy as np

SR = 16000
FRAME = 320            # 20 ms
PREROLL = 15           # 300 ms
START_FRAMES = 3       # 60 ms of speech starts an utterance
END_SILENCE = 15       # 300 ms of silence closes it
MAX_UTT = 30.0
MIN_UTT = 0.35


def emit(**kw):
    print(json.dumps(kw, ensure_ascii=False), flush=True)


def to_pcm16(samples):
    return (np.clip(samples, -1.0, 1.0) * 32767.0).astype(np.int16)


def write_wav(path, samples):
    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(to_pcm16(samples).tobytes())


class Segmenter:
    def __init__(self, out_dir, track, paused):
        import webrtcvad

        self.out_dir = out_dir
        self.track = track
        self.paused = paused
        self.vad = webrtcvad.Vad(2)
        self.pending = np.zeros(0, dtype=np.float32)
        self.pre = []
        self.state = "idle"
        self.utt = []
        self.utt_start = 0.0
        self.speech = 0
        self.silence = 0
        self.sample_pos = 0
        os.makedirs(out_dir, exist_ok=True)

    def feed(self, samples):
        if self.paused.is_set():
            self._discard()
            return
        self.pending = np.concatenate([self.pending, np.asarray(samples, dtype=np.float32).reshape(-1)])
        while len(self.pending) >= FRAME:
            frame = self.pending[:FRAME]
            self.pending = self.pending[FRAME:]
            pcm = to_pcm16(frame).tobytes()
            try:
                voiced = self.vad.is_speech(pcm, SR)
            except Exception:
                voiced = False
            now = self.sample_pos / SR
            self.sample_pos += FRAME
            if self.state == "idle":
                self.pre.append(frame)
                if len(self.pre) > PREROLL:
                    self.pre.pop(0)
                if voiced:
                    self.speech += 1
                    if self.speech >= START_FRAMES:
                        self.state = "speech"
                        self.utt = list(self.pre)
                        self.utt_start = max(0.0, now - len(self.pre) * FRAME / SR)
                        self.silence = 0
                        self.speech = 0
                else:
                    self.speech = 0
            else:
                self.utt.append(frame)
                if voiced:
                    self.silence = 0
                else:
                    self.silence += 1
                    if self.silence >= END_SILENCE:
                        self.flush()
                if len(self.utt) * FRAME / SR >= MAX_UTT:
                    self.flush()

    def _discard(self):
        self.pending = np.zeros(0, dtype=np.float32)
        self.pre = []
        if self.state == "speech":
            self.flush()
        else:
            self.state = "idle"
            self.speech = 0
            self.silence = 0

    def flush(self):
        samples = np.concatenate(self.utt) if self.utt else np.zeros(0, dtype=np.float32)
        start = self.utt_start
        self.utt = []
        self.state = "idle"
        self.speech = 0
        self.silence = 0
        self.pre = []
        if len(samples) / SR < MIN_UTT:
            return
        name = f"{start:010.3f}.wav"
        try:
            write_wav(os.path.join(self.out_dir, name), samples)
            emit(event="chunk", track=self.track, file=name, offset=round(start, 3), seconds=round(len(samples) / SR, 2))
        except Exception as exc:  # noqa: BLE001
            emit(event="error", track=self.track, error=str(exc))

    def flush_all(self):
        self._discard()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", required=True)
    ap.add_argument("--stop-file", required=True)
    ap.add_argument("--pause-file", default="")
    ap.add_argument("--source", default="both", choices=["both", "mic", "system"])
    args = ap.parse_args()

    os.makedirs(args.dir, exist_ok=True)
    if os.path.exists(args.stop_file):
        os.remove(args.stop_file)
    pause_file = args.pause_file or os.path.join(args.dir, ".pause")

    started_wall = time.time()
    meta = {"startedAt": time.strftime("%Y-%m-%dT%H:%M:%S"), "sampleRate": SR, "vad": "webrtc", "tracks": []}
    paused = threading.Event()
    writers = {}
    stop = threading.Event()
    threads = []

    def mic_loop():
        try:
            import sounddevice as sd
        except Exception as exc:  # noqa: BLE001
            emit(event="error", track="mic", error=str(exc))
            return
        while not stop.is_set():
            if paused.is_set():
                time.sleep(0.15)
                continue
            try:
                with sd.InputStream(samplerate=SR, channels=1, dtype="float32", blocksize=FRAME) as stream:
                    while not stop.is_set() and not paused.is_set():
                        data, overflowed = stream.read(FRAME)
                        if overflowed:
                            emit(event="warn", track="mic", status="overflow")
                        writers["mic"].feed(data.reshape(-1))
            except Exception as exc:  # noqa: BLE001
                emit(event="error", track="mic", error=str(exc))
                time.sleep(0.5)

    def system_loop():
        try:
            import soundcard as sc
        except Exception as exc:  # noqa: BLE001
            emit(event="error", track="system", error=str(exc))
            return
        while not stop.is_set():
            if paused.is_set():
                time.sleep(0.15)
                continue
            try:
                speaker = sc.default_speaker()
                loop = sc.get_microphone(str(speaker.name), include_loopback=True)
                with loop.recorder(samplerate=SR, channels=1, blocksize=FRAME) as rec:
                    while not stop.is_set() and not paused.is_set():
                        data = rec.record(numframes=FRAME).reshape(-1).astype(np.float32)
                        writers["system"].feed(data)
            except Exception as exc:  # noqa: BLE001
                emit(event="error", track="system", error=str(exc))
                time.sleep(0.5)

    if args.source in ("both", "mic"):
        writers["mic"] = Segmenter(os.path.join(args.dir, "mic"), "mic", paused)
        meta["tracks"].append("mic")
        t = threading.Thread(target=mic_loop, daemon=True)
        t.start()
        threads.append(t)
    if args.source in ("both", "system"):
        writers["system"] = Segmenter(os.path.join(args.dir, "system"), "system", paused)
        meta["tracks"].append("system")
        t = threading.Thread(target=system_loop, daemon=True)
        t.start()
        threads.append(t)

    with open(os.path.join(args.dir, "meta.json"), "w", encoding="utf-8") as fh:
        json.dump(meta, fh, ensure_ascii=False, indent=2)
    emit(event="started", dir=os.path.abspath(args.dir), tracks=meta["tracks"])

    while not stop.is_set():
        if os.path.exists(args.stop_file):
            break
        want_pause = os.path.exists(pause_file)
        if want_pause and not paused.is_set():
            paused.set()
            for w in writers.values():
                w.flush_all()
            emit(event="paused")
        elif not want_pause and paused.is_set():
            paused.clear()
            emit(event="resumed")
        if time.time() - started_wall > 4 * 3600:
            emit(event="timeout")
            break
        time.sleep(0.2)

    stop.set()
    paused.set()
    time.sleep(0.4)
    for w in writers.values():
        w.flush_all()
    emit(event="stopped", seconds=round(time.time() - started_wall, 1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
