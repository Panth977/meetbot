"""Speech-to-text engines for the benchmark (bench/README.md). Each takes float32 16 kHz mono audio and returns text."""
import os, re, time
import numpy as np
import torch

RATE = 16000
_m = {}
def get(name, fn):
    if name not in _m: _m[name] = fn()
    return _m[name]

# ── IndicConformer 600M multilingual (AI4Bharat) ──
def _ic():
    from transformers import AutoModel
    return AutoModel.from_pretrained("sunilmahendrakar/indic-conformer-600m-multilingual", trust_remote_code=True)
def ic(x, lang="gu", mode="rnnt", chunk=30):
    m = get("ic", _ic); out = []
    with torch.inference_mode():
        for i in range(0, len(x), chunk * RATE):
            p = x[i:i + chunk * RATE]
            if len(p) >= RATE // 4: out.append(m(torch.from_numpy(np.ascontiguousarray(p)).unsqueeze(0), lang, mode))
    return re.sub(r"\s+", " ", " ".join(t for t in out if t)).strip()

# ── faster-whisper ──
def _fw(size):
    from faster_whisper import WhisperModel
    return lambda: WhisperModel(size, device="cpu", compute_type="int8", cpu_threads=8)
def whisper(x, size="small", lang=None, beam=3):
    w = get("fw-" + size, _fw(size))
    segs, info = w.transcribe(x, beam_size=beam, language=lang, without_timestamps=True, vad_filter=False, condition_on_previous_text=False)
    t = " ".join(s.text.strip() for s in segs).strip()
    return t, info.language, float(info.language_probability)
def lid(x, size="small"):
    w = get("fw-" + size, _fw(size))
    _, info = w.transcribe(x, beam_size=1, language=None, without_timestamps=True, vad_filter=False, condition_on_previous_text=False, max_new_tokens=1)
    return info.language, float(info.language_probability), dict(info.all_language_probs[:5]) if info.all_language_probs else {}
TURBO = "deepdml/faster-whisper-large-v3-turbo-ct2"

# ── Gemma 4 (E2B / E4B): multimodal LLM with an audio encoder, prompted for ASR ──
def _gemma(mid):
    def f():
        from transformers import AutoProcessor, AutoModelForMultimodalLM
        p = AutoProcessor.from_pretrained(mid)
        m = AutoModelForMultimodalLM.from_pretrained(mid, dtype=torch.bfloat16, device_map=os.environ.get("GEMMA_DEVICE", "mps"))
        return p, m
    return f
GEMMA_PROMPT = ("Transcribe the following speech segment in {L} into {L} text.\n\nFollow these specific instructions for formatting the answer:\n"
                "* Only output the transcription, with no newlines.\n* When transcribing numbers, write the digits, i.e. write 1.7 and not one point seven, and write 3 instead of three.")
def gemma(x, size="E2B", lang="Gujarati", prompt=None):
    p, m = get("gemma-" + size, _gemma(f"google/gemma-4-{size}-it"))
    msgs = [{"role": "user", "content": [{"type": "audio", "audio": x}, {"type": "text", "text": prompt or GEMMA_PROMPT.format(L=lang)}]}]
    inp = p.apply_chat_template(msgs, add_generation_prompt=True, tokenize=True, return_dict=True, return_tensors="pt").to(m.device)
    with torch.inference_mode():
        out = m.generate(**inp, max_new_tokens=256, do_sample=False)
    return p.decode(out[0][inp["input_ids"].shape[-1]:], skip_special_tokens=True).strip()

# ── Silero VAD: speech regions → pieces of at most `maxs` seconds, cut at pauses ──
def _vad():
    from silero_vad import load_silero_vad
    return load_silero_vad()
def vad_pieces(x, maxs=12.0, min_sil_ms=250):
    from silero_vad import get_speech_timestamps
    ts = get_speech_timestamps(torch.from_numpy(x), get("vad", _vad), sampling_rate=RATE, min_silence_duration_ms=min_sil_ms, speech_pad_ms=120)
    pieces, cur = [], None
    for t in ts:
        s, e = t["start"], t["end"]
        if cur and (e - cur[0]) <= maxs * RATE: cur[1] = e
        else:
            if cur: pieces.append(cur)
            cur = [s, e]
        while cur[1] - cur[0] > maxs * RATE:  # one long run without a pause: hard cut
            pieces.append([cur[0], cur[0] + int(maxs * RATE)]); cur[0] += int(maxs * RATE)
    if cur: pieces.append(cur)
    return [x[a:b] for a, b in pieces if b - a >= RATE // 4]

def ic_vad(x, lang="gu"):
    out = []
    for p in vad_pieces(x):
        t = ic(p, lang) or ic(p, lang, mode="ctc")
        if t: out.append(t)
    return " ".join(out)

# ── language ID: SpeechBrain ECAPA trained on VoxLingua107 (gu, hi, en, …) ──
def _vl():
    from speechbrain.inference.classifiers import EncoderClassifier
    return EncoderClassifier.from_hparams(source="speechbrain/lang-id-voxlingua107-ecapa", savedir=os.environ.get("MODELS", "models") + "/vl107", run_opts={"device": "cpu"})
def lid_vl(x):
    m = get("vl", _vl)
    with torch.no_grad():
        out = m.classify_batch(torch.from_numpy(x).unsqueeze(0))
    probs = out[0].exp().squeeze()
    labs = m.hparams.label_encoder
    top = torch.topk(probs, 3)
    return [(labs.decode_ndim(int(i)).split(":")[0], round(float(p), 3)) for p, i in zip(top.values, top.indices)]
