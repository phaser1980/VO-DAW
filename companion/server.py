"""Local TTS companion for the StateVO browser DAW.

The DAW is a static page and can't run a model itself, so this small server
runs on your PC (Docker under WSL2, or a venv) and the page calls it over
localhost. Only the DAW origin is allowed to read its responses.

Endpoints
  GET  /health                  -> backend status
  POST /voice                   -> upload a reference WAV (>5 s), returns voice_id
  POST /synthesize {text,voice_id} -> WAV bytes
"""

import hashlib
import io
import os
import threading
from contextlib import asynccontextmanager
from pathlib import Path

import numpy as np
import soundfile as sf
from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel, Field
from starlette.middleware.cors import CORSMiddleware

BACKEND = os.environ.get("CHATTERBOX_BACKEND", "nano")
DEVICE = os.environ.get("CHATTERBOX_DEVICE", "cpu")
VOICE_DIR = Path(os.environ.get("TTS_VOICE_DIR", "voices"))
ALLOWED_ORIGINS = [
    o.strip()
    for o in os.environ.get("TTS_ALLOWED_ORIGINS", "https://phaser1980.github.io").split(",")
    if o.strip()
]

MIN_REF_SEC = 5.0  # Chatterbox asserts the reference prompt is longer than 5 s
MAX_REF_SEC = 60.0
MAX_TEXT_CHARS = 1000

MAX_VOICE_BYTES = 20 * 1024 * 1024


class _StubModel:
    """Test double with the same surface as ChatterboxTurboTTS. Emits a tone, not speech."""

    sr = 24000

    def prepare_conditionals(self, wav_path, **_):
        self.ref = wav_path

    def generate(self, text, **_):
        n = int(self.sr * max(0.3, 0.06 * len(text)))
        t = np.arange(n) / self.sr
        return (0.2 * np.sin(2 * np.pi * 330 * t)).astype(np.float32)


def load_model():
    if BACKEND == "stub":
        return _StubModel()
    if BACKEND != "nano":
        raise RuntimeError(f"Unknown CHATTERBOX_BACKEND={BACKEND!r}")
    from chatterbox.tts_turbo import ChatterboxTurboTTS

    return ChatterboxTurboTTS.from_pretrained(device=DEVICE, nano=True)


class Engine:
    """One model, one lock: generation is serialised and the reference voice is only re-prepared when it changes."""

    def __init__(self, model):
        self.model = model
        self.lock = threading.Lock()
        self.prepared_voice = None

    def synthesize(self, text, voice_path):
        with self.lock:
            if self.prepared_voice != voice_path:
                self.model.prepare_conditionals(str(voice_path))
                self.prepared_voice = voice_path
            wav = self.model.generate(text)
        if hasattr(wav, "detach"):
            wav = wav.detach().cpu().numpy()
        return np.asarray(wav, dtype=np.float32).reshape(-1), int(self.model.sr)


@asynccontextmanager
async def lifespan(_app):
    _app.state.engine = Engine(load_model())
    VOICE_DIR.mkdir(parents=True, exist_ok=True)
    yield


app = FastAPI(title="StateVO TTS companion", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type"],
    expose_headers=["X-Duration-Sec", "X-Sample-Rate"],
)


@app.middleware("http")
async def private_network_access(request: Request, call_next):
    # Chrome sends this preflight when a public https page calls localhost.
    response = await call_next(request)
    if request.headers.get("access-control-request-private-network") == "true":
        response.headers["Access-Control-Allow-Private-Network"] = "true"
    return response


def _engine() -> Engine:
    engine = getattr(app.state, "engine", None)
    if engine is None:
        raise HTTPException(503, "Model is still loading.")
    return engine


@app.get("/health")
def health():
    return {
        "ok": True,
        "backend": BACKEND,
        "device": DEVICE,
        "ready": getattr(app.state, "engine", None) is not None,
    }


@app.post("/voice")
def upload_voice(file: UploadFile = File(...)):
    data = file.file.read(MAX_VOICE_BYTES + 1)
    if len(data) > MAX_VOICE_BYTES:
        raise HTTPException(413, "Reference clip is too large.")
    try:
        info = sf.info(io.BytesIO(data))
    except Exception:
        raise HTTPException(400, "Reference must be a WAV file.")
    duration = info.frames / info.samplerate
    if duration <= MIN_REF_SEC:
        raise HTTPException(400, f"Reference clip must be longer than {MIN_REF_SEC:.0f} s (got {duration:.1f} s).")
    if duration > MAX_REF_SEC:
        raise HTTPException(400, f"Reference clip must be at most {MAX_REF_SEC:.0f} s (got {duration:.1f} s).")

    voice_id = hashlib.sha256(data).hexdigest()[:24]
    (VOICE_DIR / f"{voice_id}.wav").write_bytes(data)
    return {"voice_id": voice_id, "duration_sec": round(duration, 2)}


class SynthRequest(BaseModel):
    text: str = Field(min_length=1, max_length=MAX_TEXT_CHARS)
    voice_id: str = Field(pattern=r"^[0-9a-f]{24}$")


@app.post("/synthesize")
def synthesize(req: SynthRequest):
    engine = _engine()
    voice_path = VOICE_DIR / f"{req.voice_id}.wav"
    if not voice_path.exists():
        raise HTTPException(404, "Unknown voice_id — upload the reference first.")

    wav, sr = engine.synthesize(req.text.strip(), voice_path)
    buf = io.BytesIO()
    sf.write(buf, wav, sr, format="WAV", subtype="PCM_16")
    duration = len(wav) / sr
    return Response(
        content=buf.getvalue(),
        media_type="audio/wav",
        headers={"X-Duration-Sec": f"{duration:.3f}", "X-Sample-Rate": str(sr)},
    )
