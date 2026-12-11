/*
 * background.js (service worker): the only place that talks to the local TTS server.
 * Content scripts on https://www.youtube.com would hit CORS / Local Network Access rules
 * when calling http://127.0.0.1, so they (and the popup) send messages here instead.
 *
 * Messages:
 *   { type: "tts", server, text, voice } -> { ok: true, b64, mime, dur, cache } | { ok: false, error }
 *   { type: "health", server }           -> { ok: true, data } | { ok: false, error }
 *   { type: "voices", server }           -> { ok: true, data } | { ok: false, error }
 */
"use strict";

const DEFAULT_SERVER = "http://127.0.0.1:8000";
const TTS_TIMEOUT_MS = 60000;
const INFO_TIMEOUT_MS = 4000;

function baseUrl(server) {
  return String(server || DEFAULT_SERVER).trim().replace(/\/+$/, "") || DEFAULT_SERVER;
}

/** ArrayBuffer -> base64, in chunks to avoid "Maximum call stack size exceeded". */
function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const CHUNK = 0x8000;
  let bin = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

async function request(server, path, init, timeoutMs) {
  let res;
  try {
    res = await fetch(baseUrl(server) + path, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    if (e && (e.name === "TimeoutError" || e.name === "AbortError")) {
      throw new Error(`Server không phản hồi sau ${Math.round(timeoutMs / 1000)} s`);
    }
    throw new Error("Không kết nối được server (đã chạy start-server.bat chưa?)");
  }
  if (!res.ok) {
    let detail = "";
    try {
      detail = (await res.json()).detail || "";
    } catch (_) {}
    const err = new Error(`Server trả lỗi ${res.status}${detail ? ": " + detail : ""}`);
    err.status = res.status;
    throw err;
  }
  return res;
}

async function handleTts(msg) {
  const res = await request(msg.server, "/tts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: String(msg.text || ""), voice: msg.voice || null }),
  }, TTS_TIMEOUT_MS);
  const buf = await res.arrayBuffer();
  const dur = parseFloat(res.headers.get("X-Duration"));
  return {
    ok: true,
    b64: toBase64(buf),
    mime: (res.headers.get("Content-Type") || "audio/wav").split(";")[0],
    dur: isFinite(dur) ? dur : null,
    cache: res.headers.get("X-Cache") || null,
  };
}

async function handleJson(msg, path) {
  const res = await request(msg.server, path, { method: "GET" }, INFO_TIMEOUT_MS);
  return { ok: true, data: await res.json() };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return false;
  let job;
  switch (msg.type) {
    case "tts": job = handleTts(msg); break;
    case "health": job = handleJson(msg, "/health"); break;
    case "voices": job = handleJson(msg, "/voices"); break;
    default: return false;
  }
  job.then(sendResponse, (e) => sendResponse({ ok: false, error: String((e && e.message) || e), status: e && e.status }));
  return true; // keep sendResponse open for the async reply
});
