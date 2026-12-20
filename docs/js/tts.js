/**
 * tts.js — HTTP client for the local TTS companion (see companion/).
 *
 * The companion runs on the user's own PC and is reached over localhost, so
 * nothing here ever leaves the machine. Errors are turned into readable
 * messages because they surface straight into the panel's status line.
 */

async function readError(res) {
  const body = await res.json().catch(() => null);
  const detail = body?.detail;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) return detail.map((d) => d.msg).join("; ");
  return `Companion responded ${res.status}`;
}

function base(url) {
  return url.replace(/\/+$/, "");
}

export async function checkCompanion(url) {
  let res;
  try {
    res = await fetch(`${base(url)}/health`);
  } catch {
    throw new Error("Can't reach the companion. Is the Docker container running on this PC?");
  }
  if (!res.ok) throw new Error(await readError(res));
  return res.json();
}

export async function uploadReference(url, wavBlob) {
  const form = new FormData();
  form.append("file", wavBlob, "reference.wav");
  const res = await fetch(`${base(url)}/voice`, { method: "POST", body: form });
  if (!res.ok) throw new Error(await readError(res));
  return res.json();
}

/** @returns {Promise<Blob>} WAV audio for one line. */
export async function synthesize(url, text, voiceId, { signal } = {}) {
  const res = await fetch(`${base(url)}/synthesize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, voice_id: voiceId }),
    signal,
  });
  if (!res.ok) throw new Error(await readError(res));
  return res.blob();
}
