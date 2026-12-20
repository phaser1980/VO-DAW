/**
 * main.js — application wiring.
 *
 * Everything that "knows the whole app" lives here: the current project, the
 * undo stack, the transport, and the wires between the timeline, the SFX
 * panel and the script panel. The panels themselves know nothing about each
 * other — they emit events, this file decides what they mean.
 */

import { engine } from "./audio/engine.js";
import { measureProject } from "./audio/render.js";
import { VOICE_PRESETS, applyPreset } from "./audio/voicechain.js";
import { integratedLoudness, samplePeakDb } from "./audio/loudness.js";
import { snapToSilence } from "./audio/silence.js";
import { encodeWav } from "./audio/wav.js";
import {
  makeProject, makeMarker, migrateProject, projectDuration,
  orphanTakeIds, TrackKind, clipEnd, clipDuration, findClip,
} from "./model.js";
import {
  splitAt, deleteRange, rippleDeleteAll, duplicateClip, nudgeClip, compRange,
} from "./editops.js";
import {
  saveProject, loadProject, listProjects, deleteProject, deleteAudio,
  getPref, setPref, storageEstimate, requestPersistence,
} from "./storage.js";
import { Timeline } from "./ui/timeline.js";
import { SfxPanel } from "./ui/sfx.js";
import { ScriptPanel, markersFromSections } from "./ui/script.js";
import { TtsPanel } from "./ui/tts.js";
import { openExportDialog } from "./ui/exportdlg.js";
import { VideoPanel, isVideoFile } from "./ui/video.js";
import { toast, toastOk, toastError, confirmDialog, promptDialog, progressOverlay } from "./ui/toast.js";
import {
  clamp, debounce, deepClone, downloadBlob, formatDb, formatTime,
  formatBytes, gainToDb, safeFilename, uid, readAsText,
} from "./util.js";

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

const app = {
  project: null,
  timeline: null,
  sfx: null,
  script: null,
  video: null,
  undo: [],
  redo: [],
  recordStartSec: 0,
  punch: null, // {startSec, endSec} when recording into a selection
  // Edit points pressed during the current recording. They're shown on the
  // timeline straight away but only snapped (and committed to undo) once the
  // take exists, because there's no audio to look at until recording stops.
  pendingCuts: [],
  dirty: false,
  selectedClip: null, // {clip, track} shown in the clip inspector strip
};

const $ = (sel) => document.querySelector(sel);

/** DOM refs for the clip inspector strip — populated by wireClipInspector(). */
const clipInsp = {};

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

init().catch((err) => {
  console.error(err);
  toastError(`Failed to start: ${err.message}`);
});

async function init() {
  app.timeline = new Timeline($("#timeline"), {
    getCache: (takeId) => engine.cache.get(takeId),
  });
  app.sfx = new SfxPanel($("#sfx-panel"));
  app.script = new ScriptPanel($("#script-panel"));
  app.tts = new TtsPanel($("#script-panel .tts-mount"), {
    getSelectedReference: selectedReferenceWav,
    decodeFileToWav,
    onGenerateStart: startTtsGuideTrack,
    placeLine: placeTtsLine,
  });
  app.video = new VideoPanel();

  wireTimeline();
  wireSfx();
  wireScript();
  wireVideo();
  wireTopbar();
  wireTransport();
  wireChainStrip();
  wireClipInspector();
  wireKeyboard();
  wireGutters();

  const lastId = await getPref("lastProjectId", null);
  let project = lastId ? await loadProject(lastId) : null;
  if (project) {
    project = migrateProject(project);
    setProject(project, { fresh: false });
    const missing = await engine.preloadProject(project).catch(() => []);
    if (missing?.length) {
      toast(`${missing.length} take${missing.length === 1 ? "" : "s"} couldn't be loaded from storage.`, "error", 6000);
    }
    app.timeline.draw();
    setStatus(`Reopened “${project.name}”.`);
  } else {
    setProject(makeProject({ name: "Untitled" }), { fresh: true });
    setStatus("New project. Hit Arm, then Record.");
  }

  refreshDevices();
  navigator.mediaDevices?.addEventListener?.("devicechange", refreshDevices);
  updateStorageLabel();
  requestAnimationFrame(tick);

  window.addEventListener("beforeunload", (e) => {
    if (!app.dirty) return;
    e.preventDefault();
    e.returnValue = "";
  });
}

function setProject(project, { fresh } = {}) {
  app.project = project;
  app.undo = [];
  app.redo = [];
  $("#project-name").value = project.name;
  app.timeline.setProject(project);
  app.script.setProject(project);
  app.video.setProject(project);
  $("#chain-preset").value = project.voiceChain.preset || "social";
  renderChainStages();
  updateTotals();
  if (fresh) markDirty(false);
  setPref("lastProjectId", project.id);
}

/* ------------------------------------------------------------------ */
/* Undo / autosave                                                     */
/* ------------------------------------------------------------------ */

function pushUndo(label = "edit") {
  app.undo.push({ label, snapshot: deepClone(stripView(app.project)) });
  if (app.undo.length > 60) app.undo.shift();
  app.redo.length = 0;
}

function stripView(p) {
  const { view, ...rest } = p;
  return rest;
}

function undo() {
  if (!app.undo.length) {
    setStatus("Nothing to undo.");
    return;
  }
  const entry = app.undo.pop();
  app.redo.push({ label: entry.label, snapshot: deepClone(stripView(app.project)) });
  Object.assign(app.project, entry.snapshot);
  afterModelChange(`undo ${entry.label}`);
}

function redo() {
  if (!app.redo.length) return;
  const entry = app.redo.pop();
  app.undo.push({ label: entry.label, snapshot: deepClone(stripView(app.project)) });
  Object.assign(app.project, entry.snapshot);
  afterModelChange(`redo ${entry.label}`);
}

function afterModelChange(reason = "") {
  app.timeline.renderHeads();
  app.timeline.resize();
  app.script.renderMarkers();
  updateTotals();
  markDirty(true);
  syncClipInspector();
  if (reason) setStatus(reason);
}

/* ------------------------------------------------------------------ */
/* Clip inspector — gain + measured loudness for the selected clip     */
/* ------------------------------------------------------------------ */

function fmtSignedDb(db) {
  const v = Number(db) || 0;
  return `${v >= 0 ? "+" : ""}${v.toFixed(1)} dB`;
}

function wireClipInspector() {
  clipInsp.root = $("#clip-inspector");
  clipInsp.name = $("#clip-insp-name");
  clipInsp.gain = $("#clip-insp-gain");
  clipInsp.gainVal = $("#clip-insp-gain-val");
  clipInsp.lufs = $("#clip-insp-lufs");
  clipInsp.levelBtn = $("#clip-insp-level");

  clipInsp.gain.addEventListener("input", () => {
    if (!app.selectedClip) return;
    const db = Number(clipInsp.gain.value);
    app.selectedClip.clip.gainDb = db;
    clipInsp.gainVal.textContent = fmtSignedDb(db);
    app.timeline.draw();
  });
  clipInsp.gain.addEventListener("change", () => markDirty(true));

  clipInsp.levelBtn.addEventListener("click", async () => {
    if (!app.selectedClip) return;
    const { clip, track } = app.selectedClip;
    const cached = await engine.getTakeAudio(clip.takeId);
    if (!cached || app.selectedClip?.clip !== clip) return;
    const { integrated, peakDb } = measureClip(cached, clip);
    const db = computeAutoLevelGainDb(integrated, peakDb, clipDuration(clip), targetFor(track.kind));
    clip.gainDb = db;
    clipInsp.gain.value = db;
    clipInsp.gainVal.textContent = fmtSignedDb(db);
    app.timeline.draw();
    markDirty(true);
  });
}

function sliceClipChannels(buffer, clip) {
  const sr = buffer.sampleRate;
  const startSample = clamp(Math.round(clip.sourceInSec * sr), 0, buffer.length);
  const endSample = clamp(Math.round(clip.sourceOutSec * sr), startSample, buffer.length);
  const channels = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    channels.push(buffer.getChannelData(c).subarray(startSample, endSample));
  }
  return channels;
}

/**
 * True when a clip hasn't been trimmed — it still covers the whole take.
 * That's the common case, including every fresh drop, and it's what lets
 * measureClip reuse the take's off-thread pre-measurement instead of
 * re-filtering audio on the main thread.
 */
function clipCoversWholeTake(clip, buffer) {
  return clip.sourceInSec <= 0.001 && Math.abs(clip.sourceOutSec - buffer.duration) <= 0.001;
}

/**
 * A clip's loudness. `cached.integrated`/`cached.peakDb` are the whole
 * take's measurement, done off the main thread at import time (see
 * peaks-worker.js) — reused as-is whenever the clip hasn't been trimmed.
 * Only a trimmed clip falls back to measuring on the main thread, which is
 * both a deliberate one-off edit and, in practice, usually a shorter range
 * than the source.
 */
function measureClip(cached, clip) {
  if (clipCoversWholeTake(clip, cached.buffer)) {
    return { integrated: cached.integrated, peakDb: cached.peakDb };
  }
  const channels = sliceClipChannels(cached.buffer, clip);
  const { integrated } = integratedLoudness(channels, cached.buffer.sampleRate);
  return { integrated, peakDb: samplePeakDb(channels) };
}

/**
 * Per-track-kind level targets. SFX/beds sit well under the voice — a bed
 * measured at -24 LUFS is roughly 10 LU under a -14 LUFS voice. Voice takes
 * target a more moderate -18 LUFS pre-chain: that's a normal level for the
 * compressor/limiter to then shape, not the final export loudness (the
 * chain and the export preset still own that).
 */
const LEVEL_TARGETS = {
  [TrackKind.SFX]: { lufs: -24, peakDb: -12 },
  [TrackKind.VOICE]: { lufs: -18, peakDb: -6 },
};
function targetFor(kind) {
  return LEVEL_TARGETS[kind] || LEVEL_TARGETS[TrackKind.SFX];
}

/**
 * Suggest a clip gain toward `target`. A bed/long take (>=3s) targets
 * integrated loudness, since that's what the ear tracks over time; a short
 * one-shot targets peak instead — integrated loudness is meaningless below
 * BS.1770's 400 ms gating window, and a door slam measured that way would
 * come out absurd. Plain O(1) arithmetic on an already-measured value — the
 * measuring itself is what has to stay off the main thread, see measureClip.
 */
function computeAutoLevelGainDb(integrated, peakDb, durationSec, target = LEVEL_TARGETS[TrackKind.SFX]) {
  if (durationSec >= 3) {
    if (!isFinite(integrated)) return 0;
    return clamp(target.lufs - integrated, -30, 12);
  }
  if (!isFinite(peakDb)) return 0;
  return clamp(target.peakDb - peakDb, -30, 12);
}

/** Auto-level gain for a freshly-imported take, or 0 if the feature's off / it's not landing on an SFX track. */
function autoLevelGainFor(take, buffer, targetKind) {
  if (!app.sfx.autoLevel || targetKind !== TrackKind.SFX) return 0;
  const cached = engine.cache.get(take.id); // populated synchronously — importAudio already awaited it
  if (!cached) return 0;
  return computeAutoLevelGainDb(cached.integrated, cached.peakDb, buffer.duration, targetFor(TrackKind.SFX));
}

/** Auto-level every clip in the project in one pass — the "Normalize all" button. */
async function normalizeProject() {
  if (!app.project) return;
  const jobs = [];
  for (const track of app.project.tracks) {
    for (const clip of track.clips) jobs.push({ clip, track });
  }
  if (!jobs.length) {
    setStatus("Nothing to normalize yet.");
    return;
  }

  const btn = $("#btn-normalize");
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "…";
  pushUndo("normalize project");
  let changed = 0;
  try {
    for (const { clip, track } of jobs) {
      const cached = await engine.getTakeAudio(clip.takeId);
      if (!cached) continue;
      const { integrated, peakDb } = measureClip(cached, clip);
      const db = computeAutoLevelGainDb(integrated, peakDb, clipDuration(clip), targetFor(track.kind));
      if (Math.abs(db - clip.gainDb) > 0.05) changed++;
      clip.gainDb = db;
    }
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
  afterModelChange(`Normalized ${changed} clip${changed === 1 ? "" : "s"}.`);
}

async function showClipInspector(clip, track) {
  app.selectedClip = { clip, track };
  clipInsp.root.hidden = false;
  clipInsp.name.textContent = clip.name || "clip";
  clipInsp.gain.value = clip.gainDb;
  clipInsp.gainVal.textContent = fmtSignedDb(clip.gainDb);
  clipInsp.lufs.textContent = "measuring…";

  const cached = await engine.getTakeAudio(clip.takeId);
  if (!cached || app.selectedClip?.clip !== clip) return; // selection moved on while we awaited
  const { integrated } = measureClip(cached, clip);
  clipInsp.lufs.textContent = isFinite(integrated) ? `${integrated.toFixed(1)} LUFS` : "silent";
}

function hideClipInspector() {
  app.selectedClip = null;
  clipInsp.root.hidden = true;
}

/** Re-derive the inspector from the timeline's current selection — used after
 * an edit (delete, undo, duplicate) that may have changed what's selected. */
function syncClipInspector() {
  const id = app.timeline.selectedClipId;
  const found = id ? findClip(app.project, id) : null;
  if (found) showClipInspector(found.clip, found.track);
  else hideClipInspector();
}

function markDirty(v = true) {
  app.dirty = v;
  document.title = `${v ? "• " : ""}${app.project?.name || "StateVO"} — StateVO`;
  if (v) autosave();
}

const autosave = debounce(async () => {
  if (!app.project) return;
  try {
    await saveProject(app.project);
    app.dirty = false;
    document.title = `${app.project.name} — StateVO`;
    updateStorageLabel();
  } catch (err) {
    console.error(err);
    toastError("Autosave failed — your browser may be out of storage.");
  }
}, 1200);

/* ------------------------------------------------------------------ */
/* Timeline wiring                                                     */
/* ------------------------------------------------------------------ */

function wireTimeline() {
  const tl = app.timeline;

  tl.addEventListener("change", (e) => {
    // The timeline mutates the model in place during a drag; snapshot the
    // *result* rather than trying to snapshot mid-gesture.
    markDirty(true);
    updateTotals();
    if (e.detail?.reason !== "track collapse") app.timeline.draw();
  });

  tl.addEventListener("seek", (e) => {
    if (engine.playing) {
      engine.stop();
      startPlayback(e.detail.sec);
    }
  });

  tl.addEventListener("clipselect", (e) => {
    const { clip, track } = e.detail;
    setStatus(`${clip.name || "clip"} · ${formatTime(clip.startSec)} → ${formatTime(clipEnd(clip))}`);
    showClipInspector(clip, track);
  });

  tl.addEventListener("clipdeselect", () => hideClipInspector());

  tl.addEventListener("trackvolume", (e) => {
    engine.setTrackVolumeDb(e.detail.track.id, e.detail.db);
  });

  tl.addEventListener("trackcharacter", (e) => {
    engine.setCharacterAmount(e.detail.track.id, e.detail.amount);
  });

  tl.addEventListener("dropfiles", async (e) => {
    const { files, timeSec, track } = e.detail;
    await importFiles(files, { timeSec, track });
  });

  tl.addEventListener("dropsfx", async (e) => {
    const { sound, timeSec, track } = e.detail;
    await importSfx(sound, { timeSec, track });
  });
}

/* ------------------------------------------------------------------ */
/* SFX panel wiring                                                    */
/* ------------------------------------------------------------------ */

function wireSfx() {
  app.sfx.addEventListener("addsound", async (e) => {
    const track = app.timeline.activeTrack;
    await importSfx(e.detail.sound, {
      timeSec: app.timeline.playheadSec,
      track: track?.kind === TrackKind.SFX ? track : null,
    });
  });

  app.sfx.addEventListener("localfiles", async (e) => {
    await importFiles(e.detail.files, {
      timeSec: app.timeline.playheadSec,
      track: null,
    });
  });
}

/** Pull an SFX preview through the proxy, import it, drop it on the timeline. */
/* ------------------------------------------------------------------ */
/* TTS guide track                                                     */
/* ------------------------------------------------------------------ */

const TTS_GAP_SEC = 0.35;
let ttsGuide = null; // { track, cursorSec } for the run in progress

/** The selected voice clip's audio (trimmed to the clip), as 16-bit WAV, for the companion. */
async function selectedReferenceWav() {
  const sel = app.selectedClip;
  if (!sel) return null;
  if (sel.track.kind !== TrackKind.VOICE) {
    throw new Error("Pick a clip on a voice track as the reference.");
  }
  const cached = await engine.getTakeAudio(sel.clip.takeId);
  if (!cached) return null;
  const channels = sliceClipChannels(cached.buffer, sel.clip).map((c) => c.slice());
  return encodeWav(channels, cached.buffer.sampleRate, 16);
}

/** Decode any dropped audio file and re-encode it as 16-bit WAV for upload. */
async function decodeFileToWav(file) {
  await engine.ensureContext();
  const decoded = await engine.ctx.decodeAudioData((await file.arrayBuffer()).slice(0));
  const channels = [];
  for (let c = 0; c < Math.min(decoded.numberOfChannels, 2); c++) {
    channels.push(decoded.getChannelData(c).slice());
  }
  return encodeWav(channels, decoded.sampleRate, 16);
}

function startTtsGuideTrack() {
  pushUndo("TTS guide");
  const track = app.timeline.addTrack("TTS guide", TrackKind.VOICE);
  ttsGuide = { track, cursorSec: app.timeline.playheadSec };
  markDirty(true);
}

async function placeTtsLine(blob, text, index) {
  await engine.ensureContext();
  const { take } = await engine.importAudio(blob, {
    name: shortName(text, 40),
    source: "tts",
    meta: { text },
  });
  app.project.takes[take.id] = take;
  const { clip } = app.timeline.placeTake(take, {
    timeSec: ttsGuide.cursorSec,
    track: ttsGuide.track,
    name: shortName(text, 40),
  });
  ttsGuide.cursorSec = clipEnd(clip) + TTS_GAP_SEC;
  markDirty(true);
  updateTotals();
}

async function importSfx(sound, { timeSec, track }) {
  if (!app.sfx.configured) {
    toastError("Set the Freesound proxy URL in the SFX panel's ⚙ settings first.");
    return;
  }
  const prog = progressOverlay(`Fetching “${sound.name}”`);
  try {
    await engine.ensureContext();
    prog.update(0.3, "Downloading preview");
    const bytes = await app.sfx.fetchSoundBytes(sound);
    prog.update(0.65, "Decoding");
    const { take, buffer } = await engine.importAudio(bytes, {
      name: shortName(sound.name),
      source: "freesound",
      meta: {
        freesoundId: sound.id,
        license: sound.license,
        username: sound.username,
        url: `https://freesound.org/s/${sound.id}/`,
      },
    });
    pushUndo("add sfx");
    app.project.takes[take.id] = take;
    const targetKind = track ? track.kind : TrackKind.SFX;
    const gainDb = autoLevelGainFor(take, buffer, targetKind);
    app.timeline.placeTake(take, { timeSec, track, newTrackName: shortName(sound.name, 16), gainDb });
    prog.close();
    toastOk(`Added “${take.name}”`);
    markDirty(true);
    updateTotals();
  } catch (err) {
    prog.close();
    console.error(err);
    toastError(err.message || "Couldn't add that sound.");
  }
}

/** Import one or more local audio files. */
async function importFiles(files, { timeSec, track }) {
  const video = files.find(isVideoFile);
  if (video) {
    await app.video.loadFile(video, null);
    files = files.filter((f) => !isVideoFile(f));
    if (!files.length) return;
  }
  const audio = files.filter((f) => /^audio\//.test(f.type) || /\.(wav|mp3|ogg|flac|m4a|aac|opus|aiff?)$/i.test(f.name));
  if (!audio.length) {
    toastError("No audio files in that drop.");
    return;
  }
  const prog = progressOverlay(`Importing ${audio.length} file${audio.length === 1 ? "" : "s"}`);
  try {
    await engine.ensureContext();
    pushUndo("import files");
    let targetTrack = track;
    let cursor = timeSec;

    for (let i = 0; i < audio.length; i++) {
      const file = audio[i];
      prog.update((i + 0.5) / audio.length, file.name);
      const { take, buffer } = await engine.importAudio(file, {
        name: shortName(file.name.replace(/\.[^.]+$/, "")),
        source: "file",
        meta: { originalName: file.name },
      });
      app.project.takes[take.id] = take;

      // Only the first file honours the targeted track — otherwise a five-file
      // drop stacks five sounds on top of each other.
      const dropTrack = i === 0 ? targetTrack : null;
      const targetKind = dropTrack ? dropTrack.kind : TrackKind.SFX;
      const gainDb = autoLevelGainFor(take, buffer, targetKind);
      const { clip } = app.timeline.placeTake(take, {
        timeSec: cursor,
        track: dropTrack,
        newTrackName: shortName(file.name.replace(/\.[^.]+$/, ""), 16),
        gainDb,
      });
      if (i === 0 && targetTrack) cursor = clipEnd(clip) + 0.05;
    }
    prog.close();
    toastOk(`Imported ${audio.length} file${audio.length === 1 ? "" : "s"}`);
    markDirty(true);
    updateTotals();
  } catch (err) {
    prog.close();
    console.error(err);
    toastError(err.message || "Import failed.");
  }
}

function shortName(s, max = 28) {
  s = String(s || "sound").replace(/[_-]+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/* ------------------------------------------------------------------ */
/* Script panel wiring                                                 */
/* ------------------------------------------------------------------ */

function wireScript() {
  app.script.addEventListener("change", () => markDirty(true));

  app.script.addEventListener("seek", (e) => {
    app.timeline.setPlayhead(e.detail.sec);
    if (engine.playing) {
      engine.stop();
      startPlayback(e.detail.sec);
    }
  });

  app.script.addEventListener("addmarker", () => addMarkerAtPlayhead());

  app.script.addEventListener("placesection", (e) => {
    pushUndo("place section marker");
    app.project.markers.push(
      makeMarker({ timeSec: app.timeline.playheadSec, label: e.detail.section.title }),
    );
    app.script.renderMarkers();
    app.timeline.draw();
    markDirty(true);
    setStatus(`Marker “${e.detail.section.title}” at ${formatTime(app.timeline.playheadSec)}`);
  });

  app.script.addEventListener("markersfromsections", () => {
    const sections = app.project.script.sections || [];
    if (!sections.length) return;
    pushUndo("markers from sections");
    const dur = projectDuration(app.project);
    const cuts = app.project.markers.filter((m) => m.kind === "cut");
    app.project.markers = [...markersFromSections(sections, dur), ...cuts];
    app.script.renderMarkers();
    app.timeline.draw();
    markDirty(true);
    toastOk(`${sections.length} markers placed — drag the playhead and use ◎ to fine-tune.`);
  });
}

function addMarkerAtPlayhead() {
  pushUndo("add marker");
  const n = app.project.markers.length + 1;
  app.project.markers.push(makeMarker({ timeSec: app.timeline.playheadSec, label: `Marker ${n}` }));
  app.script.renderMarkers();
  app.timeline.draw();
  markDirty(true);
  setStatus(`Marker at ${formatTime(app.timeline.playheadSec)}`);
}

/* ------------------------------------------------------------------ */
/* Video                                                               */
/* ------------------------------------------------------------------ */

function wireVideo() {
  const v = app.video;
  v.addEventListener("loaded", (e) => {
    // Not an undo step: undo can't reload a file, only forget it.
    const { meta, different, relinked } = e.detail;
    app.project.video = meta;
    app.timeline.resize();
    updateTotals();
    markDirty(true);
    if (different) {
      toast(`Reconnected a different file than before (“${meta.name}”). If the picture's off, check it's the same cut.`, "error", 7000);
    } else {
      toastOk(relinked ? `Reconnected “${meta.name}”` : `Video linked: timeline 0:00 is video 0:00`);
    }
    setStatus(`${meta.name} · ${formatTime(meta.durationSec)}`);
  });
  v.addEventListener("error", (e) => toastError(e.detail.message));
  v.addEventListener("change", () => markDirty(true));
  v.addEventListener("unlink", async () => {
    const ok = await confirmDialog(
      "Unlink the video?",
      "The video file itself isn't touched. Your recordings stay where they are on the timeline.",
      { okLabel: "Unlink" },
    );
    if (!ok) return;
    app.project.video = null;
    v.unlink();
    app.timeline.resize();
    markDirty(true);
  });

  $("#btn-video").addEventListener("click", openVideo);
}

/** Topbar button and V: show the panel; with nothing linked yet, go straight to the picker. */
function openVideo() {
  if (!app.project.video && !app.video.ready) {
    app.video.show();
    app.video.pickFile();
    return;
  }
  app.video.toggle();
}

/** The timeline position the listener is hearing now (audio leaves the speakers late). */
function heardSec() {
  const ctx = engine.ctx;
  const lat = ctx ? ctx.outputLatency || ctx.baseLatency || 0 : 0;
  return Math.max(0, engine.positionSec - lat);
}

/* ------------------------------------------------------------------ */
/* Edit points (Ctrl+E)                                                */
/* ------------------------------------------------------------------ */

function cutCount() {
  return app.project.markers.filter((m) => m.kind === "cut").length;
}

/**
 * Drop an edit point where the transport is right now. Export can then split
 * the project into one file per stretch between edit points.
 *
 * While recording there's no audio to analyse yet, so the point goes in at
 * the raw press time and is snapped when recording stops (see
 * commitPendingCuts). Otherwise it snaps straight away.
 */
function addEditPoint() {
  const n = cutCount() + 1;
  if (engine.recording) {
    const timeSec = app.recordStartSec + engine.elapsedRecordingSec;
    const marker = makeMarker({ timeSec, label: `Cut ${n}`, kind: "cut" });
    app.pendingCuts.push(marker);
    app.project.markers.push(marker);
    flashEditPoint(n);
    setStatus(`Edit point ${n} at ${formatTime(timeSec)} · snaps to the nearest pause when you stop`);
    return;
  }

  const pressed = engine.playing ? engine.positionSec : app.timeline.playheadSec;
  const { timeSec, snapped } = snapToSilence(app.project, engine.cache, pressed);
  if (app.project.markers.some((m) => m.kind === "cut" && Math.abs(m.timeSec - timeSec) < 0.05)) {
    flashEditPoint(null);
    setStatus(`There's already an edit point at ${formatTime(timeSec)}.`);
    return;
  }
  pushUndo("edit point");
  app.project.markers.push(makeMarker({ timeSec, label: `Cut ${n}`, kind: "cut" }));
  app.script.renderMarkers();
  app.timeline.draw();
  markDirty(true);
  flashEditPoint(n);
  setStatus(`Edit point ${n} at ${formatTime(timeSec)}${snapped ? ` (snapped ${fmtShift(timeSec - pressed)})` : ""}`);
}

/** Snap the edit points pressed during a take, now that the take's audio exists. */
function commitPendingCuts() {
  let moved = 0;
  for (const m of app.pendingCuts) {
    const { timeSec, snapped } = snapToSilence(app.project, engine.cache, m.timeSec);
    if (snapped) moved++;
    m.timeSec = timeSec;
  }
  const n = app.pendingCuts.length;
  app.pendingCuts = [];
  return { n, moved };
}

/** Take the pending edit points back out of the model (before an undo snapshot). */
function detachPendingCuts() {
  const ids = new Set(app.pendingCuts.map((m) => m.id));
  app.project.markers = app.project.markers.filter((m) => !ids.has(m.id));
}

function fmtShift(sec) {
  const ms = Math.round(sec * 1000);
  return `${ms >= 0 ? "+" : "−"}${Math.abs(ms)} ms`;
}

/**
 * Full-window flash so the press registers without looking at the timeline.
 * Visual only, nothing audible, so it can't end up in the recording.
 * `n` null means "seen, but nothing added" (a duplicate press).
 */
function flashEditPoint(n) {
  let el = document.getElementById("cut-flash");
  if (!el) {
    el = document.createElement("div");
    el.id = "cut-flash";
    el.setAttribute("aria-hidden", "true");
    el.innerHTML = `<span class="cut-flash-badge"></span>`;
    document.body.appendChild(el);
  }
  el.querySelector(".cut-flash-badge").textContent = n === null ? "already cut here" : `✂ ${n}`;
  el.classList.toggle("is-dup", n === null);
  el.classList.remove("is-on");
  void el.offsetWidth; // restart the animation on rapid presses
  el.classList.add("is-on");
}

/* ------------------------------------------------------------------ */
/* Topbar / project management                                         */
/* ------------------------------------------------------------------ */

function wireTopbar() {
  $("#project-name").addEventListener("change", (e) => {
    app.project.name = e.target.value.trim() || "Untitled";
    e.target.value = app.project.name;
    markDirty(true);
  });
  $("#project-name").addEventListener("keydown", (e) => e.stopPropagation());

  $("#btn-new").addEventListener("click", async () => {
    if (app.dirty) await saveProject(app.project);
    const name = await promptDialog("New project", { value: "Untitled", okLabel: "Create" });
    if (name === null) return;
    engine.stop();
    setProject(makeProject({ name: name.trim() || "Untitled" }), { fresh: true });
    toastOk("New project");
  });

  $("#btn-save").addEventListener("click", async () => {
    await saveProject(app.project);
    app.dirty = false;
    document.title = `${app.project.name} — StateVO`;
    updateStorageLabel();
    toastOk("Saved");
  });

  $("#btn-open").addEventListener("click", openProjectPicker);

  $("#btn-export-proj").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(app.project, null, 2)], { type: "application/json" });
    downloadBlob(blob, `${safeFilename(app.project.name)}.statevo.json`);
    toast("Project file saved. Audio stays in this browser — export audio separately.", "info", 5000);
  });

  $("#btn-import-proj").addEventListener("click", () => $("#file-project").click());
  $("#file-project").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const raw = JSON.parse(await readAsText(file));
      const project = migrateProject(raw);
      project.id = raw.id || uid("proj");
      setProject(project, { fresh: false });
      const missing = await engine.preloadProject(project).catch(() => []);
      app.timeline.draw();
      if (missing?.length) {
        toast(
          `Opened, but ${missing.length} take${missing.length === 1 ? "'s" : "s'"} audio isn't in this browser's storage.`,
          "error", 7000,
        );
      } else {
        toastOk("Project imported");
      }
      markDirty(true);
    } catch (err) {
      toastError(`Not a valid StateVO project: ${err.message}`);
    }
    e.target.value = "";
  });

  $("#btn-export").addEventListener("click", () =>
    openExportDialog(app.project, engine.cache, { defaultPreset: app.project.exportPresetId }),
  );

  $("#btn-help").addEventListener("click", showHelp);
}

async function openProjectPicker() {
  const projects = await listProjects();
  const el = document.createElement("div");
  el.className = "overlay";
  el.innerHTML = `
    <div class="overlay-card overlay-wide">
      <h3>Open project</h3>
      ${
        projects.length
          ? `<div class="proj-list">${projects
              .map(
                (p) => `
            <div class="proj-row" data-id="${p.id}">
              <button class="proj-open">
                <b>${p.name.replace(/</g, "&lt;")}</b>
                <span>${new Date(p.updatedAt).toLocaleString()}</span>
              </button>
              <button class="proj-del" title="Delete">✕</button>
            </div>`,
              )
              .join("")}</div>`
          : `<p class="overlay-body">No saved projects yet.</p>`
      }
      <div class="overlay-actions"><button class="btn-ghost" data-act="cancel">Close</button></div>
    </div>`;
  document.body.appendChild(el);

  el.addEventListener("click", async (e) => {
    if (e.target.dataset?.act === "cancel") return el.remove();

    const row = e.target.closest(".proj-row");
    if (!row) return;
    const id = row.dataset.id;

    if (e.target.closest(".proj-del")) {
      const ok = await confirmDialog(
        "Delete project?",
        "This removes the project and its recorded audio from this browser. It can't be undone.",
        { okLabel: "Delete", danger: true },
      );
      if (!ok) return;
      const p = await loadProject(id);
      await deleteProject(id, p ? Object.keys(p.takes || {}) : []);
      row.remove();
      updateStorageLabel();
      toastOk("Deleted");
      return;
    }

    if (e.target.closest(".proj-open")) {
      el.remove();
      if (app.dirty) await saveProject(app.project);
      engine.stop();
      const raw = await loadProject(id);
      if (!raw) return toastError("Couldn't load that project.");
      const project = migrateProject(raw);
      setProject(project, { fresh: false });
      const missing = await engine.preloadProject(project).catch(() => []);
      app.timeline.draw();
      if (missing?.length) toast(`${missing.length} take(s) missing audio.`, "error", 6000);
      toastOk(`Opened “${project.name}”`);
    }
  });
}

/* ------------------------------------------------------------------ */
/* Transport                                                           */
/* ------------------------------------------------------------------ */

function wireTransport() {
  $("#btn-arm").addEventListener("click", toggleArm);
  $("#btn-record").addEventListener("click", toggleRecord);
  $("#btn-play").addEventListener("click", togglePlay);
  $("#btn-stop").addEventListener("click", () => engine.stop());
  $("#btn-home").addEventListener("click", () => {
    engine.stop();
    app.timeline.setPlayhead(0);
    app.timeline.scrollTo(0);
  });

  $("#input-device").addEventListener("change", async () => {
    if (engine.armed) await armInput();
  });

  const gain = $("#input-gain");
  gain.addEventListener("input", () => {
    const db = parseFloat(gain.value);
    engine.setInputGainDb(db);
    $("#input-gain-val").textContent = `${db.toFixed(1)} dB`;
  });

  $("#chk-monitor").addEventListener("change", (e) => {
    engine.setMonitoring(e.target.checked);
    if (e.target.checked) toast("Monitoring on — use headphones.", "info", 4000);
  });

  $("#btn-take-prev").addEventListener("click", () => cycleTake(-1));
  $("#btn-take-next").addEventListener("click", () => cycleTake(1));

  engine.addEventListener("playstop", () => {
    $("#btn-play").textContent = "▶";
    $("#btn-play").classList.remove("is-on");
  });
  engine.addEventListener("playstart", () => {
    $("#btn-play").textContent = "❚❚";
    $("#btn-play").classList.add("is-on");
  });
}

async function toggleArm() {
  if (engine.armed) {
    engine.disarm();
    $("#btn-arm").textContent = "Arm";
    $("#btn-arm").classList.remove("is-on");
    setStatus("Input closed.");
    return;
  }
  await armInput();
}

async function armInput() {
  try {
    await engine.ensureContext();
    const deviceId = $("#input-device").value || null;
    const label = await engine.arm(deviceId);
    $("#btn-arm").textContent = "Armed";
    $("#btn-arm").classList.add("is-on");
    $("#status-sr").textContent = `${engine.sampleRate} Hz`;
    app.project.sampleRate = engine.sampleRate;
    await refreshDevices();
    setStatus(`Input: ${label || "default"} · ${engine.sampleRate} Hz`);
    await requestPersistence();
  } catch (err) {
    console.error(err);
    toastError(
      err.name === "NotAllowedError"
        ? "Microphone permission denied — allow it in the address bar, then hit Arm again."
        : `Couldn't open the microphone: ${err.message}`,
    );
  }
}

async function refreshDevices() {
  const sel = $("#input-device");
  const current = sel.value;
  const devices = await engine.listInputDevices().catch(() => []);
  sel.innerHTML =
    `<option value="">System default</option>` +
    devices
      .map((d) => `<option value="${d.id}">${d.label.replace(/</g, "&lt;")}</option>`)
      .join("");
  if (current) sel.value = current;
}

async function toggleRecord() {
  if (engine.recording) {
    await stopRecording();
    return;
  }
  if (!engine.armed) {
    await armInput();
    if (!engine.armed) return;
  }

  engine.stop();

  // A time selection means punch-in: record only over that range.
  const sel = app.timeline.selection;
  app.punch = sel && sel.endSec - sel.startSec > 0.2 ? { ...sel } : null;
  app.recordStartSec = app.punch ? app.punch.startSec : app.timeline.playheadSec;

  app.pendingCuts = [];
  engine.startRecording();
  app.video.startRecording(app.recordStartSec);
  $("#btn-record").classList.add("is-recording");
  $("#btn-record .rec-label").textContent = "Stop";
  setStatus(
    app.punch
      ? `Punching in ${formatTime(app.punch.startSec)} → ${formatTime(app.punch.endSec)}`
      : `Recording from ${formatTime(app.recordStartSec)}`,
  );

  if (app.punch) {
    app._punchTimer = setTimeout(
      () => stopRecording(),
      (app.punch.endSec - app.punch.startSec) * 1000,
    );
  }
}

async function stopRecording() {
  clearTimeout(app._punchTimer);
  // Stop the picture the moment Stop is hit, and find out how far the audio
  // clock sat from the frames on screen during the take.
  const videoShift = app.video.stopRecording();
  const track = voiceTargetTrack();
  const takeNo = Object.values(app.project.takes).filter((t) => t.source === "record").length + 1;
  const result = await engine.stopRecording(`Take ${takeNo}`);

  $("#btn-record").classList.remove("is-recording");
  $("#btn-record .rec-label").textContent = "Record";

  // Pending edit points belong to this recording's undo step, so they come
  // out of the model before the snapshot and go back in after.
  const pending = app.pendingCuts;
  detachPendingCuts();

  if (!result) {
    app.pendingCuts = [];
    app.script.renderMarkers();
    app.timeline.draw();
    setStatus("Nothing captured.");
    return;
  }

  pushUndo("record");
  const { take } = result;
  app.project.takes[take.id] = take;

  // Pin the take to the picture: a positive shift means the video was
  // showing an earlier frame than the audio clock said, so the voice belongs
  // earlier on the timeline.
  const start = Math.max(0, app.recordStartSec - videoShift);
  const end = start + take.durationSec;
  if (videoShift) for (const m of pending) m.timeSec = Math.max(0, m.timeSec - videoShift);

  // Multi-take: everything recorded over the same region joins one stack, so
  // the ◀ ▶ take buttons can swap between them without losing any audio.
  app.project.takeStacks = app.project.takeStacks || [];
  let stack = app.project.takeStacks.find(
    (s) => s.trackId === track.id && Math.abs(s.startSec - start) < 0.25,
  );
  if (!stack) {
    stack = { id: uid("stk"), trackId: track.id, startSec: start, endSec: end, takeIds: [], active: 0 };
    app.project.takeStacks.push(stack);
  }
  stack.takeIds.push(take.id);
  stack.active = stack.takeIds.length - 1;
  stack.endSec = Math.max(stack.endSec, end);

  // Replace whatever was under this region on the target track.
  deleteRange(track, start, end, { ripple: false });
  compRange(track, start, end, take, { sourceOffsetSec: 0 });

  app.project.markers.push(...pending);
  const cuts = commitPendingCuts();

  app.timeline.setActiveTrack(track.id);
  app.timeline.setPlayhead(end);
  app.timeline.selection = null;
  app.punch = null;
  afterModelChange(
    `${take.name} · ${formatTime(take.durationSec)}` +
      (videoShift ? ` · lined up to the video (${fmtShift(-videoShift)})` : "") +
      (cuts.n ? ` · ${cuts.n} edit point${cuts.n === 1 ? "" : "s"}, ${cuts.moved} snapped to a pause` : ""),
  );
  updateTakeLabel();
  app.timeline.followPlayhead();
}

/** Where a new recording lands: the active track if it's a voice track. */
function voiceTargetTrack() {
  const active = app.timeline.activeTrack;
  if (active?.kind === TrackKind.VOICE) return active;
  const firstVoice = app.project.tracks.find((t) => t.kind === TrackKind.VOICE);
  return firstVoice || app.timeline.addTrack("Voice", TrackKind.VOICE);
}

function currentStack() {
  const stacks = app.project.takeStacks || [];
  const t = app.timeline.playheadSec;
  const trackId = app.timeline.activeTrack?.id;
  return (
    stacks.find((s) => s.trackId === trackId && t >= s.startSec - 0.05 && t <= s.endSec + 0.05) ||
    stacks.filter((s) => s.trackId === trackId).slice(-1)[0] ||
    null
  );
}

function cycleTake(dir) {
  const stack = currentStack();
  if (!stack || stack.takeIds.length < 2) {
    setStatus("Only one take here — record again over the same spot to build a stack.");
    return;
  }
  pushUndo("switch take");
  stack.active = (stack.active + dir + stack.takeIds.length) % stack.takeIds.length;
  const take = app.project.takes[stack.takeIds[stack.active]];
  const track = app.project.tracks.find((t) => t.id === stack.trackId);
  if (!take || !track) return;

  deleteRange(track, stack.startSec, stack.endSec, { ripple: false });
  compRange(track, stack.startSec, Math.min(stack.endSec, stack.startSec + take.durationSec), take);
  afterModelChange(`${take.name} (${stack.active + 1}/${stack.takeIds.length})`);
  updateTakeLabel();
}

function updateTakeLabel() {
  const stack = currentStack();
  const el = $("#take-label");
  if (!stack) {
    const n = Object.values(app.project.takes).filter((t) => t.source === "record").length;
    el.textContent = n ? `${n} take${n === 1 ? "" : "s"}` : "no takes";
    return;
  }
  el.textContent = `take ${stack.active + 1}/${stack.takeIds.length}`;
}

function togglePlay() {
  if (engine.playing) {
    engine.stop();
    return;
  }
  startPlayback(app.timeline.playheadSec);
}

async function startPlayback(fromSec) {
  try {
    const n = await engine.play(app.project, fromSec, {
      throughChain: $("#chk-chain-preview").checked,
    });
    if (!n && !app.video.ready) setStatus("Nothing to play from here.");
  } catch (err) {
    console.error(err);
    toastError(`Playback failed: ${err.message}`);
  }
}

/* ------------------------------------------------------------------ */
/* Voice chain strip                                                   */
/* ------------------------------------------------------------------ */

function wireChainStrip() {
  $("#chain-preset").addEventListener("change", (e) => {
    pushUndo("voice preset");
    applyPreset(app.project.voiceChain, e.target.value);
    renderChainStages();
    engine.updateChain(app.project.voiceChain);
    markDirty(true);
    setStatus(`Voice chain: ${VOICE_PRESETS[e.target.value].label} — ${VOICE_PRESETS[e.target.value].hint}`);
  });

  document.querySelectorAll(".stage").forEach((btn) => {
    btn.addEventListener("click", () => {
      const stage = btn.dataset.stage;
      pushUndo(`toggle ${stage}`);
      const vc = app.project.voiceChain;
      vc[stage].on = !vc[stage].on;
      renderChainStages();
      engine.updateChain(vc);
      markDirty(true);
    });
  });

  $("#chk-chain-preview").addEventListener("change", () => {
    if (engine.playing) {
      const at = engine.positionSec;
      engine.stop();
      startPlayback(at);
    }
  });

  $("#btn-measure").addEventListener("click", measureLoudness);
  $("#btn-normalize").addEventListener("click", normalizeProject);

  $("#btn-chain-tune").addEventListener("click", () => {
    const el = $("#chain-tune");
    el.hidden = !el.hidden;
    $("#btn-chain-tune").textContent = el.hidden ? "Tune ▾" : "Tune ▴";
  });

  document.querySelectorAll(".ct-param").forEach((input) => {
    input.addEventListener("input", () => {
      const { stage, sub, param } = input.dataset;
      const vc = app.project.voiceChain;
      const target = sub ? vc[stage][sub] : vc[stage];
      target[param] = Number(input.value);
      updateCtVal(input);
      engine.updateChain(vc);
      renderChainStages(); // preset dropdown no longer matches a hand-tuned chain, but the stage sub-labels should track
    });
    input.addEventListener("change", () => markDirty(true));
  });
}

function renderChainStages() {
  const vc = app.project.voiceChain;
  document.querySelectorAll(".stage").forEach((btn) => {
    btn.classList.toggle("is-off", !vc[btn.dataset.stage]?.on);
  });
  // Keep the sub-labels honest about what the preset actually set.
  const set = (sel, text) => {
    const el = document.querySelector(`.stage[data-stage="${sel}"] span`);
    if (el) el.textContent = text;
  };
  set("cleanup", `gate ${vc.cleanup.thresholdDb} dB`);
  set("deesser", `${(vc.deesser.freqHz / 1000).toFixed(1)} kHz`);
  set("compressor", `${vc.compressor.ratio}:1`);
  set("eq", `HP ${vc.eq.highpassHz} Hz`);
  set("limiter", `${vc.limiter.ceilingDb} dB`);
  syncChainTuneUi();
}

/** Reflect app.project.voiceChain onto the Tune drawer's sliders + readouts. */
function syncChainTuneUi() {
  const vc = app.project.voiceChain;
  document.querySelectorAll(".ct-param").forEach((input) => {
    const { stage, sub, param } = input.dataset;
    const target = sub ? vc[stage]?.[sub] : vc[stage];
    if (!target || target[param] === undefined) return;
    input.value = target[param];
    updateCtVal(input);
  });
}

function updateCtVal(input) {
  const span = input.parentElement.querySelector(".ct-val");
  if (!span) return;
  const v = Number(input.value);
  switch (input.dataset.fmt) {
    case "db": span.textContent = `${v >= 0 ? "+" : ""}${v.toFixed(1)} dB`; break;
    case "hz": span.textContent = `${Math.round(v)} Hz`; break;
    case "ratio": span.textContent = `${v.toFixed(1)}:1`; break;
    case "ms": span.textContent = `${Math.round(v)} ms`; break;
    default: span.textContent = String(v);
  }
}

async function measureLoudness() {
  if (projectDuration(app.project) <= 0) {
    setStatus("Nothing to measure yet.");
    return;
  }
  const btn = $("#btn-measure");
  btn.disabled = true;
  btn.textContent = "…";
  try {
    const { integrated, truePeak } = await measureProject(app.project, engine.cache, {
      applyChain: $("#chk-chain-preview").checked,
    });
    $("#lufs-value").textContent = formatDb(integrated);
    $("#tp-value").textContent = formatDb(truePeak);
    const target = -14;
    const delta = isFinite(integrated) ? integrated - target : 0;
    $("#lufs-value").className = Math.abs(delta) <= 1 ? "is-good" : Math.abs(delta) <= 3 ? "is-warn" : "is-bad";
    setStatus(
      isFinite(integrated)
        ? `${formatDb(integrated)} LUFS integrated · ${formatDb(truePeak)} dBTP — export normalises to the preset target.`
        : "Silence.",
    );
  } catch (err) {
    console.error(err);
    toastError(`Measurement failed: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = "Measure";
  }
}

/* ------------------------------------------------------------------ */
/* Keyboard                                                            */
/* ------------------------------------------------------------------ */

function wireKeyboard() {
  window.addEventListener("keydown", (e) => {
    const mod = e.ctrlKey || e.metaKey;

    // Ctrl+E has to work mid-take even if the last thing touched was the
    // input-gain slider or a checkbox, so it only backs off for fields you
    // can actually type into.
    if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "e" && !isTypingTarget(e.target)) {
      e.preventDefault();
      if (!e.repeat) addEditPoint();
      return;
    }

    const tag = e.target.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || e.target.isContentEditable) return;

    if (mod && e.key.toLowerCase() === "s") {
      e.preventDefault();
      $("#btn-save").click();
      return;
    }
    if (mod && e.shiftKey && e.key.toLowerCase() === "e") {
      e.preventDefault();
      if (!engine.recording) $("#btn-export").click();
      return;
    }
    if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault();
      e.shiftKey ? redo() : undo();
      return;
    }
    if (mod) return;

    const tl = app.timeline;
    switch (e.key) {
      case " ":
        e.preventDefault();
        togglePlay();
        break;
      case "Escape":
        engine.stop();
        break;
      case "Home":
        engine.stop();
        tl.setPlayhead(0);
        tl.scrollTo(0);
        break;
      case "r":
      case "R":
        e.preventDefault();
        toggleRecord();
        break;
      case "s":
      case "S": {
        const track = tl.activeTrack;
        if (!track) break;
        pushUndo("split");
        const n = splitAt(track, tl.playheadSec);
        afterModelChange(n ? `Split ${n} clip${n === 1 ? "" : "s"}` : "Nothing to split here.");
        break;
      }
      case "Delete":
      case "Backspace": {
        const sel = tl.selection;
        if (sel) {
          pushUndo("delete range");
          if (e.shiftKey) {
            rippleDeleteAll(app.project, sel.startSec, sel.endSec);
            afterModelChange("Ripple-deleted across all tracks.");
          } else {
            deleteRange(tl.activeTrack, sel.startSec, sel.endSec, { ripple: false });
            afterModelChange("Deleted selection.");
          }
          tl.selection = null;
        } else if (tl.selectedClipId) {
          const found = findClip(app.project, tl.selectedClipId);
          if (found) {
            pushUndo("delete clip");
            found.track.clips = found.track.clips.filter((c) => c.id !== tl.selectedClipId);
            tl.selectedClipId = null;
            afterModelChange("Deleted clip.");
          }
        }
        break;
      }
      case "m":
      case "M":
        addMarkerAtPlayhead();
        break;
      case "d":
      case "D": {
        if (!tl.selectedClipId) break;
        const found = findClip(app.project, tl.selectedClipId);
        if (!found) break;
        pushUndo("duplicate clip");
        const copy = duplicateClip(found.track, found.clip);
        tl.selectedClipId = copy.id;
        afterModelChange("Duplicated clip.");
        break;
      }
      case "[":
      case "]": {
        if (!tl.selectedClipId) break;
        const found = findClip(app.project, tl.selectedClipId);
        if (!found) break;
        nudgeClip(found.clip, e.key === "[" ? -0.01 : 0.01);
        tl.draw();
        markDirty(true);
        break;
      }
      case "+":
      case "=":
        tl.zoom(1.35);
        break;
      case "-":
      case "_":
        tl.zoom(1 / 1.35);
        break;
      case "f":
      case "F":
        tl.zoomToFit();
        break;
      case "v":
      case "V":
        openVideo();
        break;
      default:
        return;
    }
  });
}

const NON_TYPING_INPUTS = new Set(["range", "checkbox", "radio", "button", "submit", "reset", "color", "file"]);

function isTypingTarget(el) {
  if (!el) return false;
  if (el.isContentEditable || el.tagName === "TEXTAREA") return true;
  if (el.tagName === "INPUT") return !NON_TYPING_INPUTS.has((el.type || "text").toLowerCase());
  return false;
}

/* ------------------------------------------------------------------ */
/* Panel resizing                                                      */
/* ------------------------------------------------------------------ */

function wireGutters() {
  document.querySelectorAll(".gutter").forEach((g) => {
    let dragging = false;
    g.addEventListener("mousedown", (e) => {
      dragging = true;
      e.preventDefault();
      document.body.classList.add("is-resizing");
    });
    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const side = g.dataset.target;
      const panel = side === "left" ? $("#sfx-panel") : $("#script-panel");
      const w =
        side === "left" ? e.clientX : window.innerWidth - e.clientX;
      panel.style.width = `${clamp(w, 210, 560)}px`;
      app.timeline.resize();
    });
    window.addEventListener("mouseup", () => {
      dragging = false;
      document.body.classList.remove("is-resizing");
    });
    g.addEventListener("dblclick", () => {
      const side = g.dataset.target;
      const panel = side === "left" ? $("#sfx-panel") : $("#script-panel");
      panel.classList.toggle("is-collapsed");
      app.timeline.resize();
    });
  });
}

/* ------------------------------------------------------------------ */
/* Frame loop                                                          */
/* ------------------------------------------------------------------ */

let lastStorageCheck = 0;

function tick(ts) {
  requestAnimationFrame(tick);
  if (!app.project) return;

  // Transport clock + playhead
  if (engine.playing) {
    const pos = engine.positionSec;
    app.timeline.playheadSec = pos;
    app.timeline.followPlayhead();
    app.timeline.draw();
    $("#clock-main").textContent = formatTime(pos);
    app.script.syncToTime(pos);
  } else if (engine.recording) {
    const pos = app.recordStartSec + engine.elapsedRecordingSec;
    app.timeline.playheadSec = pos;
    app.timeline.followPlayhead();
    app.timeline.draw();
    $("#clock-main").textContent = formatTime(pos);
  }

  // Picture follows the transport; while recording it runs free and is measured.
  if (engine.recording) app.video.sampleRecording(app.recordStartSec + engine.elapsedRecordingSec);
  else if (engine.playing) app.video.follow(heardSec(), true);
  else app.video.follow(app.timeline.playheadSec, false);

  // Meters
  setMeter("#meter-in", engine.inputPeak);
  setMeter("#meter-out", engine.playing ? engine.outputPeak() : 0);

  if (ts - lastStorageCheck > 20000) {
    lastStorageCheck = ts;
    updateStorageLabel();
  }
}

function setMeter(sel, peak) {
  const el = document.querySelector(sel);
  if (!el) return;
  const db = peak > 0 ? gainToDb(peak) : -60;
  const pct = clamp((db + 54) / 54, 0, 1) * 100;
  el.querySelector(".meter-fill").style.width = `${pct}%`;
  el.classList.toggle("is-hot", db > -1.5);
  el.classList.toggle("is-warm", db > -8 && db <= -1.5);
}

function updateTotals() {
  const dur = projectDuration(app.project);
  $("#clock-total").textContent = `/ ${formatTime(dur)}`;
  if (!engine.playing && !engine.recording) $("#clock-main").textContent = formatTime(app.timeline.playheadSec);
  updateTakeLabel();
}

async function updateStorageLabel() {
  const est = await storageEstimate();
  if (!est) return;
  $("#status-storage").textContent = `${formatBytes(est.usage)} used`;
}

function setStatus(msg) {
  $("#status-msg").textContent = msg;
}

function showHelp() {
  const tpl = document.getElementById("tpl-help");
  const el = document.createElement("div");
  el.className = "overlay";
  el.innerHTML = `<div class="overlay-card overlay-wide"></div>`;
  el.querySelector(".overlay-card").appendChild(tpl.content.cloneNode(true));
  const actions = document.createElement("div");
  actions.className = "overlay-actions";
  actions.innerHTML = `<button class="btn" data-act="ok">Got it</button>`;
  el.querySelector(".overlay-card").appendChild(actions);
  document.body.appendChild(el);
  el.addEventListener("click", (e) => {
    if (e.target.dataset?.act === "ok" || e.target === el) el.remove();
  });
}

// Expose a little of the app for console debugging — handy when something
// misbehaves in a real session and you want to poke at the model.
window.StateVO = { app, engine };
