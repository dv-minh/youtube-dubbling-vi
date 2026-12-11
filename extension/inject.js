/*
 * inject.js: runs in the page's MAIN world at document_start.
 * Hooks XMLHttpRequest and fetch; when the YouTube player downloads a caption track
 * (/api/timedtext), forwards the response text to content.js via window.postMessage.
 * Never changes or delays the original request; every hook is wrapped in try/catch.
 * Uses no DOM sinks (innerHTML, script src, eval), so Trusted Types is not involved.
 */
(function () {
  "use strict";
  const FLAG = "__ytdubviHooked";
  if (window[FLAG]) return;
  try {
    Object.defineProperty(window, FLAG, { value: true });
  } catch (_) {
    return;
  }

  const MARK = "/api/timedtext";

  function isTimedText(url) {
    return typeof url === "string" && url.indexOf(MARK) !== -1;
  }

  function post(url, body) {
    try {
      if (typeof body !== "string" || !body) return;
      window.postMessage({ __ytdubvi: "timedtext", url: String(url), body }, location.origin);
    } catch (_) {}
  }

  // ── XMLHttpRequest ─────────────────────────────────────────────────────────
  try {
    const proto = XMLHttpRequest.prototype;
    const origOpen = proto.open;
    const origSend = proto.send;

    proto.open = function (method, url) {
      try {
        this.__ytdubviUrl = url == null ? "" : String(url);
      } catch (_) {}
      return origOpen.apply(this, arguments);
    };

    proto.send = function () {
      try {
        const url = this.__ytdubviUrl;
        if (isTimedText(url)) {
          const xhr = this;
          xhr.addEventListener("load", function () {
            try {
              if (xhr.status < 200 || xhr.status >= 300) return;
              const finalUrl = xhr.responseURL || url;
              const rt = xhr.responseType;
              if (rt === "" || rt === "text") post(finalUrl, xhr.responseText);
              else if (rt === "json") post(finalUrl, JSON.stringify(xhr.response));
              else if (rt === "arraybuffer") post(finalUrl, new TextDecoder().decode(xhr.response));
              else if (rt === "blob") xhr.response.text().then((t) => post(finalUrl, t), () => {});
            } catch (_) {}
          });
        }
      } catch (_) {}
      return origSend.apply(this, arguments);
    };
  } catch (_) {}

  // ── fetch ──────────────────────────────────────────────────────────────────
  try {
    const origFetch = window.fetch;
    if (typeof origFetch === "function") {
      window.fetch = function (input) {
        const promise = origFetch.apply(this, arguments);
        try {
          const url = typeof input === "string" ? input : (input && input.url) || String(input);
          if (isTimedText(url)) {
            promise.then(
              (res) => {
                try {
                  if (!res.ok) return;
                  res.clone().text().then((t) => post(res.url || url, t), () => {});
                } catch (_) {}
              },
              () => {}
            );
          }
        } catch (_) {}
        return promise;
      };
    }
  } catch (_) {}
})();
