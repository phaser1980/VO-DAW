# Idea: Ctrl+E edit points → multiple WAV exports

> Status: **built** in StateVO Web: Ctrl+E edit points with a flash,
> snap-to-silence, and split + trimmed export (Export dialog → "Split at edit
> points", one .zip). Export moved to Ctrl+Shift+E.
> Dropped: script-driven file naming (sessions often have no script).
> Not approved / not built: discard-last-take, WAV cue chunks, inaudible tone.

## The core idea holds up

Ctrl+E drops a **marker** at the current position, and export slices the audio at the markers. Store markers as a list of sample positions next to the audio rather than cutting the audio when you press the key. That means:

- Recording and playback work the same way. During recording the marker goes at the record head; during playback it goes at the playhead.
- You can move or delete markers before exporting. A mistimed press is easy to fix.
- "The quick brown fox | jumps over the lazy | dog" gives you three WAVs.

## The real problem is timing, not detection

You'll usually press Ctrl+E a beat late, after you've finished the phrase, or during the pause before the next one. A cut placed exactly at the keypress will sometimes clip the start of a word. The fix is **snap-to-silence**: when you press the key, the app looks back about 300–600 ms for the quietest stretch and puts the marker in the middle of it.

Related catch: **the keypress itself makes a click your mic picks up.** Snap-to-silence plus trim silence mostly handles it, because the click lands in the gap and gets trimmed. A foot pedal, Stream Deck or MIDI pad avoids it entirely, so the trigger should be bindable to any of those, not hard-coded to Ctrl+E.

## The inaudible tone: probably not needed

If the app is doing the recording, it already knows the exact sample position of every press, so there's nothing to detect. A tone also brings real problems:

- Above 20 kHz it needs a 48k+ sample rate and a mic that actually picks it up.
- Lossy codecs strip it.
- If any trace survives into the final file, it's a defect in a client deliverable.

What you probably want from the tone idea is **markers that travel with the file.** WAV supports that natively with cue chunks: named markers embedded in the file, which Reaper, Audition and others read. Write markers into the master WAV and you can re-open it, re-slice it, or hand it to another DAW without losing the edit points.

The one case where a tone makes sense is if recording happens somewhere else (hardware recorder, another app) and this tool only processes the file afterwards. Leave that until it's actually needed.

## Additions that fit VO work

- **Discard last take** (e.g. Ctrl+Backspace): flub a line, hit it, re-read, and the bad segment never gets exported.
- ~~**Script-driven naming**~~: dropped, often recording without a script.
- **Export options per segment:** trim silence (threshold plus ~100 ms head/tail padding so it doesn't sound chopped), optional normalize, consistent sample rate and bit depth.
- **The flash:** a short full-screen border pulse plus a marker line on the waveform. Visual-only so nothing bleeds into the recording.

## Open questions

1. Browser app (Web Audio API) or desktop (Electron/native)? Changes how global hotkeys and low-latency recording work.
2. Recording inside this tool, or processing files recorded elsewhere? Decides whether the tone idea matters at all.

## Next step options

- Short spec in the repo, or
- Rough browser prototype: record → Ctrl+E markers → snap-to-silence → export trimmed WAVs.
