/*
 * settings.js: settings shared by content.js and the popup (chrome.storage.local keys).
 * Exposed as globalThis.YTDubSettings.
 */
(function (root) {
  "use strict";

  const DEFAULTS = {
    enabledVideo: null,        // videoId dub is switched on for; another video = off

    voice: null,               // null = server's default voice
    baseRate: 1.0,             // normal reading speed
    maxRate: 1.5,              // max speed when sentences must catch up / fit their time
    lookahead: 30,             // seconds of sentences to preload
    server: "http://127.0.0.1:8000",
  };

  const RANGES = {
    baseRate: { min: 0.8, max: 1.5, step: 0.05 },
    maxRate: { min: 1.0, max: 2.0, step: 0.05 },
    lookahead: { min: 10, max: 120, step: 1 },
  };

  /** Clamp a numeric setting into its range; falls back to the default if not a number. */
  function sanitize(key, value) {
    const r = RANGES[key];
    if (!r) return value;
    const n = Number(value);
    if (!isFinite(n)) return DEFAULTS[key];
    return Math.min(r.max, Math.max(r.min, n));
  }

  // A single sentence too long for its own time may briefly go above maxRate, by at most
  // BURST_EXTRA and never above BURST_CAP (unless maxRate itself is higher), instead of being skipped.
  const BURST_EXTRA = 0.3;
  const BURST_CAP = 1.8;

  /**
   * Effective speed range for a sentence: base = baseRate, max = max(baseRate, maxRate),
   * burst = speed allowed for one sentence that does not fit even at max.
   */
  function rateRange(s) {
    const base = sanitize("baseRate", s.baseRate);
    const max = Math.max(base, sanitize("maxRate", s.maxRate));
    return { base, max, burst: Math.max(max, Math.min(BURST_CAP, max + BURST_EXTRA)) };
  }

  root.YTDubSettings = { DEFAULTS, RANGES, sanitize, rateRange };
})(typeof globalThis !== "undefined" ? globalThis : this);
