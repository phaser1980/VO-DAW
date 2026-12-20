# StateVO TTS companion

A small server on your PC that runs **Chatterbox-Nano** so the DAW can speak
script lines in a reference voice. The DAW itself is a static page, so it calls
this over `localhost`. Nothing leaves your machine.

## Run it (Windows + WSL2 + Docker)

From a WSL2 Ubuntu shell in the repo's `companion/` folder:

```bash
docker build -t statevo-tts .
docker run --rm -p 127.0.0.1:8800:8800 \
  -v statevo-hf:/data/hf -v statevo-voices:/data/voices \
  statevo-tts
```

The first start downloads the Nano weights (about 3 GB) into the `statevo-hf`
volume. Later starts reuse them.

Then in the DAW, open the **TTS** tab in the script panel, set the companion URL
to `http://localhost:8800`, and press **Test connection**. It should say
`ready · nano · cpu`.

Chrome may ask whether to allow the site to reach devices on your local network.
Click Allow, or the calls will be blocked.

## Reference voice

- Use a clip of your own voice that is **longer than 5 s** (about 10 s works well).
- In the DAW, either select a clip on a voice track and press **Use selected
  clip**, or press **Upload WAV**.

## Tests (no model needed)

```bash
pip install -r requirements.txt   # or the packages listed in tests
CHATTERBOX_BACKEND=stub python -m pytest tests
```

The `stub` backend emits a tone instead of speech, so these tests check the
HTTP contract, not the voice.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `CHATTERBOX_BACKEND` | `nano` | `nano` (real model) or `stub` (tests) |
| `CHATTERBOX_DEVICE` | `cpu` | `cpu`, or `cuda` if you run it with GPU access |
| `TTS_ALLOWED_ORIGINS` | `https://phaser1980.github.io` | origins allowed to call the server |
| `TTS_VOICE_DIR` | `voices` | where uploaded reference clips are kept |
