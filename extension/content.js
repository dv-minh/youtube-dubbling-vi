/*
 * content.js (isolated world): track management, preloading, scheduling and playback.
 *   - tracks: caption responses from inject.js -> parse + segment Vietnamese tracks (by videoId)
 *   - preload: sentences within the lookahead window, nearest first, CONCURRENCY at a time,
 *     also while the video is paused; LRU audio cache
 *   - schedule (REQUIREMENTS.md 7.5): catch up or skip, never pause / slow the video;
 *     speech speed between the base reading speed and the max speed (popup)
 *   - original audio is muted while dubbing (replaces the "ducking" of 7.7, at the user's request)
 *   - ads: dub stops while an ad plays and resumes at the right sentence afterwards
 *   - dub is switched on per video (settings.enabledVideo); moving to another video turns it off
 * All server calls go through background.js.
 */
(function () {
  "use strict";
  const Core = globalThis.YTDubCore;
  const TAG = "[YTDub]";
  const log = (...a) => console.log(TAG, ...a);

  // ── Tuning ──────────────────────────────────────────────────────────────────
  const TICK_MS = 50;              // main loop (also driven by the video's timeupdate)
  const CONCURRENCY = 1;           // TTS requests at a time (CPU server)
  const MAX_RETRIES = 2;           // failed sentence: retried this many times, then given up
  const CACHE_MAX = 300;           // audio entries kept (LRU), ~100 KB per second of speech
  const KEEP_ON_VOICE_CHANGE = 3;  // voice change: next N prepared sentences keep the old voice
  // Sentence and sync constants (MAX_GAP, MAX_DUR, MAX_CHARS, EARLY_START, MAX_LAG...) live in core.js.

  // ── Settings (chrome.storage.local, see settings.js) ───────────────────────
  const { DEFAULTS, rateRange } = globalThis.YTDubSettings;
  const settings = Object.assign({}, DEFAULTS);
  let lastError = null;

  chrome.storage.local.get(DEFAULTS, (s) => {
    Object.assign(settings, s);
    log("Cài đặt:", { ...settings });
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || dead) return;
    const oldBase = rateRange(settings).base;
    for (const [k, v] of Object.entries(changes)) {
      if (k in DEFAULTS) settings[k] = v.newValue === undefined ? DEFAULTS[k] : v.newValue;
    }
    if ("voice" in changes) onVoiceChange(changes.voice.oldValue == null ? null : changes.voice.oldValue);
    if ("enabledVideo" in changes) {
      const on = isEnabled();
      log(on ? `Bật lồng tiếng cho video ${currentVideoId()}.` : "Tắt lồng tiếng.");
      stopAudio();
      if (on) played = skipped = 0;
      cursor = null;
      lastError = null;
      muteState.userOverride = false;
      updateMute();
    }
    // Base speed applies at once to the sentence being read; max speed from the next sentence.
    if ("baseRate" in changes && current) {
      current.speechRate *= rateRange(settings).base / oldBase;
      applyAudioParams(current);
    }
  });

  // ── Tracks ──────────────────────────────────────────────────────────────────
  // Vietnamese tracks by videoId. Kept even if the user later turns CC off or switches language.
  const tracks = new Map();
  const lastLang = new Map();     // videoId -> last caption language seen

  function currentVideoId() {
    if (location.pathname !== "/watch") return null;
    return new URLSearchParams(location.search).get("v");
  }

  /** Dub is on only for the video it was switched on for (popup). Another video = off. */
  function isEnabled() {
    const vid = currentVideoId();
    return !!(vid && settings.enabledVideo === vid);
  }

  function onTimedText(url, body) {
    let track;
    try {
      track = Core.parseTrack(url, body);
    } catch (e) {
      log("Không parse được phụ đề:", e, { url, head: body.slice(0, 300) });
      return;
    }
    const vid = track.videoId || currentVideoId();
    if (!vid) return;
    lastLang.set(vid, track.lang);
    log(`Bắt được track: video=${vid} lang=${track.lang} cues=${track.cues.length}`);
    if (!Core.isVietnamese(track.lang)) {
      if (!tracks.has(vid)) log("Chưa có phụ đề tiếng Việt. Bật CC → ⚙ → Phụ đề → Tự động dịch → Tiếng Việt");
      return;
    }
    const segs = Core.segment(track.cues);
    tracks.set(vid, { lang: track.lang, segs });
    log(`Đã có phụ đề tiếng Việt: ${segs.length} câu.`);
    if (vid === currentVideoId()) {
      stopAudio();
      cursor = null;
    }
  }

  window.addEventListener("message", (event) => {
    if (dead || event.source !== window) return;
    const data = event.data;
    if (!data || data.__ytdubvi !== "timedtext") return;
    if (typeof data.url !== "string" || typeof data.body !== "string") return;
    onTimedText(data.url, data.body);
  });

  // ── Audio cache (LRU) ───────────────────────────────────────────────────────
  // key "voice|text" -> { blob, blobUrl, mime, dur }. Map keeps insertion order: oldest first.
  const audioCache = new Map();
  const inflight = new Set();      // keys being fetched
  const failures = new Map();      // key -> failed attempts

  const keyOf = (text, voice = settings.voice) => `${voice || ""}|${text}`;

  function cacheGet(key) {
    const e = audioCache.get(key);
    if (e) {                       // mark as recently used
      audioCache.delete(key);
      audioCache.set(key, e);
    }
    return e;
  }

  function cachePut(key, entry) {
    audioCache.set(key, entry);
    for (const [k, e] of audioCache) {
      if (audioCache.size <= CACHE_MAX) break;
      if (current && current.entry === e) continue; // never drop the audio being played
      audioCache.delete(k);
      URL.revokeObjectURL(e.blobUrl);
    }
  }

  // Voice change: the next KEEP_ON_VOICE_CHANGE sentences that are already prepared (or being
  // prepared) keep their old-voice audio, which leaves the server time to generate the following
  // ones in the new voice. Sentences further ahead are generated again in the new voice.
  // text -> cache key of the old-voice audio.
  let keptOnVoiceChange = new Map();

  function onVoiceChange(oldVoice) {
    const kept = new Map();
    const vid = currentVideoId();
    const track = vid && tracks.get(vid);
    const video = getVideo();
    if (track && video) {
      const upcoming = Core.preloadOrder(track.segs, video.currentTime, lookaheadSec());
      for (const seg of upcoming.slice(0, KEEP_ON_VOICE_CHANGE)) {
        const oldKey = keptOnVoiceChange.get(seg.text) || keyOf(seg.text, oldVoice);
        if (!audioCache.has(oldKey) && !inflight.has(oldKey)) break; // gap: new voice from here
        kept.set(seg.text, oldKey);
      }
    }
    keptOnVoiceChange = kept;
    log(`Đổi giọng: giữ ${kept.size} câu đã chuẩn bị bằng giọng cũ, các câu sau dùng giọng mới.`);
  }

  /** Audio for a sentence: current voice first, else old-voice audio kept on a voice change. */
  function entryFor(text, touch = true) {
    const get = touch ? cacheGet : (k) => audioCache.get(k);
    const e = get(keyOf(text));
    if (e) return e;
    const old = keptOnVoiceChange.get(text);
    return old ? get(old) : undefined;
  }

  /** True if audio exists or is being fetched (in any voice we would use). */
  function preparedOrPending(text) {
    const key = keyOf(text);
    if (audioCache.has(key) || inflight.has(key)) return true;
    const old = keptOnVoiceChange.get(text);
    if (old && (audioCache.has(old) || inflight.has(old))) return true;
    if (old) keptOnVoiceChange.delete(text); // old-voice request failed: use the new voice
    return false;
  }

  // Seconds of speech per character, measured on the audio received so far (speed 1). Used to
  // estimate sentences ahead that have no audio yet when planning the speed of the current one.
  const speechStats = { sec: 0, chars: 0 };
  function secPerChar() {
    return speechStats.chars >= 200 ? speechStats.sec / speechStats.chars : Core.CONFIG.secPerChar;
  }

  function lookaheadSec() {
    return Number(settings.lookahead) || DEFAULTS.lookahead;
  }

  /**
   * Preload sentences in [now, now + lookahead), nearest first (the sentence that is due now
   * comes first), CONCURRENCY requests at a time. After a seek the window simply moves; audio
   * already in the cache is reused.
   */
  function prefetch(segs, now) {
    if (inflight.size >= CONCURRENCY) return;
    // At most half the cache per window, so preloading can never evict audio it still needs.
    for (const seg of Core.preloadOrder(segs, now, lookaheadSec()).slice(0, CACHE_MAX / 2)) {
      if (preparedOrPending(seg.text)) continue;
      if ((failures.get(keyOf(seg.text)) || 0) > MAX_RETRIES) continue;
      fetchAudio(seg);
      if (inflight.size >= CONCURRENCY) return;
    }
  }

  function b64ToBlob(b64, mime) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  function fetchAudio(seg) {
    const key = keyOf(seg.text);
    if (audioCache.has(key) || inflight.has(key)) return;
    if (!contextAlive()) return shutdown();
    inflight.add(key);
    const t0 = performance.now();
    try {
      chrome.runtime.sendMessage(
        { type: "tts", server: settings.server, text: seg.text, voice: settings.voice },
        onTtsResponse
      );
    } catch (_) {
      inflight.delete(key);
      shutdown(); // extension reloaded between the check and the call
    }

    function onTtsResponse(res) {
      inflight.delete(key);
      if (dead) return;
      const err = chrome.runtime.lastError ? chrome.runtime.lastError.message : res && !res.ok ? res.error : !res ? "không có phản hồi" : null;
      if (err) {
        const n = (failures.get(key) || 0) + 1;
        failures.set(key, n);
        lastError = err;
        log(`Lỗi tải audio câu #${seg.id} (lần ${n}):`, err, n > MAX_RETRIES ? "→ bỏ câu này." : "→ sẽ thử lại.");
        return;
      }
      failures.delete(key);
      lastError = null;                     // server works again
      const blob = b64ToBlob(res.b64, res.mime);
      cachePut(key, { blob, blobUrl: URL.createObjectURL(blob), mime: res.mime, dur: res.dur || 0 });
      if (res.dur > 0) {
        speechStats.sec += res.dur;
        speechStats.chars += seg.text.length;
      }
      console.debug(TAG, `Audio câu #${seg.id}: ${res.dur}s, server cache ${res.cache}, ${Math.round(performance.now() - t0)} ms`);
    }
  }

  // ── Playback ────────────────────────────────────────────────────────────────
  let useDataUrl = false;          // flips to true if CSP blocks blob: media
  let current = null;              // { audio, seg, entry, speechRate }
  let cursor = null;               // index of the next sentence to play (null = recompute)
  let played = 0, skipped = 0;

  function stopAudio() {
    if (!current) return;
    const a = current.audio;
    current = null;
    try {
      a.pause();
      a.removeAttribute("src");
      a.load();
    } catch (_) {}
  }

  /** Actual playback speed = sentence speech rate × video speed (7.5 #4). */
  function applyAudioParams(cur) {
    const video = getVideo();
    const rate = Math.min(16, cur.speechRate * ((video && video.playbackRate) || 1));
    cur.audio.defaultPlaybackRate = rate;   // load() resets playbackRate to this
    cur.audio.playbackRate = rate;
    cur.audio.volume = 1;
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  async function playSeg(seg, entry, speechRate, reason, late) {
    const audio = new Audio();
    const me = { audio, seg, entry, speechRate };
    current = me;
    audio.preservesPitch = true;
    audio.src = useDataUrl ? await blobToDataUrl(entry.blob) : entry.blobUrl;
    if (current !== me) return;            // stopped (seek, pause of dub...) while converting
    applyAudioParams(me);

    audio.addEventListener("ended", () => { if (current === me) current = null; });
    audio.addEventListener("error", () => {
      if (current !== me) return;
      current = null;
      const code = audio.error && audio.error.code;
      if (!useDataUrl) {
        useDataUrl = true;
        log(`Không phát được audio blob: (MediaError ${code}). Có thể CSP chặn → chuyển sang data URL.`);
        const video = getVideo();
        if (video && video.currentTime < seg.slotEnd) playSeg(seg, entry, speechRate, reason, late);
      } else {
        lastError = `Không phát được audio (MediaError ${code})`;
        log(lastError);
      }
    });

    try {
      await audio.play();
      if (current !== me) return;
      played++;
      log(`▶ #${seg.id} ${reason}, trễ ${late.toFixed(2)}s, tốc độ ${speechRate.toFixed(2)}x, ` +
          `dài ${entry.dur.toFixed(2)}s / slot ${(seg.slotEnd - seg.start).toFixed(2)}s: ${seg.text}`);
    } catch (e) {
      if (current === me) current = null;
      if (e && e.name === "NotAllowedError") {
        lastError = "Hãy click vào trang để cho phép phát âm thanh";
        log("Trình duyệt chặn tự phát âm thanh. " + lastError);
      } else if (e && e.name !== "AbortError") {
        lastError = "Không phát được audio: " + e;
        log("audio.play() lỗi:", e);
      }
    }
  }

  // ── Main loop ───────────────────────────────────────────────────────────────
  function getVideo() {
    return document.querySelector("#movie_player video.html5-main-video") || document.querySelector("video");
  }

  function isAdShowing() {
    const p = document.getElementById("movie_player");
    return !!(p && p.classList.contains("ad-showing"));
  }

  let inAd = false;

  function tick() {
    if (dead) return;
    if (!contextAlive()) return shutdown();
    updateMute();
    if (!isEnabled()) return;
    const vid = currentVideoId();
    const track = vid && tracks.get(vid);
    const video = getVideo();
    if (!track || !video) return;

    // Ads: the <video> element plays the ad, so its currentTime is not the video's time.
    if (isAdShowing()) {
      if (!inAd) {
        inAd = true;
        stopAudio();
        log("Quảng cáo: tạm dừng lồng tiếng.");
      }
      return;
    }
    if (inAd) {
      inAd = false;
      cursor = null;
      log("Hết quảng cáo: tiếp tục lồng tiếng.");
    }

    const segs = track.segs;
    const now = video.currentTime;
    prefetch(segs, now);                    // keeps preparing while the video is paused
    if (video.paused || video.seeking) return;

    if (cursor === null) cursor = Core.findCursor(segs, now);
    if (current) return;                    // 7.5 #1: previous sentence still speaking (overflow)

    const { base, max, burst } = rateRange(settings);
    // plan() works in "speed relative to the base speed": durations at base speed, and the
    // max / burst speeds expressed as multiples of the base speed. Real rate = base × rate.
    const durOf = (s) => {
      const e = entryFor(s.text, false);
      return e ? e.dur / base : null;
    };
    const planOpts = { secPerChar: secPerChar() / base };
    while (cursor < segs.length) {
      const seg = segs[cursor];
      const entry = entryFor(seg.text, false);
      const d = Core.plan(segs, cursor, now, durOf, max / base, burst / base, planOpts);
      if (d.action === "wait") return;
      cursor++;
      if (d.action === "skip") {
        skipped++;
        log(`⏭ Bỏ #${seg.id} (${d.reason === "not-ready" ? "chưa có audio" : "trễ quá, không đuổi kịp"}). ` +
            `Đã đọc ${played}, bỏ ${skipped}.`);
        continue;                           // look at the next sentence in the same tick
      }
      entryFor(seg.text);                   // mark as recently used
      playSeg(seg, entry, base * d.rate, d.reason, now - seg.start);
      return;
    }
  }

  // ── Original audio: muted while dubbing ─────────────────────────────────────
  // While dub is on and the current video has a Vietnamese track (and no ad is showing),
  // the original audio is muted; it is restored when dub is turned off, the video changes,
  // an ad plays, or the user unmutes the video themselves (respected until dub is toggled
  // or the video changes).
  const muteState = { video: null, prevMuted: false, userOverride: false };

  function wantMute(video) {
    const vid = currentVideoId();
    return !!(isEnabled() && video && vid && tracks.has(vid) && !isAdShowing() && !muteState.userOverride);
  }

  function updateMute() {
    const video = getVideo();
    if (muteState.video && muteState.video !== video) releaseMute(); // <video> replaced
    if (!wantMute(video)) {
      releaseMute();
      return;
    }
    if (!muteState.video) {
      muteState.video = video;
      muteState.prevMuted = video.muted;
      log("Tắt tiếng gốc.");
    }
    if (!video.muted) video.muted = true;
  }

  function releaseMute() {
    const v = muteState.video;
    if (!v) return;
    muteState.video = null;                    // clear first so onVolumeChange ignores our unmute
    if (!muteState.prevMuted && v.muted) {
      v.muted = false;
      log("Bật lại tiếng gốc.");
    }
  }

  function onVolumeChange(e) {
    // Unmuted while we hold the mute: the user did it, respect that.
    if (muteState.video && e.target === muteState.video && !muteState.video.muted) {
      muteState.video = null;
      muteState.userOverride = true;
      log("Bạn đã tự bật tiếng gốc, giữ nguyên cho tới khi bật lại dub hoặc chuyển video.");
    }
  }

  // ── Video events ────────────────────────────────────────────────────────────
  let boundVideo = null;
  const onSeeking = () => stopAudio();                     // never read an old sentence
  const onSeeked = () => { cursor = null; };               // recompute from the new position
  const onPause = () => { if (current) current.audio.pause(); };
  const onPlay = () => { if (current && !isAdShowing()) current.audio.play().catch(() => {}); };
  const onRateChange = () => { if (current) applyAudioParams(current); };

  const VIDEO_HANDLERS = [
    ["seeking", onSeeking], ["seeked", onSeeked], ["pause", onPause], ["play", onPlay],
    ["ratechange", onRateChange], ["volumechange", onVolumeChange], ["timeupdate", tick],
  ];

  function bindVideo() {
    const v = getVideo();
    if (v === boundVideo) return;
    if (boundVideo) for (const [ev, fn] of VIDEO_HANDLERS) boundVideo.removeEventListener(ev, fn);
    boundVideo = v;
    stopAudio();
    cursor = null;
    if (v) for (const [ev, fn] of VIDEO_HANDLERS) v.addEventListener(ev, fn);
  }

  // ── Status for the popup ────────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== "status") return false;
    const vid = currentVideoId();
    const track = vid && tracks.get(vid);
    const video = getVideo();
    let buffer = { ready: 0, total: 0 };
    if (track && video && !inAd) {
      const win = Core.preloadOrder(track.segs, video.currentTime, lookaheadSec());
      buffer = { ready: win.filter((s) => entryFor(s.text, false)).length, total: win.length };
    }
    sendResponse({
      isWatch: !!vid,
      videoId: vid,
      enabled: isEnabled(),
      hasTrack: !!track,
      segCount: track ? track.segs.length : 0,
      lastLang: vid ? lastLang.get(vid) || null : null,
      inAd,
      buffer,
      played,
      skipped,
      lastError,
    });
    return false;
  });

  // ── SPA navigation ──────────────────────────────────────────────────────────
  let lastVid = null;
  function checkVideoChange() {
    if (dead) return;
    if (!contextAlive()) return shutdown();
    bindVideo();
    const vid = currentVideoId();
    if (vid === lastVid) return;
    const prevVid = lastVid;
    lastVid = vid;
    // Leaving the video dub was on for: switch it off, so the next video starts clean and
    // the user turns dub on again for it (its sentences are prepared from that moment).
    if (prevVid && settings.enabledVideo === prevVid) {
      settings.enabledVideo = null;
      chrome.storage.local.set({ enabledVideo: null });
      log(`Đã chuyển video: tắt lồng tiếng. Bật lại trong popup cho video mới.`);
    }
    stopAudio();
    releaseMute();
    muteState.userOverride = false;
    keptOnVoiceChange = new Map();
    cursor = null;
    inAd = false;
    played = skipped = 0;
    lastError = null;
    if (vid) log(`Video hiện tại: ${vid}. ` + (tracks.has(vid) ? `Có ${tracks.get(vid).segs.length} câu tiếng Việt.` : "Chưa có phụ đề tiếng Việt."));
  }
  document.addEventListener("yt-navigate-finish", checkVideoChange);
  const timers = [setInterval(checkVideoChange, 1000), setInterval(tick, TICK_MS)];

  // ── Extension reloaded / updated ────────────────────────────────────────────
  // Chrome does not inject the new content script into open tabs, and this old copy loses
  // access to chrome.* ("Extension context invalidated"). Stop cleanly: no more timers,
  // no audio, and give the original sound back.
  let dead = false;

  function contextAlive() {
    try {
      return !!(chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  function shutdown() {
    if (dead) return;
    dead = true;
    for (const t of timers) clearInterval(t);
    document.removeEventListener("yt-navigate-finish", checkVideoChange);
    if (boundVideo) for (const [ev, fn] of VIDEO_HANDLERS) boundVideo.removeEventListener(ev, fn);
    try { stopAudio(); } catch (_) {}
    try { releaseMute(); } catch (_) {}
    for (const e of audioCache.values()) URL.revokeObjectURL(e.blobUrl);
    audioCache.clear();
    console.warn(TAG, "Extension vừa được tải lại hoặc cập nhật. Hãy tải lại trang (F5) để tiếp tục lồng tiếng.");
  }

  log("Content script đã chạy.");
})();
