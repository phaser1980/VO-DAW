/**
 * exportdlg.js — the export dialog.
 *
 * Two clicks from "I'm done" to "file in my Downloads": pick a preset, hit
 * Export. Everything else (loudness target, ceiling, bitrate, sample rate,
 * filename) is decided by the preset, which is the whole point of an
 * opinionated export path.
 */

import { EXPORT_PRESETS, exportProject, exportSegments, editPointTimes } from "../audio/render.js";
import { downloadBlob, esc, formatBytes, formatDb, safeFilename, isoDate } from "../util.js";
import { progressOverlay, toastError, toastOk } from "./toast.js";

export function openExportDialog(project, takeCache, { defaultPreset = "reels" } = {}) {
  const cuts = editPointTimes(project).length;
  const el = document.createElement("div");
  el.className = "overlay";
  el.innerHTML = `
    <div class="overlay-card overlay-wide">
      <h3>Export</h3>
      <div class="ex-presets">
        ${Object.values(EXPORT_PRESETS)
          .map(
            (p) => `
          <label class="ex-preset ${p.id === defaultPreset ? "is-on" : ""}">
            <input type="radio" name="ex-preset" value="${p.id}" ${p.id === defaultPreset ? "checked" : ""} />
            <span class="ex-preset-label">${esc(p.label)}</span>
            <span class="ex-preset-hint">${esc(p.hint)}</span>
          </label>`,
          )
          .join("")}
      </div>

      <label class="sfx-check ex-chain">
        <input type="checkbox" class="ex-apply-chain" checked />
        <span>Run the voice chain on the voice track</span>
      </label>
      <label class="sfx-check">
        <input type="checkbox" class="ex-report" checked />
        <span>Save a loudness report alongside it</span>
      </label>

      <fieldset class="ex-split">
        <label class="sfx-check">
          <input type="checkbox" id="ex-split" class="ex-split-on" ${cuts ? "checked" : "disabled"} />
          <span>${
            cuts
              ? `Split at edit points: <b>${cuts + 1} files</b>, in one .zip`
              : "Split at edit points (none yet: press <kbd>Ctrl</kbd>+<kbd>E</kbd> while recording or playing)"
          }</span>
        </label>
        <div class="ex-split-opts" ${cuts ? "" : "hidden"}>
          <label class="sfx-check">
            <input type="checkbox" id="ex-trim" class="ex-trim" checked />
            <span>Trim silence from each file, keeping</span>
          </label>
          <select id="ex-pad" class="select-sm ex-pad" aria-label="Silence kept at each end">
            <option value="0.05">50 ms</option>
            <option value="0.1" selected>100 ms</option>
            <option value="0.2">200 ms</option>
            <option value="0.3">300 ms</option>
          </select>
          <span class="ex-split-hint">either side</span>
        </div>
      </fieldset>

      ${project.video ? `<p class="ex-video-note">Starts at video 0:00, so it lines up with <b>${esc(project.video.name)}</b> when placed at zero in your editor.${""}</p>` : ""}

      <div class="ex-filename">
        <span>Saves as</span>
        <code class="ex-fn"></code>
      </div>

      <div class="ex-result" hidden></div>

      <div class="overlay-actions">
        <button class="btn-ghost" data-act="cancel">Close</button>
        <button class="btn" data-act="export">Export</button>
      </div>
    </div>`;

  document.body.appendChild(el);

  const fnEl = el.querySelector(".ex-fn");
  const resultEl = el.querySelector(".ex-result");

  const splitOn = () => el.querySelector(".ex-split-on").checked;
  const currentPreset = () =>
    EXPORT_PRESETS[el.querySelector('input[name="ex-preset"]:checked').value];

  const updateName = () => {
    const p = currentPreset();
    const ext = p.format === "mp3" ? "mp3" : "wav";
    const base = `${safeFilename(project.name)}_${isoDate()}_${p.suffix}`;
    fnEl.textContent = splitOn() ? `${base}_segments.zip  (${base}_01.${ext}, _02 …)` : `${base}.${ext}`;
    el.querySelector(".ex-split-opts").hidden = !splitOn();
    el.querySelectorAll(".ex-preset").forEach((l) =>
      l.classList.toggle("is-on", l.querySelector("input").checked),
    );
  };
  updateName();
  el.querySelectorAll('input[name="ex-preset"]').forEach((r) =>
    r.addEventListener("change", updateName),
  );
  el.querySelector(".ex-split-on").addEventListener("change", updateName);
  el.querySelector(".ex-trim").addEventListener("change", (e) => {
    el.querySelector(".ex-pad").disabled = !e.target.checked;
  });

  el.addEventListener("click", async (e) => {
    const act = e.target.dataset?.act;
    if (act === "cancel") {
      el.remove();
      return;
    }
    if (act !== "export") return;

    const preset = currentPreset();
    const applyChain = el.querySelector(".ex-apply-chain").checked;
    const wantReport = el.querySelector(".ex-report").checked;

    if (splitOn()) return runSegmentExport(preset, applyChain, wantReport);

    const prog = progressOverlay(`Exporting — ${preset.label}`);
    try {
      const { blob, filename, report } = await exportProject(project, takeCache, preset, {
        applyChain,
        onProgress: (p, label) => prog.update(p, label),
      });
      prog.close();
      downloadBlob(blob, filename);

      if (wantReport) {
        const reportBlob = new Blob([JSON.stringify(report, null, 2)], {
          type: "application/json",
        });
        downloadBlob(reportBlob, filename.replace(/\.(mp3|wav)$/, ".loudness.json"));
      }

      resultEl.hidden = false;
      resultEl.innerHTML = `
        <div class="ex-result-grid">
          <div><span>Integrated</span><b>${formatDb(report.measuredAfterLufs)} LUFS</b></div>
          <div><span>Target</span><b>${report.targetLufs ?? "—"} LUFS</b></div>
          <div><span>True peak</span><b>${formatDb(report.truePeakDbtp)} dBTP</b></div>
          <div><span>Gain applied</span><b>${formatDb(report.appliedGainDb)} dB</b></div>
          <div><span>Length</span><b>${report.durationSec}s</b></div>
          <div><span>Size</span><b>${formatBytes(report.fileBytes)}</b></div>
        </div>`;
      toastOk(`Exported ${filename}`);
    } catch (err) {
      prog.close();
      console.error(err);
      toastError(err.message || "Export failed");
    }
  });

  async function runSegmentExport(preset, applyChain, wantReport) {
    const trim = el.querySelector(".ex-trim").checked;
    const padSec = Number(el.querySelector(".ex-pad").value);
    const prog = progressOverlay(`Exporting segments — ${preset.label}`);
    try {
      const { blob, filename, report } = await exportSegments(project, takeCache, preset, {
        applyChain,
        trim,
        padSec,
        withReport: wantReport,
        onProgress: (p, label) => prog.update(p, label),
      });
      prog.close();
      downloadBlob(blob, filename);

      const done = report.segments.filter((s) => s.file);
      const skipped = report.segments.length - done.length;
      resultEl.hidden = false;
      resultEl.innerHTML = `
        <div class="ex-result-grid">
          <div><span>Files</span><b>${done.length}</b></div>
          <div><span>Integrated (whole mix)</span><b>${formatDb(report.measuredAfterLufs)} LUFS</b></div>
          <div><span>Size</span><b>${formatBytes(report.fileBytes)}</b></div>
        </div>
        <ol class="ex-seglist">${done
          .map((s) => `<li><code>${esc(s.file)}</code> <span>${s.durationSec.toFixed(2)}s</span></li>`)
          .join("")}</ol>
        ${skipped ? `<p class="ex-split-hint">${skipped} silent segment${skipped === 1 ? "" : "s"} skipped.</p>` : ""}`;
      toastOk(`Exported ${done.length} files in ${filename}`);
    } catch (err) {
      prog.close();
      console.error(err);
      toastError(err.message || "Export failed");
    }
  }

  return el;
}
