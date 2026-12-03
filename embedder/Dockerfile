# MeetBot speech service: voiceprints (SpeechBrain ECAPA), speech-to-text (Silero VAD, VoxLingua107 language ID,
# faster-whisper, AI4Bharat IndicConformer; Gemma 4 through GEMMA_URL), text-to-speech (Kokoro ONNX). CPU only.
FROM python:3.11-slim
RUN apt-get update && apt-get install -y --no-install-recommends espeak-ng libsndfile1 && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir torch torchaudio --index-url https://download.pytorch.org/whl/cpu \
 && pip install --no-cache-dir "speechbrain>=1.0" numpy soundfile "transformers>=4.46" onnxruntime faster-whisper kokoro-onnx
# Silero VAD (pieces at pauses) for the hybrid speech-to-text; separate layer so the big one above stays cached
RUN pip install --no-cache-dir silero-vad
# Clean-up: DeepFilterNet 3 (Rust CLI with the model built in), spectral gating, WPE dereverberation
RUN pip install --no-cache-dir noisereduce nara_wpe \
 && python -c "import urllib.request; urllib.request.urlretrieve('https://github.com/Rikorose/DeepFilterNet/releases/download/v0.5.6/deep-filter-0.5.6-x86_64-unknown-linux-musl', '/usr/local/bin/deep-filter')" \
 && chmod +x /usr/local/bin/deep-filter
ENV HF_HOME=/models/hf PYTHONUNBUFFERED=1
WORKDIR /app
COPY server.py .
CMD ["python", "server.py"]
