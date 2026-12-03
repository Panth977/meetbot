# MeetBot speech service: voiceprints (SpeechBrain ECAPA), speech-to-text (faster-whisper + AI4Bharat
# IndicConformer), text-to-speech (Kokoro ONNX). CPU only.
FROM python:3.11-slim
RUN apt-get update && apt-get install -y --no-install-recommends espeak-ng libsndfile1 && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir torch torchaudio --index-url https://download.pytorch.org/whl/cpu \
 && pip install --no-cache-dir "speechbrain>=1.0" numpy soundfile "transformers>=4.46" onnxruntime faster-whisper kokoro-onnx
ENV HF_HOME=/models/hf PYTHONUNBUFFERED=1
WORKDIR /app
COPY server.py .
CMD ["python", "server.py"]
