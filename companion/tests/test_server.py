import io
import os
import sys
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

os.environ["CHATTERBOX_BACKEND"] = "stub"
os.environ["TTS_VOICE_DIR"] = str(Path(__file__).parent / "_voices")
sys.path.insert(0, str(Path(__file__).parent.parent))

import server  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402


def wav_bytes(seconds, sr=48000):
    buf = io.BytesIO()
    sf.write(buf, np.zeros(int(sr * seconds), dtype=np.float32), sr, format="WAV", subtype="PCM_16")
    return buf.getvalue()


@pytest.fixture()
def client():
    with TestClient(server.app) as c:
        yield c


def test_health_reports_ready_stub(client):
    r = client.get("/health")
    assert r.status_code == 200
    assert r.json() == {"ok": True, "backend": "stub", "device": "cpu", "ready": True}


def test_voice_upload_accepts_clip_longer_than_five_seconds(client):
    r = client.post("/voice", files={"file": ("ref.wav", wav_bytes(6), "audio/wav")})
    assert r.status_code == 200, r.text
    body = r.json()
    assert len(body["voice_id"]) == 24
    assert body["duration_sec"] == pytest.approx(6.0, abs=0.05)


def test_voice_upload_rejects_clip_of_five_seconds_or_less(client):
    r = client.post("/voice", files={"file": ("ref.wav", wav_bytes(5), "audio/wav")})
    assert r.status_code == 400
    assert "longer than 5" in r.json()["detail"]


def test_voice_upload_rejects_non_wav(client):
    r = client.post("/voice", files={"file": ("ref.mp3", b"not audio at all", "audio/mpeg")})
    assert r.status_code == 400


def test_voice_id_is_content_addressed(client):
    data = wav_bytes(6)
    a = client.post("/voice", files={"file": ("a.wav", data, "audio/wav")}).json()["voice_id"]
    b = client.post("/voice", files={"file": ("b.wav", data, "audio/wav")}).json()["voice_id"]
    assert a == b


def test_synthesize_returns_wav_with_headers(client):
    vid = client.post("/voice", files={"file": ("ref.wav", wav_bytes(6), "audio/wav")}).json()["voice_id"]
    r = client.post("/synthesize", json={"text": "Hello there", "voice_id": vid})
    assert r.status_code == 200, r.text
    assert r.headers["content-type"] == "audio/wav"
    assert r.headers["x-sample-rate"] == "24000"
    assert float(r.headers["x-duration-sec"]) > 0
    data, sr = sf.read(io.BytesIO(r.content))
    assert sr == 24000
    assert len(data) > 0


def test_synthesize_unknown_voice_is_404(client):
    r = client.post("/synthesize", json={"text": "hi", "voice_id": "0" * 24})
    assert r.status_code == 404


def test_synthesize_rejects_empty_text(client):
    vid = client.post("/voice", files={"file": ("ref.wav", wav_bytes(6), "audio/wav")}).json()["voice_id"]
    r = client.post("/synthesize", json={"text": "", "voice_id": vid})
    assert r.status_code == 422


def test_cors_allows_only_the_daw_origin(client):
    ok = client.options(
        "/synthesize",
        headers={
            "Origin": "https://phaser1980.github.io",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
        },
    )
    assert ok.headers.get("access-control-allow-origin") == "https://phaser1980.github.io"

    other = client.options(
        "/synthesize",
        headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "POST"},
    )
    assert "access-control-allow-origin" not in other.headers


def test_private_network_access_preflight_is_granted(client):
    r = client.options(
        "/synthesize",
        headers={
            "Origin": "https://phaser1980.github.io",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Private-Network": "true",
        },
    )
    assert r.headers.get("access-control-allow-private-network") == "true"
