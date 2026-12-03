"""MeetBot speech service (private network only). Free, local, CPU.

POST /embed       16-bit mono WAV -> {"embedding": [192 floats]}        speaker voiceprint (SpeechBrain ECAPA)
POST /transcribe  16-bit mono WAV -> {"text", "lang", "engine", "lang_prob"}
                  faster-whisper (small, int8) detects the language. English stays with Whisper; Indian
                  languages go to AI4Bharat IndicConformer 600M (RNNT), which beat Whisper by far on Gujarati
                  (ORCH-75: 17.5 % vs 52 % WER). ?lang=gu|hi|en forces a language.
POST /tts         {"text", "lang": "en"|"hi", "voice"?} -> 24 kHz WAV        Kokoro 82M (ONNX)
GET  /            status: which models are loaded

Models load on first use and are dropped after IDLE_SEC without use, so a small server (7 GB) keeps room for
meeting bots. Weights cache in /models.
"""
import gc
import io
import json
import os
import re
import threading
import time
import urllib.request
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import torch

torch.set_num_threads(int(os.environ.get("THREADS", "4")))
RATE = 16000
IDLE_SEC = int(os.environ.get("IDLE_SEC", "600"))
WHISPER_SIZE = os.environ.get("WHISPER_MODEL", "small")
IC_MODEL = os.environ.get("IC_MODEL", "sunilmahendrakar/indic-conformer-600m-multilingual")  # public copy of ai4bharat's gated repo
INDIC_DEFAULT = os.environ.get("STT_INDIC_DEFAULT", "gu")
INDIC = {"gu", "hi", "mr", "bn", "ta", "te", "kn", "ml", "pa", "or", "as", "ur", "ne", "sa", "sd"}
KOKORO_URL = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"

_lock = threading.Lock()
_models = {}
_used = {}


def _get(name, loader):
    if name not in _models:
        t = time.time()
        _models[name] = loader()
        print(f"loaded {name} in {time.time() - t:.1f}s", flush=True)
    _used[name] = time.time()
    return _models[name]


def _reaper():
    while True:
        time.sleep(30)
        with _lock:
            for name in [n for n, t in _used.items() if n in _models and time.time() - t > IDLE_SEC]:
                del _models[name]
                print(f"unloaded {name} (idle)", flush=True)
            gc.collect()


def ecapa():
    from speechbrain.inference.speaker import EncoderClassifier
    return EncoderClassifier.from_hparams(source="speechbrain/spkrec-ecapa-voxceleb", savedir="/models/ecapa", run_opts={"device": "cpu"})


def whisper():
    from faster_whisper import WhisperModel
    return WhisperModel(WHISPER_SIZE, device="cpu", compute_type="int8", download_root="/models/whisper", cpu_threads=int(os.environ.get("THREADS", "4")))


def indic():
    from transformers import AutoModel
    return AutoModel.from_pretrained(IC_MODEL, trust_remote_code=True)


def kokoro():
    from kokoro_onnx import Kokoro
    d = "/models/kokoro"
    os.makedirs(d, exist_ok=True)
    for f in ("kokoro-v1.0.onnx", "voices-v1.0.bin"):
        p = os.path.join(d, f)
        if not os.path.exists(p):
            urllib.request.urlretrieve(KOKORO_URL + f, p + ".part")
            os.rename(p + ".part", p)
    return Kokoro(os.path.join(d, "kokoro-v1.0.onnx"), os.path.join(d, "voices-v1.0.bin"))


def load_wav(buf: bytes) -> np.ndarray:
    with wave.open(io.BytesIO(buf)) as w:
        if w.getsampwidth() != 2:
            raise ValueError("need 16-bit PCM")
        x = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
        if w.getnchannels() > 1:
            x = x.reshape(-1, w.getnchannels()).mean(axis=1)
        if w.getframerate() != RATE:
            n = int(len(x) * RATE / w.getframerate())
            x = np.interp(np.linspace(0, len(x) - 1, n), np.arange(len(x)), x).astype(np.float32)
    return x


def embed(x):
    m = _get("ecapa", ecapa)
    with torch.no_grad():
        e = m.encode_batch(torch.from_numpy(x).unsqueeze(0)).squeeze().numpy()
    return (e / (np.linalg.norm(e) + 1e-9)).tolist()


def transcribe(x, force=None):
    w = _get("whisper", whisper)
    lang, prob = force, 1.0
    if not force:
        _, info = w.transcribe(x, beam_size=1, language=None, without_timestamps=True, vad_filter=False, condition_on_previous_text=False, max_new_tokens=1)
        lang, prob = info.language, float(info.language_probability)
    if lang == "en" and (force or prob >= 0.5):
        segs, _ = w.transcribe(x, beam_size=3, language="en", without_timestamps=True, vad_filter=False, condition_on_previous_text=False)
        return {"text": " ".join(s.text.strip() for s in segs).strip(), "lang": "en", "lang_prob": round(prob, 2), "engine": f"whisper-{WHISPER_SIZE}"}
    # Whisper can't tell Gujarati from Hindi/Urdu/Nepali, so non-English speech goes to the default Indian
    # language (STT_INDIC_DEFAULT, gu). STT_TRUST_LID=1 uses Whisper's guess instead.
    ic_lang = lang if os.environ.get("STT_TRUST_LID") == "1" and lang in INDIC and lang != "ur" else INDIC_DEFAULT
    if force:
        ic_lang = force
    m = _get("indic", indic)
    out = []
    with torch.inference_mode():
        for i in range(0, len(x), 30 * RATE):
            piece = x[i:i + 30 * RATE]
            if len(piece) >= RATE // 4:
                out.append(m(torch.from_numpy(np.ascontiguousarray(piece)).unsqueeze(0), ic_lang, "rnnt"))
    text = re.sub(r"\s+", " ", " ".join(t for t in out if t)).strip()
    return {"text": text, "lang": ic_lang, "lang_prob": round(prob, 2), "detected": lang, "engine": "indicconformer-600m/rnnt"}


VOICES = {"en": ("af_heart", "en-us"), "hi": ("hf_alpha", "hi")}


def tts(text, lang="en", voice=None):
    if lang not in VOICES:
        raise ValueError(f"no local voice for '{lang}' (en, hi)")
    v, code = VOICES[lang]
    k = _get("kokoro", kokoro)
    samples, sr = k.create(text, voice=voice or v, speed=1.0, lang=code)
    pcm = (np.clip(samples, -1, 1) * 32767).astype(np.int16).tobytes()
    b = io.BytesIO()
    with wave.open(b, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes(pcm)
    return b.getvalue()


class H(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype="application/json"):
        b = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        self._send(200, {"ok": True, "loaded": sorted(_models), "whisper": WHISPER_SIZE, "indic": IC_MODEL, "idle_sec": IDLE_SEC})

    def do_POST(self):
        try:
            n = int(self.headers.get("content-length", "0"))
            body = self.rfile.read(n)
            path, _, query = self.path.partition("?")
            q = dict(p.split("=", 1) for p in query.split("&") if "=" in p)
            with _lock:
                if path == "/embed":
                    x = load_wav(body)
                    if len(x) < RATE * 0.5:
                        return self._send(400, {"error": "audio shorter than 0.5 s"})
                    return self._send(200, {"embedding": [round(v, 6) for v in embed(x)], "seconds": round(len(x) / RATE, 2)})
                if path == "/transcribe":
                    x = load_wav(body)
                    t = time.time()
                    r = transcribe(x, q.get("lang"))
                    r["seconds"] = round(len(x) / RATE, 2)
                    r["took"] = round(time.time() - t, 2)
                    return self._send(200, r)
                if path == "/tts":
                    j = json.loads(body or b"{}")
                    return self._send(200, tts(j["text"], j.get("lang", "en"), j.get("voice")), "audio/wav")
            self._send(404, {"error": "not found"})
        except Exception as ex:  # noqa: BLE001
            self._send(400, {"error": f"{ex.__class__.__name__}: {ex}"})

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    threading.Thread(target=_reaper, daemon=True).start()
    print("speech service ready on :8090", flush=True)
    ThreadingHTTPServer(("0.0.0.0", 8090), H).serve_forever()
