FROM python:3.11-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git libsndfile1 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# CPU build of torch 2.6.0 (the version Chatterbox pins). Nano runs on CPU.
RUN pip install --no-cache-dir torch==2.6.0 torchaudio==2.6.0 \
      --index-url https://download.pytorch.org/whl/cpu

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY server.py .

ENV CHATTERBOX_BACKEND=nano \
    CHATTERBOX_DEVICE=cpu \
    TTS_VOICE_DIR=/data/voices \
    HF_HOME=/data/hf

EXPOSE 8800
CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8800"]
