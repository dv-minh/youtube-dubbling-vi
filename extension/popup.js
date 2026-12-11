/*
 * popup.js: settings (chrome.storage.local, applied live by content.js) and status.
 * Server calls go through background.js; tab status comes from content.js
 * via chrome.tabs.sendMessage({ type: "status" }).
 */
"use strict";

const { DEFAULTS, RANGES, sanitize } = globalThis.YTDubSettings;
const $ = (id) => document.getElementById(id);
const settings = Object.assign({}, DEFAULTS);

const fmt2 = (n) => Number(n).toFixed(2).replace(".", ","); // Vietnamese decimal comma, any browser locale
const FORMAT = {
  baseRate: (v) => fmt2(v) + "x",
  maxRate: (v) => fmt2(v) + "x",
};

function save(patch) {
  Object.assign(settings, patch);
  chrome.storage.local.set(patch);
}

function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (res) => {
      resolve(chrome.runtime.lastError ? { ok: false, error: chrome.runtime.lastError.message } : res || { ok: false });
    });
  });
}

// ── On/off ────────────────────────────────────────────────────────────────────
// Dub is switched on for one video (settings.enabledVideo = videoId of the active tab).
// Moving to another video turns it off (content.js), so it has to be switched on again.
const toggle = $("toggle");
let tabVideoId = null;   // video of the active tab, from content.js status; null = not a watch page

function renderToggle() {
  const on = !!tabVideoId && settings.enabledVideo === tabVideoId;
  toggle.disabled = !tabVideoId;
  toggle.setAttribute("aria-pressed", String(on));
  toggle.querySelector(".toggle-label").textContent = !tabVideoId
    ? "Mở một video YouTube để lồng tiếng"
    : on ? "Đang lồng tiếng video này · bấm để tắt" : "Bật lồng tiếng cho video này";
}
toggle.addEventListener("click", () => {
  if (!tabVideoId) return;
  save({ enabledVideo: settings.enabledVideo === tabVideoId ? null : tabVideoId });
  renderToggle();
  refreshTab();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && "enabledVideo" in changes) {
    settings.enabledVideo = changes.enabledVideo.newValue ?? null; // e.g. turned off by a video change
    renderToggle();
  }
});

// ── Sliders ───────────────────────────────────────────────────────────────────
for (const key of Object.keys(FORMAT)) {
  const input = $(key);
  const out = $(key + "Out");
  const r = RANGES[key];
  Object.assign(input, { min: r.min, max: r.max, step: r.step });
  input.addEventListener("input", () => {
    const v = sanitize(key, input.value);
    out.textContent = FORMAT[key](v);
    save({ [key]: v });
  });
}
function renderSliders() {
  for (const key of Object.keys(FORMAT)) {
    $(key).value = settings[key];
    $(key + "Out").textContent = FORMAT[key](settings[key]);
  }
}

// ── Advanced ──────────────────────────────────────────────────────────────────
const lookahead = $("lookahead");
Object.assign(lookahead, { min: RANGES.lookahead.min, max: RANGES.lookahead.max, step: 1 });
lookahead.addEventListener("change", () => {
  const v = Math.round(sanitize("lookahead", lookahead.value));
  lookahead.value = v;
  save({ lookahead: v });
});

const serverInput = $("server");
serverInput.addEventListener("change", () => {
  const v = serverInput.value.trim().replace(/\/+$/, "") || DEFAULTS.server;
  serverInput.value = v;
  save({ server: v });
  voicesLoaded = false;
  refreshServer();
});

// ── Voices ────────────────────────────────────────────────────────────────────
const voiceSelect = $("voice");
const previewBtn = $("preview");
let voicesLoaded = false;
let serverDefaultVoice = null;
let voiceInfo = new Map(); // id -> { name, meta[], featured }

/** "⭐ Adam bựa — Nam · Bắc · Phong cách tự nhiên" -> { name, meta: [...], featured } */
function parseLabel(id, label) {
  let s = String(label || id);
  const featured = s.startsWith("⭐");
  s = s.replace(/^⭐\s*/, "");
  const [name, rest] = s.split(/\s+—\s+/, 2);
  return { name: name || id, meta: rest ? rest.split(/\s*·\s*/) : [], featured };
}

function renderVoices(list, defaultId) {
  serverDefaultVoice = defaultId;
  voiceInfo = new Map(list.map((v) => [v.id, parseLabel(v.id, v.label)]));
  voiceSelect.textContent = "";

  const groups = [
    ["⭐ Nổi bật", (i) => i.featured],
    ["Giọng nữ", (i) => !i.featured && i.meta[0] === "Nữ"],
    ["Giọng nam", (i) => !i.featured && i.meta[0] === "Nam"],
    ["Khác", (i) => !i.featured && i.meta[0] !== "Nữ" && i.meta[0] !== "Nam"],
  ];
  for (const [title, pick] of groups) {
    const og = document.createElement("optgroup");
    og.label = title;
    for (const v of list) {
      const info = voiceInfo.get(v.id);
      if (!pick(info)) continue;
      const opt = document.createElement("option");
      opt.value = v.id;
      opt.textContent = info.name + (info.meta.length ? ` · ${info.meta.slice(0, 2).join(" · ")}` : "") +
        (v.id === defaultId ? " (mặc định)" : "");
      og.appendChild(opt);
    }
    if (og.children.length) voiceSelect.appendChild(og);
  }

  const selected = settings.voice && voiceInfo.has(settings.voice) ? settings.voice : defaultId;
  voiceSelect.value = selected;
  voiceSelect.disabled = false;
  previewBtn.disabled = false;
  renderVoiceMeta();
}

function renderVoiceMeta() {
  const box = $("voiceMeta");
  box.textContent = "";
  const info = voiceInfo.get(voiceSelect.value);
  if (!info) return;
  if (info.featured) addChip(box, "⭐ Nổi bật", "star");
  for (const m of info.meta) addChip(box, m);
}

function addChip(box, text, cls) {
  const c = document.createElement("span");
  c.className = "chip" + (cls ? " " + cls : "");
  c.textContent = text;
  box.appendChild(c);
}

voiceSelect.addEventListener("change", () => {
  // Store null when the server default is picked, so a different server default still applies.
  save({ voice: voiceSelect.value === serverDefaultVoice ? null : voiceSelect.value });
  renderVoiceMeta();
  stopPreview();
});

async function loadVoices() {
  const res = await send({ type: "voices", server: settings.server });
  if (res.ok && res.data && Array.isArray(res.data.voices) && res.data.voices.length) {
    voicesLoaded = true;
    renderVoices(res.data.voices, res.data.default);
    chrome.storage.local.set({ voicesCache: res.data });
  }
}

// ── Voice preview ─────────────────────────────────────────────────────────────
let previewAudio = null;
function stopPreview() {
  if (previewAudio) {
    previewAudio.pause();
    URL.revokeObjectURL(previewAudio.src);
    previewAudio = null;
  }
  previewBtn.classList.remove("playing", "loading");
}

previewBtn.addEventListener("click", async () => {
  if (previewAudio || previewBtn.classList.contains("loading")) {
    stopPreview();
    return;
  }
  const id = voiceSelect.value;
  const info = voiceInfo.get(id);
  previewBtn.classList.add("loading");
  const res = await send({
    type: "tts",
    server: settings.server,
    text: `Xin chào, tôi là ${info ? info.name : "giọng đọc"}. Đây là giọng đọc thử cho video YouTube.`,
    voice: id,
  });
  if (!previewBtn.classList.contains("loading") || voiceSelect.value !== id) return; // cancelled
  previewBtn.classList.remove("loading");
  if (!res.ok) {
    showError(res.error);
    return;
  }
  const bytes = Uint8Array.from(atob(res.b64), (c) => c.charCodeAt(0));
  const audio = new Audio(URL.createObjectURL(new Blob([bytes], { type: res.mime })));
  audio.preservesPitch = true;
  audio.defaultPlaybackRate = audio.playbackRate = settings.baseRate;
  audio.addEventListener("ended", stopPreview);
  previewAudio = audio;
  previewBtn.classList.add("playing");
  audio.play().catch((e) => { stopPreview(); showError(String(e)); });
});

// ── Status ────────────────────────────────────────────────────────────────────
function setStatus(prefix, level, html) {
  $(prefix + "Dot").className = "dot" + (level ? " " + level : "");
  const el = $(prefix + "Text");
  el.textContent = "";
  if (Array.isArray(html)) {
    el.append(html[0]);
    if (html[1]) {
      const s = document.createElement("small");
      s.textContent = html[1];
      el.append(s);
    }
  } else {
    el.textContent = html;
  }
}

let popupError = null;
function showError(msg) {
  popupError = msg;
  renderError(msg);
}
function renderError(msg) {
  $("errorRow").hidden = !msg;
  $("errorText").textContent = msg || "";
}

// /health is called once when the popup opens; it is retried only while the server is down
// or still loading the model.
const HEALTH_RETRY_MS = 3000;
let healthTimer = null;

async function refreshServer() {
  clearTimeout(healthTimer);
  const res = await send({ type: "health", server: settings.server });
  let ready = false;
  if (!res.ok) {
    setStatus("server", "err", ["Chưa chạy", "Chạy server\\start-server.bat"]);
    if (!voicesLoaded) showCachedVoices();
  } else if (res.data.error) {
    setStatus("server", "err", ["Lỗi tải model", res.data.error]);
  } else if (!res.data.ready) {
    setStatus("server", "warn", ["Đang tải model…", "Lần đầu có thể mất vài phút"]);
  } else {
    const h = res.data;
    ready = true;
    setStatus("server", "ok", ["Đã kết nối", `${h.mode} · ${h.precision} · ${h.sample_rate / 1000} kHz`]);
    if (!voicesLoaded) loadVoices();
  }
  if (!ready) healthTimer = setTimeout(refreshServer, HEALTH_RETRY_MS);
}

let cacheShown = false;
function showCachedVoices() {
  if (cacheShown) return;
  cacheShown = true;
  chrome.storage.local.get({ voicesCache: null }, ({ voicesCache }) => {
    if (voicesCache && !voicesLoaded) {
      renderVoices(voicesCache.voices, voicesCache.default);
      previewBtn.disabled = true; // server is down, cannot preview
    } else if (!voicesCache) {
      voiceSelect.innerHTML = "<option>Chưa kết nối server</option>";
    }
  });
}

function refreshTab() {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs && tabs[0];
    const notWatch = (noScript) => {
      setStatus("subs", "", noScript
        ? ["Đây không phải trang xem video YouTube", "Nếu đang mở YouTube: tải lại trang (F5) sau khi cài hoặc tải lại extension"]
        : "Đây không phải trang xem video YouTube");
      setStatus("buf", "", "–");
      setStatus("play", "", "–");
      renderError(popupError);
      tabVideoId = null;
      renderToggle();
    };
    if (!tab || tab.id == null) return notWatch();
    chrome.tabs.sendMessage(tab.id, { type: "status" }, (st) => {
      if (chrome.runtime.lastError || !st) return notWatch(true); // no content script answering
      if (!st.isWatch) return notWatch(false);
      tabVideoId = st.videoId;
      renderToggle();
      if (st.hasTrack) {
        setStatus("subs", "ok", `Đã có phụ đề tiếng Việt (${st.segCount} câu)`);
      } else {
        setStatus("subs", "warn", ["Chưa có phụ đề tiếng Việt", "Bật CC → ⚙ → Phụ đề → Tự động dịch → Tiếng Việt"]);
      }
      const b = st.buffer || { ready: 0, total: 0 };
      const active = st.enabled && st.hasTrack;
      if (!st.enabled) {
        setStatus("buf", "", "Lồng tiếng đang tắt");
      } else if (st.inAd) {
        setStatus("buf", "warn", ["Đang có quảng cáo", "Lồng tiếng tạm dừng, sẽ tiếp tục khi hết quảng cáo"]);
      } else if (!st.hasTrack) {
        setStatus("buf", "", "–");
      } else {
        setStatus("buf", b.total === 0 || b.ready === b.total ? "ok" : "warn",
          [`${b.ready}/${b.total} câu đã có giọng đọc`, `Trong ${settings.lookahead} giây tới của video`]);
      }
      setStatus("play", active ? (st.skipped > st.played ? "warn" : "ok") : "",
        `${st.played} câu · bỏ qua ${st.skipped} câu`);
      renderError(popupError || st.lastError);
    });
  });
}

// ── Init ──────────────────────────────────────────────────────────────────────
chrome.storage.local.remove("enabled"); // old global on/off switch (replaced by enabledVideo)
chrome.storage.local.get(DEFAULTS, (s) => {
  Object.assign(settings, s);
  renderToggle();
  renderSliders();
  lookahead.value = settings.lookahead;
  serverInput.value = settings.server;
  refreshServer();
  refreshTab();
  setInterval(refreshTab, 1000); // tab status: local messaging only, no server call
});
