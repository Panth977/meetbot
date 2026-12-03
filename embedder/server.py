"""MeetBot speech service (private network only). Free, local, CPU.

POST /embed       16-bit mono WAV -> {"embedding": [192 floats]}        speaker voiceprint (SpeechBrain ECAPA)
POST /transcribe  16-bit mono WAV -> {"text", "lang", "engine", "pieces"}
                  STT_PIPELINE=hybrid (default), the winner of the ORCH-82 benchmark (bench/README.md):
                    1. Silero VAD cuts the audio at pauses into pieces of at most 25 s;
                    2. SpeechBrain VoxLingua107 tells English from Indian languages (Whisper-small's guess
                       turned Gujarati into made-up English);
                    3. English -> faster-whisper; Indian -> AI4Bharat IndicConformer 600M (RNNT, CTC when RNNT
                       returns nothing - its RNNT decoder goes blank on many real recordings);
                    4. when IndicConformer gives little or no text for the length of the piece (English-heavy,
                       code-mixed or far speech), Gemma 4 E2B transcribes the piece instead, through any
                       OpenAI-compatible server with audio input (llama.cpp llama-server, GEMMA_URL).
                  Other pipelines: indic (IndicConformer only), gemma (Gemma only), whisper (Whisper only).
                  ?lang=gu|hi|en forces a language; ?pipeline= overrides STT_PIPELINE for one call.
POST /denoise     16-bit mono WAV, ?mode= -> cleaned 16-bit WAV (same rate and length), for recordings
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
import unicodedata
import urllib.parse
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
PIPELINE = os.environ.get("STT_PIPELINE", "hybrid")
GEMMA_URL = os.environ.get("GEMMA_URL", "").rstrip("/")          # e.g. http://172.19.0.1:8095 (llama-server)
GEMMA_DENSITY = float(os.environ.get("STT_GEMMA_DENSITY", "4"))  # chars/s below which IndicConformer's text is "too thin"
MAX_PIECE = float(os.environ.get("STT_MAX_PIECE", "25"))
# Clean-up for recordings (/denoise) and, optionally, before speech-to-text:
#   none | df (DeepFilterNet 3: noise, hum, chatter) | nr (spectral gating) | wpe (dereverberation: room echo)
#   | wpe+df. For speech-to-text keep none: on real meetings DeepFilterNet raised the error score from 43 to 53
#   and WPE to 44 (bench/README.md); the recognisers do better on the raw sound.
STT_DENOISE = os.environ.get("STT_DENOISE", "none")
DF_BIN = os.environ.get("DEEP_FILTER", "deep-filter")
DF_ATTEN = os.environ.get("DF_ATTEN_DB", "30")   # dB; full suppression adds artefacts that confuse the recognisers
LANG_NAMES = {"gu": "Gujarati", "hi": "Hindi", "en": "English", "mr": "Marathi", "bn": "Bengali", "ta": "Tamil", "te": "Telugu",
              "kn": "Kannada", "ml": "Malayalam", "pa": "Punjabi", "or": "Odia", "ur": "Urdu"}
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


def vad():
    from silero_vad import load_silero_vad
    return load_silero_vad()


def voxlingua():
    from speechbrain.inference.classifiers import EncoderClassifier
    return EncoderClassifier.from_hparams(source="speechbrain/lang-id-voxlingua107-ecapa", savedir="/models/voxlingua", run_opts={"device": "cpu"})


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


def _wav_bytes(x, rate=RATE):
    b = io.BytesIO()
    with wave.open(b, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
        w.writeframes((np.clip(x, -1, 1) * 32767).astype(np.int16).tobytes())
    return b.getvalue()


def deepfilter(x, atten=None):
    """DeepFilterNet 3 (Rust CLI, model built in). Delay-compensated, so the output lines up with the input."""
    import subprocess
    import tempfile
    with tempfile.TemporaryDirectory() as d:
        src, out = os.path.join(d, "in.wav"), os.path.join(d, "out")
        with open(src, "wb") as f:
            f.write(_wav_bytes(x))
        os.mkdir(out)
        subprocess.run([DF_BIN, "-D", "-a", str(atten or DF_ATTEN), "-o", out, src], check=True, capture_output=True, timeout=600)
        y = load_wav(open(os.path.join(out, "in.wav"), "rb").read())
    n = len(x)
    return np.pad(y, (0, max(0, n - len(y))))[:n]


def dereverb(x):
    """WPE (weighted prediction error) dereverberation: removes the room's echo tail, no model needed."""
    from nara_wpe.wpe import wpe
    from nara_wpe.utils import stft, istft
    Y = stft(x[None, :], size=512, shift=128).transpose(2, 0, 1)
    Z = wpe(Y, taps=10, delay=3, iterations=3, statistics_mode="full").transpose(1, 2, 0)
    z = istft(Z, size=512, shift=128)[0]
    return np.pad(z, (0, max(0, len(x) - len(z))))[:len(x)].astype(np.float32)


def spectral_gate(x):
    import noisereduce
    return noisereduce.reduce_noise(y=x, sr=RATE, stationary=False, prop_decrease=0.8).astype(np.float32)


def clean(x, mode=None):
    mode = (mode or STT_DENOISE or "none").lower()
    if mode in ("", "none", "off"):
        return x
    y = x
    for step in re.split(r"[+ ]+", mode.strip()):
        y = {"df": deepfilter, "nr": spectral_gate, "wpe": dereverb}[step](y)
    peak = float(np.abs(y).max() or 1)
    return (y / peak * 0.9 if peak > 1 else y).astype(np.float32)


def pieces(x, maxs=MAX_PIECE):
    """Speech regions (Silero VAD), merged into pieces of at most maxs seconds, cut at pauses."""
    from silero_vad import get_speech_timestamps
    ts = get_speech_timestamps(torch.from_numpy(x), _get("vad", vad), sampling_rate=RATE, min_silence_duration_ms=250, speech_pad_ms=120)
    out, cur = [], None
    for t in ts:
        s, e = t["start"], t["end"]
        if cur and e - cur[0] <= maxs * RATE:
            cur[1] = e
            continue
        if cur:
            out.append(cur)
        cur = [s, e]
        while cur[1] - cur[0] > maxs * RATE:  # no pause long enough: hard cut
            out.append([cur[0], cur[0] + int(maxs * RATE)])
            cur[0] += int(maxs * RATE)
    if cur:
        out.append(cur)
    return [x[a:b] for a, b in out if b - a >= RATE // 4]


def is_english(x):
    """VoxLingua107: English vs every Indian language together. Returns (english?, p_en)."""
    m = _get("voxlingua", voxlingua)
    with torch.no_grad():
        p = m.classify_batch(torch.from_numpy(x).unsqueeze(0))[0].exp().squeeze()
    labs = m.hparams.label_encoder
    en = ind = 0.0
    for i in range(len(p)):
        code = labs.decode_ndim(i).split(":")[0]
        if code == "en":
            en = float(p[i])
        elif code in INDIC or code in ("pa", "sd", "as", "or", "ne", "sa"):
            ind += float(p[i])
    return en > 0.5 and en > ind, round(en, 2)


def whisper_text(x, lang="en"):
    segs, _ = _get("whisper", whisper).transcribe(x, beam_size=3, language=lang, without_timestamps=True, vad_filter=False, condition_on_previous_text=False)
    return " ".join(s.text.strip() for s in segs).strip()


def indic_text(x, lang):
    m = _get("indic", indic)
    with torch.inference_mode():
        t = torch.from_numpy(np.ascontiguousarray(x)).unsqueeze(0)
        txt, how = m(t, lang, "rnnt"), "rnnt"
        if not (txt or "").strip():
            txt, how = m(t, lang, "ctc"), "ctc"
    return re.sub(r"\s+", " ", txt or "").strip(), how


def _collapse(t):
    # a phrase of 1-6 words repeated 3+ times in a row (a decoding loop) -> once
    for n in range(6, 0, -1):
        t = re.sub(r"((?:\S+\s+){%d})(?:\1){2,}" % n, r"\1", t + " ").strip()
    return t


def gemma_text(x, lang):
    if not GEMMA_URL:
        raise RuntimeError("GEMMA_URL is not set")
    b = io.BytesIO()
    with wave.open(b, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(RATE)
        w.writeframes((np.clip(x, -1, 1) * 32767).astype(np.int16).tobytes())
    name = LANG_NAMES.get(lang, "Gujarati")
    # Short prompt: the longer one from Google's card (with "write 1.7 and not one point seven") scored worse and
    # leaked "1.7" into unclear lines.
    prompt = f"Transcribe the following speech segment in {name} into {name} text.\n\nOnly output the transcription, with no newlines."
    body = {"messages": [{"role": "user", "content": [{"type": "input_audio", "input_audio": {"data": __import__("base64").b64encode(b.getvalue()).decode(), "format": "wav"}},
                                                      {"type": "text", "text": prompt}]}],
            "temperature": 0, "max_tokens": int(10 * len(x) / RATE + 24), "repeat_penalty": 1.1, "repeat_last_n": 64}
    req = urllib.request.Request(GEMMA_URL + "/v1/chat/completions", json.dumps(body).encode(), {"content-type": "application/json"})
    r = json.load(urllib.request.urlopen(req, timeout=120))
    t = _collapse(r["choices"][0]["message"]["content"].strip().replace("\n", " "))
    if ECHO.search(t):  # on unclear audio it sometimes repeats the instruction instead of transcribing
        return ""
    # keep the target script, Latin (English words), digits and punctuation; drop stray Thai, Devanagari, …
    keep = SCRIPT.get(lang)
    if keep:
        t = "".join(c for c in t if c.isascii() or keep[0] <= c <= keep[1] or unicodedata.category(c)[0] not in "LM")
    return re.sub(r"\s+", " ", t).strip()


ECHO = re.compile(r"transcri|speech segment|into \w+ text|ટ્રાન્સક્રા|ટ્રાન્સક્રિ", re.I)
SCRIPT = {"gu": ("\u0a80", "\u0aff"), "hi": ("\u0900", "\u097f"), "mr": ("\u0900", "\u097f"), "bn": ("\u0980", "\u09ff"), "pa": ("\u0a00", "\u0a7f"),
          "ta": ("\u0b80", "\u0bff"), "te": ("\u0c00", "\u0c7f"), "kn": ("\u0c80", "\u0cff"), "ml": ("\u0d00", "\u0d7f"), "or": ("\u0b00", "\u0b7f")}


def gemma_ok():
    if not GEMMA_URL:
        return False
    try:
        return urllib.request.urlopen(GEMMA_URL + "/health", timeout=3).status == 200
    except Exception:  # noqa: BLE001
        return False


def transcribe(x, force=None, pipeline=None, denoise=None):
    pipeline = pipeline or PIPELINE
    x = clean(x, denoise)
    parts, used, langs = [], [], []
    ps = pieces(x) if len(x) > 3 * RATE else [x]
    quiet = not ps  # VAD heard no speech: still try IndicConformer on the whole line, but never Gemma (it would invent text)
    for p in ps or [x]:
        sec = len(p) / RATE
        if force:
            lang = force
        elif pipeline in ("hybrid", "indic"):
            lang = "en" if is_english(p)[0] else INDIC_DEFAULT
        else:
            lang = INDIC_DEFAULT
        if pipeline == "whisper" or (lang == "en" and pipeline in ("hybrid", "indic")):
            t, how = whisper_text(p, lang if lang in ("en", "hi", "gu") else None), f"whisper-{WHISPER_SIZE}"
        elif pipeline == "gemma":
            t, how = gemma_text(p, lang), "gemma"
        else:
            t, how = indic_text(p, lang)
            how = "indicconformer/" + how
            if pipeline == "hybrid" and not quiet and len(t.replace(" ", "")) < GEMMA_DENSITY * sec and gemma_ok():
                try:
                    g = gemma_text(p, lang)
                    if g:
                        t, how = g, "gemma"
                except Exception as e:  # noqa: BLE001
                    print("gemma failed:", e, flush=True)
        if t:
            parts.append(t)
        used.append(how)
        langs.append(lang)
    lang = max(set(langs), key=langs.count) if langs else (force or INDIC_DEFAULT)
    return {"text": " ".join(parts).strip(), "lang": lang, "engine": "+".join(dict.fromkeys(used)) or "none", "pieces": len(used), "pipeline": pipeline}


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
        self._send(200, {"ok": True, "loaded": sorted(_models), "whisper": WHISPER_SIZE, "indic": IC_MODEL, "idle_sec": IDLE_SEC,
                         "pipeline": PIPELINE, "denoise": STT_DENOISE, "gemma": GEMMA_URL or None, "gemma_up": gemma_ok()})

    def do_POST(self):
        try:
            n = int(self.headers.get("content-length", "0"))
            body = self.rfile.read(n)
            path, _, query = self.path.partition("?")
            q = {k: v[0] for k, v in urllib.parse.parse_qs(query).items()}
            with _lock:
                if path == "/embed":
                    x = load_wav(body)
                    if len(x) < RATE * 0.5:
                        return self._send(400, {"error": "audio shorter than 0.5 s"})
                    return self._send(200, {"embedding": [round(v, 6) for v in embed(x)], "seconds": round(len(x) / RATE, 2)})
                if path == "/transcribe":
                    x = load_wav(body)
                    t = time.time()
                    r = transcribe(x, q.get("lang"), q.get("pipeline"), q.get("denoise"))
                    r["seconds"] = round(len(x) / RATE, 2)
                    r["took"] = round(time.time() - t, 2)
                    return self._send(200, r)
                if path == "/denoise":
                    return self._send(200, _wav_bytes(clean(load_wav(body), q.get("mode") or "df")), "audio/wav")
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
