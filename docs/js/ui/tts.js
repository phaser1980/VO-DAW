/**
 * tts.js (ui) — the TTS tab in the script panel.
 *
 * Takes the script's lines, speaks each one in a reference voice via the
 * local companion, and hands every result back to the app to place on a
 * guide track. The panel never touches the timeline or the engine itself:
 * app-specific work comes in through `deps`.
 */

import { getPref, setPref } from "../storage.js";
import { checkCompanion, uploadReference, synthesize } from "../tts.js";

export class TtsPanel {
  /**
   * @param {HTMLElement} root
   * @param {{
   *   getSelectedReference: () => Promise<Blob|null>,
   *   decodeFileToWav: (file: File) => Promise<Blob>,
   *   onGenerateStart: () => void,
   *   placeLine: (blob: Blob, text: string, index: number) => Promise<void>,
   * }} deps
   */
  constructor(root, deps) {
    this.root = root;
    this.deps = deps;
    this.voice = null; // { voiceId, durationSec, label }
    this.abort = null;
    this._build();
    this._loadPrefs();
  }

  async _loadPrefs() {
    this.urlEl.value = (await getPref("ttsCompanionUrl", "")) || "http://localhost:8800";
  }

  _build() {
    this.root.classList.add("tts");
    this.root.innerHTML = `
      <label class="sfx-field">
        <span>Companion URL</span>
        <input class="tts-url" type="url" spellcheck="false" placeholder="http://localhost:8800" />
      </label>
      <div class="tts-row">
        <button class="btn-ghost tts-test">Test connection</button>
        <span class="tts-health mono-sm"></span>
      </div>

      <div class="tts-block">
        <span class="lbl">Reference voice</span>
        <div class="tts-voice mono-sm">none yet — use a selected voice clip or upload a WAV (over 5 s)</div>
        <div class="tts-row">
          <button class="btn-ghost tts-use-sel">Use selected clip</button>
          <label class="btn-ghost tts-upload">Upload WAV
            <input type="file" accept="audio/*" hidden />
          </label>
        </div>
      </div>

      <div class="tts-block">
        <span class="lbl">Lines</span>
        <textarea class="tts-lines" spellcheck="false" rows="6"
          placeholder="One line per clip. Headings (# …) and cues ([VOX]) are skipped."></textarea>
      </div>

      <div class="tts-row">
        <button class="btn tts-go">Generate guide track</button>
        <button class="btn-ghost tts-stop" disabled>Stop</button>
      </div>
      <div class="tts-status"></div>
    `;

    this.urlEl = this.root.querySelector(".tts-url");
    this.healthEl = this.root.querySelector(".tts-health");
    this.voiceEl = this.root.querySelector(".tts-voice");
    this.linesEl = this.root.querySelector(".tts-lines");
    this.statusEl = this.root.querySelector(".tts-status");
    this.goEl = this.root.querySelector(".tts-go");
    this.stopEl = this.root.querySelector(".tts-stop");

    this.urlEl.addEventListener("change", async () => {
      await setPref("ttsCompanionUrl", this.urlEl.value.trim());
      this.healthEl.textContent = "";
    });
    this.root.querySelector(".tts-test").addEventListener("click", () => this.test());
    this.root.querySelector(".tts-use-sel").addEventListener("click", () => this.useSelected());
    this.root.querySelector(".tts-upload input").addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (file) this.useFile(file);
    });
    this.goEl.addEventListener("click", () => this.generate());
    this.stopEl.addEventListener("click", () => this.abort?.abort());

    for (const el of [this.urlEl, this.linesEl]) {
      el.addEventListener("keydown", (e) => e.stopPropagation()); // keep Space/Del away from the timeline
      el.addEventListener("keyup", (e) => e.stopPropagation());
    }
  }

  _url() {
    const url = this.urlEl.value.trim();
    if (!url) throw new Error("Enter the companion URL first (usually http://localhost:8800).");
    return url;
  }

  _status(text, kind = "") {
    this.statusEl.textContent = text;
    this.statusEl.className = `tts-status ${kind ? `is-${kind}` : ""}`;
  }

  async test() {
    try {
      const h = await checkCompanion(this._url());
      this.healthEl.textContent = h.ready
        ? `ready · ${h.backend} · ${h.device}`
        : "loading model…";
      this.healthEl.className = `tts-health mono-sm ${h.ready ? "is-good" : "is-warn"}`;
    } catch (err) {
      this.healthEl.textContent = err.message;
      this.healthEl.className = "tts-health mono-sm is-bad";
    }
  }

  async useSelected() {
    try {
      const wav = await this.deps.getSelectedReference();
      if (!wav) return this._status("Select a clip on a voice track first.", "warn");
      await this._setVoice(wav, "selected clip");
    } catch (err) {
      this._status(err.message, "bad");
    }
  }

  async useFile(file) {
    try {
      const wav = await this.deps.decodeFileToWav(file);
      await this._setVoice(wav, file.name);
    } catch (err) {
      this._status(err.message, "bad");
    }
  }

  async _setVoice(wav, label) {
    this._status("Uploading reference…");
    const { voice_id, duration_sec } = await uploadReference(this._url(), wav);
    this.voice = { voiceId: voice_id, durationSec: duration_sec, label };
    this.voiceEl.textContent = `${label} · ${duration_sec.toFixed(1)} s`;
    this._status("Reference ready.", "good");
  }

  _lines() {
    return this.linesEl.value
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#") && !/^\[[^\]]*\]$/.test(l));
  }

  async generate() {
    let url;
    try {
      url = this._url();
      if (!this.voice) throw new Error("Choose a reference voice first.");
      const lines = this._lines();
      if (!lines.length) throw new Error("No lines to speak — add some text above.");
      const h = await checkCompanion(url);
      if (!h.ready) throw new Error("The model is still loading. Try again in a moment.");

      this.abort = new AbortController();
      this._busy(true);
      this.deps.onGenerateStart();

      let done = 0;
      for (let i = 0; i < lines.length; i++) {
        this._status(`Line ${i + 1} of ${lines.length}: synthesizing…`);
        const blob = await synthesize(url, lines[i], this.voice.voiceId, { signal: this.abort.signal });
        await this.deps.placeLine(blob, lines[i], i);
        done++;
      }
      this._status(`Done — ${done} clip${done === 1 ? "" : "s"} placed on the guide track.`, "good");
    } catch (err) {
      if (err.name === "AbortError") {
        this._status("Stopped.", "warn");
      } else {
        this._status(err.message, "bad");
      }
    } finally {
      this.abort = null;
      this._busy(false);
    }
  }

  _busy(on) {
    this.goEl.disabled = on;
    this.stopEl.disabled = !on;
  }
}
