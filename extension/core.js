/*
 * core.js: pure functions (no DOM access, no chrome.* APIs), testable with Node.
 *   - parseTrack: YouTube /api/timedtext response (json3, srv3, legacy XML) -> cues
 *   - cleanText:  strip caption noise ([Music], ♪, >>, speaker dashes, HTML entities)
 *   - segment:    merge cues into sentences with time slots
 *   - plan:       wait / play (at what rate) / skip for a sentence that is due, planning the
 *                 next few sentences together so long sentences borrow time from neighbours
 * Exposed as globalThis.YTDubCore, and module.exports under Node.
 */
(function (root) {
  "use strict";

  // ── Tuning constants (seconds / characters) ────────────────────────────────
  const CONFIG = {
    MAX_GAP: 0.35,            // max silence between cues merged into one sentence
    MAX_DUR: 8,               // max duration of a merged sentence
    MAX_CHARS: 200,           // max length of a merged sentence
    LAST_SLOT_EXTRA: 2,       // last sentence: slotEnd = end + this
    ON_TIME_TOLERANCE: 0.15,  // "on time" if started at most this late (log reason only)
    // Sync planning (plan): the next sentences are fitted together, not one slot at a time.
    EARLY_START: 0.3,         // a sentence that needs speeding up may start this much early
    MAX_LAG: 0.8,             // a sentence may end this much after its slot (target)
    SKIP_LAG: 2.0,            // skip if, even at the burst speed, it ends later than this
    HORIZON_SEGS: 6,          // sentences planned together (the current one included)
    HORIZON_SEC: 15,          // ... that start within this many seconds of the current one
    secPerChar: 0.065,        // speech length estimate for sentences without audio yet
    RATE_CEIL: 8,             // search limit for the needed speed
  };

  // Float slack for threshold comparisons (1.35 - 1 = 0.35000000000000009).
  const EPS = 1e-6;

  // ── Helpers ────────────────────────────────────────────────────────────────
  function clamp(x, lo, hi) {
    return Math.min(hi, Math.max(lo, x));
  }

  const NAMED_ENTITIES = {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
    hellip: "…", ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
  };

  function decodeEntities(s) {
    return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === "#") {
        const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        try { return String.fromCodePoint(code); } catch (_) { return m; }
      }
      const v = NAMED_ENTITIES[e.toLowerCase()];
      return v === undefined ? m : v;
    });
  }

  // ── Track parsing ──────────────────────────────────────────────────────────

  /** Video id and caption language from a timedtext URL. lang = tlang (auto-translate) if present. */
  function parseTrackUrl(url) {
    let params;
    try {
      params = new URL(url, "https://www.youtube.com").searchParams;
    } catch (_) {
      return { videoId: null, lang: null };
    }
    return {
      videoId: params.get("v") || null,
      lang: params.get("tlang") || params.get("lang") || null,
    };
  }

  function parseJson3(body) {
    const data = JSON.parse(body);
    const cues = [];
    for (const ev of data.events || []) {
      if (!Array.isArray(ev.segs) || ev.tStartMs == null) continue;
      const text = ev.segs.map((s) => s.utf8 || "").join("");
      if (!text.trim()) continue; // no text or only "\n" (ASR line-append events)
      const start = ev.tStartMs / 1000;
      cues.push({ start, end: start + (ev.dDurationMs || 0) / 1000, text });
    }
    return cues;
  }

  function attr(attrs, name) {
    const m = new RegExp("\\b" + name + "\\s*=\\s*(\"([^\"]*)\"|'([^']*)')").exec(attrs);
    return m ? (m[2] !== undefined ? m[2] : m[3]) : null;
  }

  /**
   * Regex XML parsing (works in Node). Inner tags are dropped, <br> becomes a newline, and
   * entities are decoded once, like DOMParser's textContent, so both paths give the same text
   * (legacy XML is double-encoded, e.g. "&amp;#39;"; cleanText decodes the second level).
   */
  function parseXmlRegex(body) {
    const cues = [];
    const inner = (s) => decodeEntities(s.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, ""));
    let m;
    const reP = /<p\b([^>]*?)(?:\/>|>([\s\S]*?)<\/p>)/g;           // srv3: t, d in ms
    while ((m = reP.exec(body))) {
      const t = attr(m[1], "t");
      if (t == null || m[2] === undefined) continue;
      const start = Number(t) / 1000;
      cues.push({ start, end: start + Number(attr(m[1], "d") || 0) / 1000, text: inner(m[2]) });
    }
    if (cues.length) return cues;
    const reText = /<text\b([^>]*?)(?:\/>|>([\s\S]*?)<\/text>)/g;  // legacy: start, dur in s
    while ((m = reText.exec(body))) {
      const s = attr(m[1], "start");
      if (s == null || m[2] === undefined) continue;
      const start = Number(s);
      cues.push({ start, end: start + Number(attr(m[1], "dur") || 0), text: inner(m[2]) });
    }
    return cues;
  }

  /** XML parsing with a DOMParser (browser). Entities come back already decoded. */
  function parseXmlDom(body, DomParserCtor) {
    const doc = new DomParserCtor().parseFromString(body, "text/xml");
    if (doc.getElementsByTagName("parsererror").length) return parseXmlRegex(body);
    const textOf = (el) => {
      let out = "";
      for (const n of el.childNodes) {
        if (n.nodeType === 3) out += n.nodeValue;                       // text
        else if (n.nodeType === 1) out += n.nodeName.toLowerCase() === "br" ? "\n" : textOf(n);
      }
      return out;
    };
    const cues = [];
    for (const p of doc.getElementsByTagName("p")) {
      const t = p.getAttribute("t");
      if (t == null) continue;
      const start = Number(t) / 1000;
      cues.push({ start, end: start + Number(p.getAttribute("d") || 0) / 1000, text: textOf(p) });
    }
    if (cues.length) return cues;
    for (const el of doc.getElementsByTagName("text")) {
      const s = el.getAttribute("start");
      if (s == null) continue;
      const start = Number(s);
      cues.push({ start, end: start + Number(el.getAttribute("dur") || 0), text: textOf(el) });
    }
    return cues;
  }

  /**
   * parseTrack(url, body, opts?) -> { videoId, lang, cues: [{start, end, text}] }
   * Cue text is cleaned (cleanText); cues empty after cleaning are dropped. Times in seconds.
   * opts.DOMParser: parser constructor to use for XML; defaults to the global one if present,
   * otherwise a regex parser (Node).
   */
  function parseTrack(url, body, opts) {
    const { videoId, lang } = parseTrackUrl(url);
    const text = String(body || "").replace(/^\uFEFF/, "").trim();
    let raw = [];
    if (text.startsWith("{")) {
      raw = parseJson3(text);
    } else if (text.startsWith("<")) {
      const Ctor = (opts && opts.DOMParser) || (typeof DOMParser !== "undefined" ? DOMParser : null);
      raw = Ctor ? parseXmlDom(text, Ctor) : parseXmlRegex(text);
    }
    const cues = [];
    for (const c of raw) {
      if (!isFinite(c.start) || !isFinite(c.end)) continue;
      const t = cleanText(c.text);
      if (t) cues.push({ start: c.start, end: Math.max(c.start, c.end), text: t });
    }
    return { videoId, lang, cues };
  }

  function isVietnamese(lang) {
    return typeof lang === "string" && /^vi/i.test(lang);
  }

  // ── Text cleanup ───────────────────────────────────────────────────────────
  function cleanText(text) {
    let s = decodeEntities(String(text == null ? "" : text));
    s = s
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*(?:>>|[-–—](?=\s))\s*/, ""))  // speaker markers at line start ("-5 độ" kept)
      .join(" ");
    s = s
      .replace(/\[[^\]]*\]/g, " ")   // [Âm nhạc], [Vỗ tay]
      .replace(/[♪♫♬♩]/g, " ")
      .replace(/>>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    s = s.replace(/^[-–—](?:\s+|$)/, "");  // a dash left at the start after removing a [tag]
    return s.trim();
  }

  // ── Sentence segmentation ──────────────────────────────────────────────────
  const SENTENCE_END = /[.?!…]["'”’»)\]]*$/;

  function endsSentence(text) {
    return SENTENCE_END.test(text);
  }

  /**
   * segment(cues, opts?) -> [{ id, start, end, slotEnd, text }]
   * Appends a cue to the current sentence when ALL hold: gap <= MAX_GAP (negative gap is fine),
   * current sentence not ended by . ? ! …, merged duration <= MAX_DUR, merged length <= MAX_CHARS.
   * slotEnd = start of the next sentence; last sentence: end + LAST_SLOT_EXTRA.
   */
  function segment(cues, opts) {
    const o = Object.assign({}, CONFIG, opts || {});
    const sorted = (cues || []).filter((c) => c && c.text).slice().sort((a, b) => a.start - b.start);
    const out = [];
    let cur = null;
    for (const c of sorted) {
      if (cur) {
        const end = Math.max(cur.end, c.end);
        if (
          c.start - cur.end <= o.MAX_GAP + EPS &&
          !endsSentence(cur.text) &&
          end - cur.start <= o.MAX_DUR + EPS &&
          cur.text.length + 1 + c.text.length <= o.MAX_CHARS
        ) {
          cur.end = end;
          cur.text += " " + c.text;
          continue;
        }
        out.push(cur);
      }
      cur = { start: c.start, end: c.end, text: c.text };
    }
    if (cur) out.push(cur);
    return out.map((s, i) => ({
      id: i,
      start: s.start,
      end: s.end,
      slotEnd: i + 1 < out.length ? out[i + 1].start : s.end + o.LAST_SLOT_EXTRA,
      text: s.text,
    }));
  }

  // ── Playback decision ──────────────────────────────────────────────────────

  /**
   * fits(segs, i, durs, t0, rate, o) -> true if sentences i .. i + durs.length - 1, read back to
   * back at `rate` with sentence i starting at t0 and every later one no earlier than
   * start - EARLY_START, all end by their slotEnd + MAX_LAG. durs: seconds at speed 1.
   */
  function fits(segs, i, durs, t0, rate, o) {
    let t = t0;
    for (let n = 0; n < durs.length; n++) {
      const seg = segs[i + n];
      if (n > 0) t = Math.max(t, seg.start - o.EARLY_START);
      t += durs[n] / rate;
      if (t > seg.slotEnd + o.MAX_LAG + EPS) return false;
    }
    return true;
  }

  /** Lowest speed (>= 1) at which fits() holds; Infinity if even RATE_CEIL is not enough. */
  function minRate(segs, i, durs, t0, o) {
    if (fits(segs, i, durs, t0, 1, o)) return 1;
    let lo = 1, hi = o.RATE_CEIL;
    if (!fits(segs, i, durs, t0, hi, o)) return Infinity;
    for (let n = 0; n < 40 && hi - lo > 1e-6; n++) {      // fits() is monotonic in the rate
      const mid = (lo + hi) / 2;
      if (fits(segs, i, durs, t0, mid, o)) hi = mid;
      else lo = mid;
    }
    return hi;
  }

  /**
   * plan(segs, i, now, durOf, maxRate, burstRate, opts?) -> { action, rate, reason }
   * Decides for the sentence at the cursor (index i) once nothing else is playing (content.js
   * handles "previous audio still playing -> wait"). Never pauses or slows the video.
   *
   * Instead of fitting each sentence into its own slot, it plans the next few sentences together
   * (HORIZON_SEGS / HORIZON_SEC): a sentence may start up to EARLY_START before its time (only
   * when it needs speeding up) and end up to MAX_LAG after its slot, and a long sentence ahead
   * makes the sentences before it speed up a little, so the extra time is spread instead of one
   * sentence overflowing and the next one being skipped.
   *   - rate = lowest speed at which the window fits, at most maxRate;
   *   - the sentence itself may go up to burstRate if it does not fit its own slot (+ MAX_LAG)
   *     even at maxRate;
   *   - skip only if, even at burstRate, it would end more than SKIP_LAG after its slot.
   * durOf(seg): seconds at speed 1, or null if its audio is not ready. Sentences ahead without
   * audio are estimated at opts.secPerChar seconds per character.
   *   action: "wait" | "play" | "skip"; rate: speech speed multiplier (before video.playbackRate)
   *   reason: "early" | "loading" | "not-ready" | "too-late" | "on-time" | "fit" | "burst" | "catch-up"
   */
  function plan(segs, i, now, durOf, maxRate, burstRate, opts) {
    const o = Object.assign({}, CONFIG, opts || {});
    const max = Math.max(1, Number(maxRate) || 1);
    const burst = Math.max(max, Number(burstRate) || max);
    const seg = segs[i];
    const own = durOf(seg);

    if (own == null) {
      if (now >= seg.slotEnd) return { action: "skip", rate: 1, reason: "not-ready" };
      return { action: "wait", rate: 1, reason: now < seg.start ? "early" : "loading" };
    }
    if (now < seg.start - o.EARLY_START - EPS) return { action: "wait", rate: 1, reason: "early" };

    const durs = [own];
    for (let j = i + 1; j < segs.length && durs.length < o.HORIZON_SEGS; j++) {
      if (segs[j].start >= seg.start + o.HORIZON_SEC) break;
      const d = durOf(segs[j]);
      durs.push(d != null ? d : segs[j].text.length * o.secPerChar);
    }

    const rateAt = (t0) => {
      const self = minRate(segs, i, [own], t0, o);
      const window = minRate(segs, i, durs, t0, o);
      return Math.max(Math.min(window, max), Math.min(self, burst));
    };

    // Before its time: start early only if waiting would force a speed-up.
    if (now < seg.start) {
      if (rateAt(seg.start) <= 1 + EPS) return { action: "wait", rate: 1, reason: "early" };
      return { action: "play", rate: rateAt(now), reason: "early-start" };
    }

    if (now + own / burst > seg.slotEnd + o.SKIP_LAG + EPS) {
      return { action: "skip", rate: 1, reason: "too-late" };
    }
    const rate = rateAt(now);
    const reason = now - seg.start > o.ON_TIME_TOLERANCE + EPS ? "catch-up"
      : rate > max + EPS ? "burst"
      : rate > 1 + EPS ? "fit"
      : "on-time";
    return { action: "play", rate, reason };
  }

  /** Index of the first sentence whose slot has not ended yet (segs.length if none). */
  function findCursor(segs, now) {
    let lo = 0, hi = segs.length;           // slotEnd is non-decreasing (sorted by start)
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (segs[mid].slotEnd > now) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  /**
   * Sentences to preload, nearest first: slotEnd > now and start < now + lookahead.
   * The sentence that is due now (or overdue) comes first.
   */
  function preloadOrder(segs, now, lookahead) {
    const out = [];
    for (let i = findCursor(segs, now); i < segs.length && segs[i].start < now + lookahead; i++) {
      out.push(segs[i]);
    }
    return out; // already ordered by start, i.e. nearest to now first
  }

  const api = {
    CONFIG,
    clamp,
    decodeEntities,
    parseTrackUrl,
    parseTrack,
    isVietnamese,
    cleanText,
    endsSentence,
    segment,
    plan,
    findCursor,
    preloadOrder,
  };

  root.YTDubCore = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
