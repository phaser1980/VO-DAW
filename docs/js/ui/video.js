/**
 * video.js — the picture you're talking over.
 *
 * The video is a local file played by the browser's own <video> element.
 * It is never uploaded and never copied into storage (a 2 GB file would
 * eat the browser's quota): the project remembers only its name, size and
 * length, and on reload you reconnect it. Chrome/Edge can remember the file
 * itself between sessions via the File System Access API, so reconnecting
 * is one click there.
 *
 * Timing model: timeline 0:00 is video 0:00, always. The audio engine is
 * the master clock during playback and the video is steered to follow it.
 * During recording it's the other way round: the video runs free and the
 * panel measures how far the audio clock sits from the frame on screen, so
 * the new take can be placed against the picture you were actually
 * reacting to (see recordingShiftSec).
 */

import { getPref, setPref } from "../storage.js";
import { formatTime } from "../util.js";

const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv|ogv)$/i;

export function isVideoFile(file) {
  return /^video\//.test(file.type) || VIDEO_EXT.test(file.name);
}

/**
 * Sync controller. Beyond HARD the video is re-seeked. Between START and
 * HARD it plays a fixed 3% fast or slow until it's back within STOP. The
 * gap between START and STOP (hysteresis) and the fixed rate matter: every
 * playbackRate change makes Chrome hiccup the picture slightly, so a
 * controller that tweaks the rate each frame ends up chasing its own jitter.
 */
const HARD_SYNC_SEC = 0.25;
const NUDGE_START_SEC = 0.04;
const NUDGE_STOP_SEC = 0.012;
const NUDGE_RATE = 0.03;
// The video starts ~0.1 s behind after every play (decoder spin-up); catch
// up from that quickly, then hold with the gentle rate. Pitch is preserved,
// so the location audio doesn't warble.
const CATCHUP_START_SEC = 0.06;
const CATCHUP_RATE = 0.08;

export class VideoPanel extends EventTarget {
  constructor() {
    super();
    this.project = null;
    this.el = null;
    this.video = null;
    this.url = null;
    this.ready = false;
    this._rec = null; // {deltas: number[]} while recording
    this._build();
  }

  /* ------------------------------------------------------------------ */
  /* DOM                                                                 */
  /* ------------------------------------------------------------------ */

  _build() {
    const el = document.createElement("div");
    el.className = "vpanel";
    el.hidden = true;
    el.innerHTML = `
      <div class="vp-head">
        <span class="vp-title">Video</span>
        <span class="vp-sync" title="How closely the picture is following the timeline"></span>
        <span class="vp-spacer"></span>
        <button class="vp-btn vp-mute" title="Mute the video's own sound">🔊</button>
        <input class="vp-vol slider" type="range" min="0" max="1" step="0.05" value="0.8"
               aria-label="Video volume" title="Video volume (monitoring only, never exported)" />
        <button class="vp-btn vp-unlink" title="Remove the video from this project">Unlink</button>
        <button class="vp-btn vp-hide" title="Hide (V)">✕</button>
      </div>
      <div class="vp-body">
        <video class="vp-video" playsinline preload="auto"></video>
        <div class="vp-empty">
          <p class="vp-msg">Load the video you're talking over. It plays here in sync with the
          timeline, and stays on your disk.</p>
          <button class="btn vp-load">Load video…</button>
          <p class="vp-hint">MP4 (H.264) plays everywhere. You can also drop a video file on the timeline.</p>
        </div>
      </div>
      <input type="file" class="vp-file" accept="video/*,.mp4,.m4v,.mov,.webm,.mkv" hidden />`;
    document.body.appendChild(el);
    this.el = el;
    this.video = el.querySelector(".vp-video");
    this.video.hidden = true;

    el.querySelector(".vp-load").addEventListener("click", () => this.pickFile());
    el.querySelector(".vp-file").addEventListener("change", (e) => {
      const f = e.target.files?.[0];
      e.target.value = "";
      if (f) this.loadFile(f, null);
    });
    el.querySelector(".vp-hide").addEventListener("click", () => this.hide());
    el.querySelector(".vp-unlink").addEventListener("click", () => this.dispatchEvent(new CustomEvent("unlink")));

    const vol = el.querySelector(".vp-vol");
    vol.addEventListener("input", () => {
      this.video.volume = Number(vol.value);
      if (this.project?.video) this.project.video.volume = this.video.volume;
    });
    vol.addEventListener("change", () => this.dispatchEvent(new CustomEvent("change")));
    el.querySelector(".vp-mute").addEventListener("click", () => {
      this.video.muted = !this.video.muted;
      if (this.project?.video) this.project.video.muted = this.video.muted;
      this._syncAudioUi();
      this.dispatchEvent(new CustomEvent("change"));
    });

    // Drop a video file straight onto the panel.
    el.addEventListener("dragover", (e) => {
      if ([...(e.dataTransfer?.items || [])].some((i) => i.kind === "file")) e.preventDefault();
    });
    el.addEventListener("drop", (e) => {
      const f = [...(e.dataTransfer?.files || [])].find(isVideoFile);
      if (!f) return;
      e.preventDefault();
      this.loadFile(f, null);
    });

    this.video.addEventListener("error", () => {
      this.ready = false;
      this.dispatchEvent(new CustomEvent("error", {
        detail: { message: "This browser can't play that video. Convert it to MP4 (H.264) and load it again." },
      }));
    });

    this._wireDrag();
    this._restoreRect();
    new ResizeObserver(() => this._saveRect()).observe(el);
  }

  _wireDrag() {
    const head = this.el.querySelector(".vp-head");
    let start = null;
    head.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button, input")) return;
      const r = this.el.getBoundingClientRect();
      start = { x: e.clientX, y: e.clientY, left: r.left, top: r.top };
      head.setPointerCapture(e.pointerId);
    });
    head.addEventListener("pointermove", (e) => {
      if (!start) return;
      const left = Math.min(window.innerWidth - 80, Math.max(0, start.left + e.clientX - start.x));
      const top = Math.min(window.innerHeight - 40, Math.max(0, start.top + e.clientY - start.y));
      Object.assign(this.el.style, { left: `${left}px`, top: `${top}px`, right: "auto" });
    });
    head.addEventListener("pointerup", () => {
      start = null;
      this._saveRect();
    });
  }

  _saveRect() {
    if (this.el.hidden) return;
    const r = this.el.getBoundingClientRect();
    try {
      localStorage.setItem("statevo.videoRect", JSON.stringify({ left: r.left, top: r.top, width: r.width, height: r.height }));
    } catch { /* storage blocked: position just isn't remembered */ }
  }

  _restoreRect() {
    let r = null;
    try { r = JSON.parse(localStorage.getItem("statevo.videoRect") || "null"); } catch { r = null; }
    if (!r) return;
    const width = Math.min(r.width, window.innerWidth - 20);
    const height = Math.min(r.height, window.innerHeight - 20);
    Object.assign(this.el.style, {
      left: `${Math.min(Math.max(0, r.left), window.innerWidth - 120)}px`,
      top: `${Math.min(Math.max(0, r.top), window.innerHeight - 60)}px`,
      right: "auto",
      width: `${width}px`,
      height: `${height}px`,
    });
  }

  _setState(state, msg = "") {
    // state: "empty" | "relink" | "ready"
    this.el.dataset.state = state;
    this.video.hidden = state !== "ready";
    this.el.querySelector(".vp-empty").hidden = state === "ready";
    this.el.querySelector(".vp-unlink").hidden = state === "empty";
    if (msg) this.el.querySelector(".vp-msg").innerHTML = msg;
    const load = this.el.querySelector(".vp-load");
    load.textContent = state === "relink" ? "Reconnect video…" : "Load video…";
  }

  _syncAudioUi() {
    this.el.querySelector(".vp-mute").textContent = this.video.muted ? "🔇" : "🔊";
    this.el.querySelector(".vp-vol").value = this.video.volume;
  }

  show() {
    this.el.hidden = false;
  }

  hide() {
    this.el.hidden = true;
  }

  toggle() {
    this.el.hidden = !this.el.hidden;
  }

  /* ------------------------------------------------------------------ */
  /* Project + file                                                      */
  /* ------------------------------------------------------------------ */

  /** Point the panel at a project. A linked video needs reconnecting. */
  setProject(project) {
    this.project = project;
    this._unloadMedia();
    const v = project.video;
    if (!v) {
      this._setState("empty", "Load the video you're talking over. It plays here in sync with the timeline, and stays on your disk.");
      this.el.querySelector(".vp-title").textContent = "Video";
      return;
    }
    this.el.querySelector(".vp-title").textContent = v.name;
    this.video.volume = v.volume ?? 0.8;
    this.video.muted = !!v.muted;
    this._syncAudioUi();
    this._setState(
      "relink",
      `This project uses <b>${escHtml(v.name)}</b> (${formatTime(v.durationSec, false)}). Browsers can't reopen a file on their own, so reconnect it.`,
    );
    this.show();
  }

  async pickFile() {
    // Chrome/Edge: keep a handle so next time it's one click to reconnect.
    const key = this.project ? `videoHandle:${this.project.id}` : null;
    if (key && this.project?.video) {
      const handle = await getPref(key, null).catch(() => null);
      if (handle?.getFile) {
        try {
          const perm = await handle.requestPermission?.({ mode: "read" });
          if (!perm || perm === "granted") return this.loadFile(await handle.getFile(), handle);
        } catch { /* fall through to a fresh pick */ }
      }
    }
    if (window.showOpenFilePicker) {
      try {
        const [handle] = await window.showOpenFilePicker({
          types: [{ description: "Video", accept: { "video/*": [".mp4", ".m4v", ".mov", ".webm", ".mkv"] } }],
        });
        return this.loadFile(await handle.getFile(), handle);
      } catch (err) {
        if (err?.name === "AbortError") return;
        // Picker blocked (e.g. inside a frame): use the plain input instead.
      }
    }
    this.el.querySelector(".vp-file").click();
  }

  /**
   * Load a file into the player and link it to the project.
   * @param {File} file
   * @param {FileSystemFileHandle|null} handle  remembered for one-click reconnect
   */
  async loadFile(file, handle) {
    this._unloadMedia();
    this.url = URL.createObjectURL(file);
    this.video.src = this.url;
    try {
      await new Promise((resolve, reject) => {
        this.video.addEventListener("loadedmetadata", resolve, { once: true });
        this.video.addEventListener("error", () => reject(new Error("unplayable")), { once: true });
      });
    } catch {
      this._unloadMedia();
      return; // the "error" event already told the user
    }

    const prev = this.project?.video;
    const meta = {
      name: file.name,
      size: file.size,
      lastModified: file.lastModified,
      durationSec: this.video.duration,
      volume: prev?.volume ?? 0.8,
      muted: prev?.muted ?? false,
    };
    const different = prev && (prev.name !== file.name || Math.abs(prev.durationSec - meta.durationSec) > 0.5);
    this.ready = true;
    this.video.volume = meta.volume;
    this.video.muted = meta.muted;
    this._syncAudioUi();
    this.el.querySelector(".vp-title").textContent = file.name;
    this._setState("ready");
    this.show();
    if (handle && this.project) setPref(`videoHandle:${this.project.id}`, handle).catch(() => {});
    this.dispatchEvent(new CustomEvent("loaded", { detail: { meta, different, relinked: !!prev } }));
  }

  _unloadMedia() {
    this.ready = false;
    this.video.pause();
    this.video.removeAttribute("src");
    this.video.load();
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
    this._setSync("");
  }

  unlink() {
    this._unloadMedia();
    if (this.project) {
      setPref(`videoHandle:${this.project.id}`, null).catch(() => {});
    }
    this.el.querySelector(".vp-title").textContent = "Video";
    this._setState("empty", "Load the video you're talking over. It plays here in sync with the timeline, and stays on your disk.");
  }

  get duration() {
    return this.ready ? this.video.duration : 0;
  }

  /* ------------------------------------------------------------------ */
  /* Following the transport                                             */
  /* ------------------------------------------------------------------ */

  /**
   * Called every frame. `sec` is the timeline position the listener is
   * hearing right now; `playing` whether the transport is running.
   */
  follow(sec, playing) {
    if (!this.ready || this._rec) return;
    const v = this.video;
    const target = Math.max(0, sec);
    const past = target >= v.duration - 0.03;

    if (!playing || past) {
      if (!v.paused) v.pause();
      this._setRate(1);
      const want = Math.min(target, v.duration);
      if (!v.seeking && Math.abs(v.currentTime - want) > 0.04) v.currentTime = want;
      this._setSync("");
      return;
    }

    if (v.paused) {
      v.currentTime = target;
      v.play().catch(() => {});
      return;
    }
    if (v.seeking) return;

    const drift = v.currentTime - target; // + means video is ahead
    const a = Math.abs(drift);
    if (a > HARD_SYNC_SEC) {
      v.currentTime = target;
      this._setRate(1);
    } else if (a > NUDGE_START_SEC || (v.playbackRate !== 1 && a > NUDGE_STOP_SEC)) {
      const k = a > CATCHUP_START_SEC ? CATCHUP_RATE : NUDGE_RATE;
      this._setRate(drift > 0 ? 1 - k : 1 + k);
    } else {
      this._setRate(1);
    }
    this._setSync(drift);
  }

  /** Only touch playbackRate when it actually changes (each change costs a hiccup). */
  _setRate(r) {
    if (this.video.playbackRate !== r) this.video.playbackRate = r;
  }

  _setSync(drift) {
    const pill = this.el.querySelector(".vp-sync");
    if (drift === "") {
      pill.textContent = "";
      pill.className = "vp-sync";
      return;
    }
    const ms = Math.round(drift * 1000);
    pill.textContent = `${ms >= 0 ? "+" : "−"}${Math.abs(ms)} ms`;
    pill.className = `vp-sync ${Math.abs(drift) <= 0.045 ? "is-good" : "is-warn"}`;
  }

  /* ------------------------------------------------------------------ */
  /* Recording                                                           */
  /* ------------------------------------------------------------------ */

  /** Start the picture at `fromSec` and let it run free for the take. */
  startRecording(fromSec) {
    if (!this.ready) return;
    const v = this.video;
    this._setRate(1);
    v.currentTime = Math.max(0, fromSec);
    v.play().catch(() => {});
    this._rec = { deltas: [] };
  }

  /**
   * Called every frame while recording, with the audio clock's position.
   * Collects how far that clock is from the frame actually on screen.
   */
  sampleRecording(audioSec) {
    const r = this._rec;
    const v = this.video;
    if (!r || v.paused || v.seeking || v.readyState < 3 || v.ended) return;
    r.deltas.push(audioSec - v.currentTime);
    this._setSync(-(audioSec - v.currentTime));
  }

  /**
   * Finish the take. Returns how many seconds to move it earlier so it sits
   * on the picture the speaker saw (0 if there wasn't enough to go on).
   */
  stopRecording() {
    const r = this._rec;
    this._rec = null;
    this.video.pause();
    if (!r || r.deltas.length < 15) return 0;
    const sorted = [...r.deltas].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    // Anything bigger than half a second means the video stalled, not
    // latency: don't trust it.
    return Math.abs(median) > 0.5 ? 0 : median;
  }

  get recording() {
    return !!this._rec;
  }
}

function escHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}
