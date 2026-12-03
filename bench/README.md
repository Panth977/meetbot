# Speech-to-text benchmark

How MeetBot's local speech-to-text was chosen, and the tools to rerun the comparison on your own audio when a
new model comes out. Nothing here runs in production; `embedder/server.py` holds the pipeline that won.

## What was compared (December 2026, Gujarati + English meetings)

Three test sets:

- **FLEURS gu** — 60 read Gujarati sentences with exact transcripts (word error rate, WER).
- **FLEURS en** — 40 read English sentences (WER).
- **Real meetings** — 160 lines from a 2-hour office meeting recorded on a laptop (conversational Gujarati
  with a lot of English), half of them lines the old pipeline left empty. Reference: a commercial API's
  transcript (Sarvam `saaras:v4`), compared on a romanised consonant skeleton (`score.py: skel`) because spelling
  of English words in Gujarati script varies. Treat it as a relative score, not an absolute error rate.

| Engine | FLEURS gu WER | FLEURS en WER | Real meetings (skeleton CER) | Empty lines (real) | Speed (× real time) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Old pipeline: Whisper-small language guess → IndicConformer RNNT | 15.1 | 6.5 | 63.6 | 44 % | 0.6 (CPU) |
| IndicConformer 600M RNNT | **15.1** | — | 65.5 | 50 % | 0.10 (CPU) |
| IndicConformer, CTC when RNNT is empty, 10 s pieces | 16.1 | — | 59.0 | 19 % | 0.14 (CPU) |
| Gemma 4 E2B (bf16) | 25.0 | 10.1 | 41.6 | 0 % | 0.27 (M1 Max GPU) |
| Gemma 4 E4B (bf16) | — | — | 40.5 | 0 % | 0.93 (M1 Max GPU) |
| Gemma 4 E2B, llama.cpp Q5_K_M | — | — | 42.6 | 0 % | 0.18 (M1 Max) |
| Gemma 4 E2B, llama.cpp Q8_0 | — | — | 45.2 | 0 % | 0.24 |
| Gemma 4 E2B, llama.cpp Q4_0 | — | — | 56.0 (loops without a repeat guard) | 0 % | 0.13 |
| Gemma 4 E2B told IndicConformer's draft | — | — | 42.9 | 0 % | 1.0 |
| Whisper large-v3-turbo | — | **5.8** | (too slow on CPU for Gujarati: 4× real time) | | 0.46 (CPU) |
| Whisper small | — | 6.5 | | | 0.17 (CPU) |
| **Hybrid (shipped)**: VAD pieces → English: Whisper-small; Indian: IndicConformer, Gemma 4 E2B Q5 when IndicConformer gives < 4 characters per second | **16.1** | 6.5 | **40.2** | 0 % | |

Also tried: Meta Omnilingual ASR CTC 1B (wrong scripts for Gujarati, 10× slower than real time on a laptop CPU),
Qwen3-ASR (no Gujarati). Language ID: SpeechBrain VoxLingua107 (English vs all Indian languages together)
routed 40/40 English and 0/231 Gujarati lines to English; Whisper-small's guess had turned Gujarati into
made-up English ("Thank you.").

What each model is good at: IndicConformer is the most exact on clear Gujarati but its RNNT decoder returns
nothing on a large share of real recordings, especially English-heavy or far speech; Gemma 4 almost never returns
nothing and handles code-mixed speech much better, but invents words more often on short or unclear lines.
The hybrid keeps IndicConformer where it is confident and lets Gemma fill the rest.

## Clean-up before speech-to-text? No.

Same 160 real-meeting lines, run through the live hybrid pipeline on the server with each clean-up first:

| Before speech-to-text | Real meetings (skeleton CER) | Empty lines |
| --- | ---: | ---: |
| nothing (raw sound) | **42.0** | 1 |
| WPE dereverberation (room echo) | 44.2 | 6 |
| DeepFilterNet 3 (noise) | 53.3 | 19 |

Both models were trained on noisy speech and hear better on the raw signal; DeepFilterNet removes quiet and far
speech along with the noise. So transcripts use the raw sound (`STT_DENOISE=none`) and the clean-up is applied only
to the recording people listen to (Rooms › Clean-up: Off · Noise · Noise + echo).

## Running it

```sh
python3.12 -m venv .venv && .venv/bin/pip install torch torchaudio torchvision pillow "transformers>=5" accelerate \
  librosa soundfile faster-whisper onnxruntime jiwer indic-transliteration silero-vad speechbrain huggingface_hub
# a test set: set/<name>.json = [{"id", "wav" (16 kHz mono), "ref", "ref_roman"?, "group"?}]
.venv/bin/python bench/run.py ic_rnnt <name>          # engines: see ENG in run.py
LLAMA=http://127.0.0.1:8095 .venv/bin/python bench/llama_run.py set/<name>.json <name> out/llama_x__<name>.json llama_x
.venv/bin/python bench/score.py                        # table over out/*.json (set names are listed in score.py)
G=llama_x .venv/bin/python bench/hyb.py                # hybrid thresholds from saved outputs
```

Your own recordings make the best test set: real rooms, real accents and your colleagues' vocabulary.
