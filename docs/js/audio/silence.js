/**
 * silence.js — finding the quiet bits.
 *
 * Two jobs, both built on the same 10 ms RMS envelope:
 *
 *   snapToSilence  — an edit point pressed a beat late (or early) moves to
 *                    the middle of the nearest pause, so a cut never lands
 *                    on the start of a word.
 *   trimBounds     — where the speech actually starts and ends inside a
 *                    segment, so exported files don't carry dead air.
 *
 * Both are relative to the audio itself (noise floor and peak of the
 * window being looked at) rather than a fixed dBFS threshold, so they
 * behave the same on a hot take and a quiet one.
 *
 * Both also ignore very short bursts. The keypress that made the edit point
 * is picked up by the mic as a 10–30 ms click, usually right in the pause
 * you want to cut in; treating it as speech would defeat the point.
 */

import { audibleTracks, clipDuration, clipEnd, TrackKind } from "../model.js";
import { dbToGain } from "../util.js";

const FRAME_SEC = 0.01;

/** RMS level per 10 ms frame, in dBFS. */
export function envelopeDb(mono, sampleRate, frameSec = FRAME_SEC) {
  const hop = Math.max(1, Math.round(frameSec * sampleRate));
  const n = Math.floor(mono.length / hop);
  const out = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let sum = 0;
    const base = f * hop;
    for (let i = 0; i < hop; i++) {
      const s = mono[base + i];
      sum += s * s;
    }
    const rms = Math.sqrt(sum / hop);
    out[f] = rms > 1e-9 ? 20 * Math.log10(rms) : -180;
  }
  return out;
}

function percentile(arr, p) {
  if (!arr.length) return -180;
  const sorted = Float32Array.from(arr).sort();
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

/**
 * Turn short runs of `value` into `!value` in a boolean frame mask. Used both
 * ways: bridging a click inside a pause, and ignoring a click before speech.
 */
function dropShortRuns(mask, value, maxLen) {
  let i = 0;
  while (i < mask.length) {
    if (mask[i] !== value) { i++; continue; }
    let j = i;
    while (j < mask.length && mask[j] === value) j++;
    // Only interior runs: a run touching the window edge may continue past it.
    if (j - i <= maxLen && i > 0 && j < mask.length) for (let k = i; k < j; k++) mask[k] = !value;
    i = j;
  }
  return mask;
}

/**
 * Pick where an edit point should really go.
 *
 * @param {Float32Array} mono       audio covering the search window
 * @param {number} sampleRate
 * @param {number} pressSec         where the key was pressed, in seconds from the start of `mono`
 * @param {object} [opts]
 * @param {number} [opts.minPauseSec=0.06]   shortest gap that counts as a pause
 * @param {number} [opts.clickSec=0.03]      bursts this short inside a pause are ignored
 * @returns {number|null}  snapped position in seconds from the start of `mono`,
 *                         or null when there is no clear pause to snap to
 */
export function findPause(mono, sampleRate, pressSec, { minPauseSec = 0.06, clickSec = 0.03 } = {}) {
  const env = envelopeDb(mono, sampleRate);
  if (env.length < 4) return null;

  const floor = percentile(env, 0.1);
  let peak = -180;
  for (const v of env) if (v > peak) peak = v;
  // No contrast means all speech or all silence: nowhere better to put it.
  if (peak - floor < 12) return null;

  const thr = floor + Math.max(6, 0.3 * (peak - floor));
  const quiet = Array.from(env, (v) => v < thr);
  dropShortRuns(quiet, false, Math.round(clickSec / FRAME_SEC));

  const pressF = pressSec / FRAME_SEC;
  const minLen = Math.round(minPauseSec / FRAME_SEC);
  let best = null;
  for (let i = 0; i < quiet.length; ) {
    if (!quiet[i]) { i++; continue; }
    let j = i;
    while (j < quiet.length && quiet[j]) j++;
    if (j - i >= minLen) {
      // Presses usually come a beat late, so a pause behind the press wins
      // ties: one ahead has to be twice as close to be chosen.
      const dist = pressF < i ? 2 * (i - pressF) : pressF > j ? pressF - j : 0;
      if (!best || dist < best.dist || (dist === best.dist && j - i > best.len)) {
        best = { dist, len: j - i, center: (i + j) / 2 };
      }
    }
    i = j;
  }
  return best ? best.center * FRAME_SEC : null;
}

/**
 * Mix the voice tracks between t0 and t1 down to mono, straight from the
 * takes (no chain, no effects). That's plenty to find a pause and is cheap
 * enough to run on every keypress.
 */
export function readVoiceMono(project, takeCache, t0, t1, sampleRate) {
  const len = Math.max(0, Math.ceil((t1 - t0) * sampleRate));
  const out = new Float32Array(len);
  // Voice tracks that actually hold audio; a project with none (SFX only)
  // falls back to everything audible.
  const tracks = audibleTracks(project).filter((t) => t.clips.length);
  const voice = tracks.filter((t) => t.kind === TrackKind.VOICE);
  for (const track of voice.length ? voice : tracks) {
    const tg = dbToGain(track.volumeDb);
    for (const clip of track.clips) {
      if (clipDuration(clip) <= 0 || clipEnd(clip) <= t0 || clip.startSec >= t1) continue;
      const buf = takeCache.get(clip.takeId)?.buffer;
      if (!buf) continue;
      const g = tg * dbToGain(clip.gainDb);
      const from = Math.max(t0, clip.startSec);
      const to = Math.min(t1, clipEnd(clip));
      const i0 = Math.floor((from - t0) * sampleRate);
      const i1 = Math.min(len, Math.ceil((to - t0) * sampleRate));
      const chans = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
      const srcStart = clip.sourceInSec * buf.sampleRate;
      for (let i = i0; i < i1; i++) {
        // Nearest-sample read at the take's own rate; fine for level detection.
        const t = t0 + i / sampleRate - clip.startSec; // seconds into the clip
        const si = Math.floor(srcStart + t * buf.sampleRate);
        let s = 0;
        for (const ch of chans) s += ch[si] || 0;
        out[i] += (s / chans.length) * g;
      }
    }
  }
  return out;
}

// Wide enough to reach a whole pause on either side of the press, so the
// point lands in its middle rather than at the edge of the window.
export const SNAP_LOOKBACK_SEC = 0.8;
export const SNAP_LOOKAHEAD_SEC = 0.6;

/**
 * Where an edit pressed at `timeSec` on the timeline should go.
 * @returns {{timeSec: number, snapped: boolean}}
 */
export function snapToSilence(project, takeCache, timeSec, sampleRate = 16000) {
  const t0 = Math.max(0, timeSec - SNAP_LOOKBACK_SEC);
  const t1 = timeSec + SNAP_LOOKAHEAD_SEC;
  const mono = readVoiceMono(project, takeCache, t0, t1, sampleRate);
  const at = findPause(mono, sampleRate, timeSec - t0);
  if (at === null) return { timeSec, snapped: false };
  return { timeSec: t0 + at, snapped: true };
}

/**
 * Where the sound starts and ends inside `channels`, with `padSec` of air
 * kept either side.
 *
 * @returns {{start: number, end: number} | null}  sample indices, or null if
 *          the whole thing is silence
 */
export function trimBounds(channels, sampleRate, { padSec = 0.1, ignoreBurstSec = 0.04 } = {}) {
  const n = channels[0]?.length ?? 0;
  if (!n) return null;
  const mono = new Float32Array(n);
  for (const ch of channels) for (let i = 0; i < n; i++) mono[i] += ch[i] / channels.length;

  const env = envelopeDb(mono, sampleRate);
  if (!env.length) return null;
  const floor = percentile(env, 0.1);
  let peak = -180;
  for (const v of env) if (v > peak) peak = v;
  if (peak < -70) return null; // digital silence or near enough

  const thr = Math.max(peak - 40, floor + 10);
  const loud = Array.from(env, (v) => v >= thr);
  // A lone click before the first word, or after the last, isn't speech.
  dropShortRunsEdges(loud, Math.round(ignoreBurstSec / FRAME_SEC));

  const first = loud.indexOf(true);
  if (first < 0) return null;
  const last = loud.lastIndexOf(true);

  const hop = Math.round(FRAME_SEC * sampleRate);
  const pad = Math.round(padSec * sampleRate);
  return {
    start: Math.max(0, first * hop - pad),
    end: Math.min(n, (last + 1) * hop + pad),
  };
}

/** Like dropShortRuns(mask, true, …) but edge runs count too. */
function dropShortRunsEdges(mask, maxLen) {
  let i = 0;
  const runs = [];
  while (i < mask.length) {
    if (!mask[i]) { i++; continue; }
    let j = i;
    while (j < mask.length && mask[j]) j++;
    runs.push([i, j]);
    i = j;
  }
  // Keep short bursts that sit inside speech (consonants); drop only the
  // ones before the first real run and after the last.
  const isReal = ([a, b]) => b - a > maxLen;
  const firstReal = runs.findIndex(isReal);
  if (firstReal < 0) return mask; // all short: leave it, better than nothing
  let lastReal = runs.length - 1;
  while (!isReal(runs[lastReal])) lastReal--;
  for (let r = 0; r < runs.length; r++) {
    if (r < firstReal || r > lastReal) for (let k = runs[r][0]; k < runs[r][1]; k++) mask[k] = false;
  }
  return mask;
}

/** Short linear fades on both ends so a trimmed file never starts on a click. */
export function edgeFades(channels, sampleRate, fadeSec = 0.005) {
  const n = channels[0]?.length ?? 0;
  const f = Math.min(Math.floor(n / 2), Math.round(fadeSec * sampleRate));
  for (const ch of channels) {
    for (let i = 0; i < f; i++) {
      const g = i / f;
      ch[i] *= g;
      ch[n - 1 - i] *= g;
    }
  }
  return channels;
}
