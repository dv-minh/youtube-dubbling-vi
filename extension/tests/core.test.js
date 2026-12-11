// Run: node --test extension/tests
const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../core.js");

const { parseTrack, parseTrackUrl, isVietnamese, cleanText, segment, plan, findCursor, preloadOrder } = core;

const URL_TRANSLATED =
  "https://www.youtube.com/api/timedtext?v=abc123&ei=x&caps=asr&lang=en&fmt=json3&tlang=vi&xorb=2";
const URL_VI = "/api/timedtext?v=xyz789&lang=vi&fmt=srv3";

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);
const cue = (start, end, text) => ({ start, end, text });

// ── URL / language ──────────────────────────────────────────────────────────
test("parseTrackUrl: tlang wins over lang, relative URL ok", () => {
  assert.deepEqual(parseTrackUrl(URL_TRANSLATED), { videoId: "abc123", lang: "vi" });
  assert.deepEqual(parseTrackUrl(URL_VI), { videoId: "xyz789", lang: "vi" });
  assert.deepEqual(parseTrackUrl("/api/timedtext?v=q&lang=en"), { videoId: "q", lang: "en" });
});

test("isVietnamese", () => {
  assert.equal(isVietnamese("vi"), true);
  assert.equal(isVietnamese("vi-VN"), true);
  assert.equal(isVietnamese("en"), false);
  assert.equal(isVietnamese(null), false);
});

// ── parseTrack: json3 ───────────────────────────────────────────────────────
test("parseTrack json3: segs joined, empty/newline-only events skipped", () => {
  const body = JSON.stringify({
    wireMagic: "pb3",
    events: [
      { tStartMs: 0, dDurationMs: 100000, id: 1, wpWinPosId: 1, wsWinStyleId: 1 }, // window def, no segs
      { tStartMs: 1000, dDurationMs: 2500, segs: [{ utf8: "Xin " }, { utf8: "chào", tOffsetMs: 300 }] },
      { tStartMs: 3500, dDurationMs: 10, aAppend: 1, segs: [{ utf8: "\n" }] },          // newline only
      { tStartMs: 4000, dDurationMs: 2000, segs: [{ utf8: "[Âm nhạc]" }] },              // empty after clean
      { tStartMs: 6000, dDurationMs: 1500, segs: [{ utf8: "các bạn &amp; mọi người" }] },
      { tStartMs: 8000, segs: [] },
    ],
  });
  const t = parseTrack(URL_TRANSLATED, body);
  assert.equal(t.videoId, "abc123");
  assert.equal(t.lang, "vi");
  assert.deepEqual(t.cues, [cue(1, 3.5, "Xin chào"), cue(6, 7.5, "các bạn & mọi người")]);
});

// ── parseTrack: srv3 XML ────────────────────────────────────────────────────
test("parseTrack srv3: <p t d> in ms, inner <s> tags and <br/> handled", () => {
  const body = `<?xml version="1.0" encoding="utf-8" ?><timedtext format="3">
<head><ws id="0"/><wp id="0"/></head>
<body>
<p t="1200" d="2300">Xin chào<br/>các bạn</p>
<p t="3600" d="1000" w="1"><s ac="0">Hôm</s><s t="200"> nay</s></p>
<p t="5000" d="500"></p>
<p t="6000" d="800">Tom &amp; Jerry &#39;vui&#39;</p>
</body></timedtext>`;
  const t = parseTrack(URL_VI, body);
  assert.equal(t.videoId, "xyz789");
  assert.equal(t.lang, "vi");
  assert.equal(t.cues.length, 3);
  near(t.cues[0].start, 1.2);
  near(t.cues[0].end, 3.5);
  assert.equal(t.cues[0].text, "Xin chào các bạn");
  assert.equal(t.cues[1].text, "Hôm nay");
  assert.equal(t.cues[2].text, "Tom & Jerry 'vui'");
});

// ── parseTrack: legacy XML ──────────────────────────────────────────────────
test("parseTrack legacy XML: <text start dur> in seconds", () => {
  const body = `<?xml version="1.0" encoding="utf-8" ?><transcript>
<text start="0.5" dur="2.25">Một &amp;amp; hai</text>
<text start="3" dur="1.5">ba&#10;bốn</text>
<text start="5" dur="1"/>
</transcript>`;
  const t = parseTrack("/api/timedtext?v=old&lang=vi", body);
  assert.deepEqual(t.cues, [cue(0.5, 2.75, "Một & hai"), cue(3, 4.5, "ba bốn")]);
});

test("parseTrack: garbage or empty body gives no cues", () => {
  assert.deepEqual(parseTrack(URL_VI, "").cues, []);
  assert.deepEqual(parseTrack(URL_VI, "not captions").cues, []);
});

test("parseTrack: uses an injected DOMParser for XML when given", () => {
  let used = false;
  class FakeParser {
    parseFromString() {
      used = true;
      const textNode = (v) => ({ nodeType: 3, nodeValue: v });
      const p = {
        nodeType: 1, nodeName: "p", childNodes: [textNode("Chào"), { nodeType: 1, nodeName: "br", childNodes: [] }, textNode("bạn")],
        getAttribute: (n) => ({ t: "1000", d: "500" })[n] ?? null,
      };
      return { getElementsByTagName: (tag) => (tag === "p" ? [p] : []) };
    }
  }
  const t = parseTrack(URL_VI, "<timedtext/>", { DOMParser: FakeParser });
  assert.ok(used);
  assert.deepEqual(t.cues, [cue(1, 1.5, "Chào bạn")]);
});

// ── cleanText ───────────────────────────────────────────────────────────────
test("cleanText: newlines, [tags], music notes, >>, speaker dashes, entities, spaces", () => {
  assert.equal(cleanText("Xin chào\ncác bạn"), "Xin chào các bạn");
  assert.equal(cleanText("[Âm nhạc] Bắt đầu nào [Vỗ tay]"), "Bắt đầu nào");
  assert.equal(cleanText("♪ la la la ♪"), "la la la");
  assert.equal(cleanText(">> Chào anh"), "Chào anh");
  assert.equal(cleanText("&gt;&gt; Chào anh"), "Chào anh");
  assert.equal(cleanText("- Anh khỏe không?\n- Tôi khỏe."), "Anh khỏe không? Tôi khỏe.");
  assert.equal(cleanText("— Đi thôi"), "Đi thôi");
  assert.equal(cleanText("[Cười] - Thật sao?"), "Thật sao?");
  assert.equal(cleanText("A &amp; B &quot;C&quot; &#39;D&#39; &#x1EA0;"), "A & B \"C\" 'D' Ạ");
  assert.equal(cleanText("  nhiều    khoảng\t trắng  "), "nhiều khoảng trắng");
  assert.equal(cleanText("Nhiệt độ -5 độ"), "Nhiệt độ -5 độ");
  assert.equal(cleanText("-5 độ"), "-5 độ");
  assert.equal(cleanText("Giá 10-20 nghìn"), "Giá 10-20 nghìn");
});

test("cleanText: noise-only text becomes empty", () => {
  assert.equal(cleanText("[Âm nhạc]"), "");
  assert.equal(cleanText("♪♪"), "");
  assert.equal(cleanText("\n"), "");
  assert.equal(cleanText(null), "");
});

// ── segment ─────────────────────────────────────────────────────────────────
test("segment: merges close cues until a sentence end", () => {
  const segs = segment([
    cue(0, 1, "Hôm nay"),
    cue(1.2, 2, "trời đẹp."),
    cue(2.1, 3, "Chúng ta"),
    cue(3, 4, "đi chơi nhé!"),
  ]);
  assert.deepEqual(segs.map((s) => s.text), ["Hôm nay trời đẹp.", "Chúng ta đi chơi nhé!"]);
  assert.deepEqual(segs.map((s) => [s.id, s.start, s.end]), [[0, 0, 2], [1, 2.1, 4]]);
});

test("segment: slotEnd is the next start; last is end + 2", () => {
  const segs = segment([cue(0, 1, "Một."), cue(1.5, 2.5, "Hai."), cue(4, 5, "Ba.")]);
  assert.deepEqual(segs.map((s) => s.slotEnd), [1.5, 4, 7]);
});

test("segment: sorts by start first", () => {
  const segs = segment([cue(5, 6, "sau."), cue(0, 1, "trước.")]);
  assert.deepEqual(segs.map((s) => s.text), ["trước.", "sau."]);
});

test("segment: gap threshold (<= 0.35 merges, > 0.35 splits, negative merges)", () => {
  assert.equal(segment([cue(0, 1, "a"), cue(1.35, 2, "b")]).length, 1);
  assert.equal(segment([cue(0, 1, "a"), cue(1.36, 2, "b")]).length, 2);
  const overlap = segment([cue(0, 3, "a"), cue(2, 4, "b")]); // ASR-style overlapping cues
  assert.equal(overlap.length, 1);
  assert.equal(overlap[0].end, 4);
});

test("segment: sentence-ending punctuation, also before quotes/brackets", () => {
  for (const end of ["a.", "a?", "a!", "a…", 'a."', "a?)", "a!”"]) {
    assert.equal(segment([cue(0, 1, end), cue(1, 2, "b")]).length, 2, end);
  }
  assert.equal(segment([cue(0, 1, "a,"), cue(1, 2, "b")]).length, 1);
});

test("segment: MAX_DUR (8 s) limit", () => {
  assert.equal(segment([cue(0, 4, "a"), cue(4, 8, "b")]).length, 1);   // exactly 8 s
  assert.equal(segment([cue(0, 4, "a"), cue(4, 8.01, "b")]).length, 2);
});

test("segment: MAX_CHARS (200) limit", () => {
  const a = "x".repeat(100);
  assert.equal(segment([cue(0, 1, a), cue(1, 2, "y".repeat(99))]).length, 1);  // 100+1+99 = 200
  assert.equal(segment([cue(0, 1, a), cue(1, 2, "y".repeat(100))]).length, 2); // 201
});

test("segment: options override thresholds", () => {
  assert.equal(segment([cue(0, 1, "a"), cue(1.5, 2, "b")], { MAX_GAP: 1 }).length, 1);
});

test("segment: empty input", () => {
  assert.deepEqual(segment([]), []);
});

// ── plan ────────────────────────────────────────────────────────────────────
// Helper: sentences from [start, slotEnd, audioDur|null]; plan for sentence i at `now`.
function mk(rows) {
  const segs = rows.map(([start, slotEnd, dur], id) => ({ id, start, end: slotEnd, slotEnd, text: "x".repeat(10), dur }));
  const durOf = (s) => s.dur;
  return { segs, run: (i, now, max = 1.5, burst = 1.8, opts) => plan(segs, i, now, durOf, max, burst, opts) };
}

test("plan: wait before start (minus EARLY_START) and while loading; skip unready once slot is over", () => {
  const { run } = mk([[10, 13, 2]]);
  assert.equal(run(0, 9.5).action, "wait");
  const u = mk([[10, 13, null]]);
  assert.deepEqual(u.run(0, 10.5), { action: "wait", rate: 1, reason: "loading" });
  assert.equal(u.run(0, 12.99).action, "wait");
  assert.equal(u.run(0, 13).action, "skip");
});

test("plan: audio fits -> rate 1, on time; no early start when not needed", () => {
  const { run } = mk([[10, 13, 2], [13, 16, 2]]);
  assert.equal(run(0, 9.8).action, "wait");
  assert.deepEqual(run(0, 10.05), { action: "play", rate: 1, reason: "on-time" });
});

test("plan: a bit long -> may end MAX_LAG after the slot before speeding up", () => {
  const { run } = mk([[10, 13, 3.6], [20, 23, 1]]);           // 3.6 s into 3 s + 0.8 lag: rate 1
  assert.equal(run(0, 10).rate, 1);
  const d = mk([[10, 13, 4.56], [20, 23, 1]]).run(0, 10);     // needs 4.56 / 3.8 = 1.2
  assert.equal(d.reason, "fit");
  near(d.rate, 1.2, 1e-5);
});

test("plan: long sentence ahead -> current speeds up a little to leave room", () => {
  // B (slot 3 s, 6 s of audio) cannot fit alone; A is planned with it.
  const { run } = mk([[0, 3, 3], [3, 6, 6], [30, 33, 1]]);
  const d = run(0, 0);
  assert.equal(d.action, "play");
  assert.ok(d.rate > 1.4 && d.rate <= 1.5 + 1e-9, String(d.rate));
});

test("plan: the user's example: 5 s slot, 10 s of speech, next sentence also long -> both read", () => {
  const { segs, run } = mk([[0, 5, 10], [5, 10, 8], [30, 33, 1]]);
  const a = run(0, 0);
  assert.equal(a.action, "play");
  assert.equal(a.reason, "burst");
  near(a.rate, 10 / 5.8, 1e-5);                                      // ends at slotEnd + MAX_LAG
  const aEnd = 10 / a.rate;
  const b = run(1, aEnd);
  assert.equal(b.action, "play");                              // the old decide() skipped it
  assert.ok(b.rate <= 1.8, String(b.rate));
  assert.ok(aEnd + 8 / b.rate <= segs[1].slotEnd + 0.8 + 1e-6);
});

test("plan: rate never above burst; skip only when even burst ends > SKIP_LAG late", () => {
  const { run } = mk([[0, 2, 10], [30, 33, 1]]);
  assert.equal(run(0, 0).action, "skip");                      // 10 / 1.8 = 5.6 s > 2 + 2
  const d = mk([[0, 2, 6.5], [30, 33, 1]]).run(0, 0);          // 6.5 / 1.8 = 3.6 s <= 4
  assert.equal(d.action, "play");
  near(d.rate, 1.8, 1e-5);
});

test("plan: late -> catch up, reason catch-up", () => {
  const { run } = mk([[10, 13, 2.4], [20, 23, 1]]);
  const d = run(0, 11);                                        // 2.4 / (2 + 0.8) < 1 -> 1
  assert.deepEqual(d, { action: "play", rate: 1, reason: "catch-up" });
  const e = mk([[10, 13, 4.2], [20, 23, 1]]).run(0, 11);       // 4.2 / 2.8 = 1.5
  assert.equal(e.reason, "catch-up");
  near(e.rate, 1.5, 1e-5);
});

test("plan: early start when waiting for the start would force a speed-up", () => {
  const { run } = mk([[10, 13, 4.2], [20, 23, 1]]);           // from 10: 4.2 / 3.8 = 1.105
  const d = run(0, 9.7);
  assert.equal(d.action, "play");
  assert.equal(d.reason, "early-start");
  near(d.rate, 4.2 / 4.1, 1e-5);                                     // starts 0.3 s early
});

test("plan: unready sentences ahead are estimated with secPerChar", () => {
  const segs = [
    { id: 0, start: 0, slotEnd: 3, text: "a", dur: 3 },
    { id: 1, start: 3, slotEnd: 6, text: "b".repeat(100), dur: null },
  ];
  const durOf = (s) => s.dur;
  assert.equal(plan(segs, 0, 0, durOf, 1.5, 1.8, { secPerChar: 0.01 }).rate, 1);
  assert.ok(plan(segs, 0, 0, durOf, 1.5, 1.8, { secPerChar: 0.08 }).rate > 1);
});

// ── cursor / preload ────────────────────────────────────────────────────────
test("findCursor: first sentence whose slot has not ended", () => {
  const segs = segment([cue(0, 1, "a."), cue(2, 3, "b."), cue(5, 6, "c.")]); // slotEnds 2, 5, 8
  assert.equal(findCursor(segs, 0), 0);
  assert.equal(findCursor(segs, 1.99), 0);
  assert.equal(findCursor(segs, 2), 1);
  assert.equal(findCursor(segs, 7.9), 2);
  assert.equal(findCursor(segs, 8), 3);
  assert.equal(findCursor([], 1), 0);
});

test("preloadOrder: window [now, now + lookahead), nearest first", () => {
  const segs = segment([cue(0, 1, "a."), cue(10, 11, "b."), cue(20, 21, "c."), cue(40, 41, "d.")]);
  assert.deepEqual(preloadOrder(segs, 5, 30).map((s) => s.text), ["a.", "b.", "c."]);
  assert.deepEqual(preloadOrder(segs, 10.5, 30).map((s) => s.text), ["b.", "c.", "d."]);
  assert.deepEqual(preloadOrder(segs, 100, 30), []);
});
