# youtube-dubbling-vi

Vietnamese voice-over for YouTube videos. A Chrome extension reads the video's **Vietnamese
captions** aloud, in sync with the video, using the [VieNeu-TTS](https://pypi.org/project/vieneu/)
text-to-speech model running locally on your CPU.

The captions can be Vietnamese captions uploaded with the video or YouTube's own
**auto-translate to Vietnamese**. The project does no translation itself.

- Everything runs on one Windows machine. The TTS server only listens on `127.0.0.1`.
- CPU only: no GPU, CUDA or PyTorch. VieNeu v3 Turbo runs on ONNX Runtime.
- The extension never pauses or slows down the video. Vietnamese is often longer than the
  original: the extension plans the next few sentences together and speeds them up a little,
  and skips a sentence only if it cannot catch up.

## How it works

```
YouTube player (CC on: Vietnamese, or Auto-translate → Vietnamese)
        │ the player downloads the caption track (/api/timedtext)
        ▼
Chrome extension
 ├─ inject.js     (page world)    hooks XHR/fetch, forwards caption responses
 ├─ core.js                       pure functions: parse, clean, merge into sentences, timing decisions
 ├─ content.js                    tracks, preloading, scheduling, playback, muting the original audio
 ├─ background.js (service worker) the only part that calls the local server
 └─ popup                          settings and status
        │ POST /tts {text, voice}
        ▼
Python server (FastAPI, 127.0.0.1:8000)
 ├─ loads VieNeu once at startup
 ├─ /tts → WAV audio (disk cache)
 └─ /voices, /health
```

The server only turns text into audio. Everything about YouTube (captions, sentences, timing)
lives in the extension.

## Requirements

- Windows 10 or 11
- Python 3.10 or newer on `PATH` (developed with Python 3.13)
- Google Chrome (or another Chromium browser that supports Manifest V3)
- About 2 GB of free disk space (Python packages ≈ 0.75 GB, model ≈ 0.75 GB)
- Node.js, only to run the extension's unit tests

## 1. Start the TTS server

Double-click `server\start-server.bat`.

On the first run it creates a virtual environment in `server\.venv` and installs
`requirements.txt` (`vieneu`, `fastapi`, `uvicorn`, `numpy`). Then it starts the server and keeps
the console window open so you can read the log. The first start also downloads the model from
Hugging Face into `%USERPROFILE%\.cache\huggingface`, which can take a few minutes. Later starts
load the model in a few seconds.

The server is ready when the log shows a line like:

```
Đã tải model sau 5.9 s: backend=onnx, sample_rate=48000 Hz
```

Check it from another terminal:

```powershell
curl.exe http://127.0.0.1:8000/health
```

```powershell
curl.exe -X POST http://127.0.0.1:8000/tts -H "Content-Type: application/json" -d "{\"text\":\"Xin chào\"}" -o test.wav
```

Run the second command twice: the second response has the header `X-Cache: hit`.

### Server settings

Set in `server\start-server.bat`:

| Variable | Default | Meaning |
|---|---|---|
| `VIDUB_HOST` | `127.0.0.1` | Listen on this machine only |
| `VIDUB_PORT` | `8000` | |
| `VIDUB_MODE` | `v3turbo` | `v3turbo` (48 kHz, better quality) or `v3nano` (24 kHz, faster, for weak CPUs) |
| `VIDUB_PRECISION` | `fp32` | `fp32` or `int8` (v3turbo only) |
| `VIDUB_CACHE_DIR` | `server\cache` | Where generated audio is cached |

### Trying int8

`int8` is roughly 1.3–1.6× faster than `fp32`. It needs a CPU with VNNI instructions
(AVX512-VNNI or AVX-VNNI; tools such as CPU-Z list them); without VNNI the voice can sound
distorted. To try it, change the line in `start-server.bat` to:

```bat
set "VIDUB_PRECISION=int8"
```

Restart the server and listen to a few sentences. Audio is cached per mode and precision, so
switching never mixes old and new audio. Measured on a Ryzen 9 7950X: fp32 RTF ≈ 0.27,
int8 RTF ≈ 0.20 (RTF = generation time / audio length).

### API

| Endpoint | Response |
|---|---|
| `GET /health` | `{"ok": true, "ready": true, "mode": "v3turbo", "precision": "fp32", "sample_rate": 48000}`. `ready` is `false` while the model loads; `error` is present if loading failed. |
| `GET /voices` | `{"default": "<id>", "voices": [{"id": "<id>", "label": "<label>"}]}` (25 preset voices) |
| `POST /tts` | Body `{"text": "...", "voice": "<id>" or null}`, text 1–1000 characters. Returns `audio/wav` (16-bit PCM, mono) with headers `X-Duration` (seconds) and `X-Cache` (`hit`/`miss`). Errors: 400 empty or too long text, 404 unknown voice, 503 model not ready, 500 generation error, body `{"detail": "..."}`. |

Behaviour: one inference at a time (CPU), leading and trailing silence trimmed, identical
requests in flight share one generation, results cached on disk with atomic writes. The cache
has no size limit: delete `server\cache` to clear it.

## 2. Install the extension

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select the `extension` folder.
3. Reload any YouTube tab that was already open.

After updating the extension files, click the reload button on the extension card **and** reload
the YouTube tab. An old copy of the script left in an open tab stops itself and gives the
original sound back.

## 3. Use it

1. Start the server.
2. Open a video on `https://www.youtube.com/watch?v=...`.
3. Turn on Vietnamese captions: **CC → ⚙ Settings → Subtitles/CC → Auto-translate → Vietnamese**
   (or pick a Vietnamese track if the video has one). The extension needs the player to download
   the Vietnamese track once; after that you can turn the captions off again.
4. Open the extension popup and click **Bật lồng tiếng cho video này** (dub this video).

Dubbing is switched on **per video**. When you move to another video it turns itself off;
switch it on again for the new video. Sentences are prepared from that moment.

While dubbing, the video's original audio is muted. It comes back when you turn dubbing off,
leave the video, or an ad plays. If you unmute the video yourself, the extension leaves it
unmuted until you switch dubbing on again. (The mute is applied to the video element, so the
YouTube speaker icon may still show sound on.)

### Popup

| Control | Default | Meaning |
|---|---|---|
| Dub this video | off | Turns dubbing on/off for the video in the active tab |
| Voice | server default | 25 preset voices, grouped (featured / female / male), with a ▶ preview button |
| Reading speed | 1.00× | Normal speed of the voice (0.80–1.50×). Applies immediately, also to the sentence being read |
| Max catch-up speed | 1.50× | Upper limit when sentences are too long for their time or start late (1.00–2.00×). One sentence that still does not fit may briefly go 0.3× higher, at most 1.80×. Applies from the next sentence |
| Prepare ahead (s) | 30 | Audio is generated for every sentence that starts within this many seconds of the current position (10–120) |
| Server address | `http://127.0.0.1:8000` | |

Status shows: server state, captions found (number of sentences), how many sentences in the
prepare-ahead window already have audio, sentences read and skipped, and the last error.

Changing speed never regenerates audio: speed is applied at playback. Changing the voice keeps
the old voice for the next 3 prepared sentences (time for the server to catch up), then switches.

## Sync policy

Captions are merged into sentences (gap ≤ 0.35 s, not ending with `. ? ! …`, at most 8 s and
200 characters). Each sentence owns a slot from its start to the next sentence's start.

For the next sentence (once the previous one has finished speaking):

- **Audio not ready:** wait; skip it once its slot is over.
- **Plan the next few sentences together** (up to 6 sentences within 15 s, using the real audio
  length, or an estimate from the characters for sentences not generated yet):
  - a sentence may end up to **0.8 s after** its slot, and may start up to **0.3 s early** when
    waiting for its start would force it to speed up;
  - speed = the lowest speed at which the whole window fits, at most the max speed. A long
    sentence ahead therefore makes the sentences before it speed up a little, instead of one
    sentence overflowing and the next one being skipped;
  - a single sentence that does not fit even at the max speed may go up to the burst speed
    (max + 0.3×, at most 1.8×).
- **Skip** only when, even at the burst speed, the sentence would end more than 2 s after its slot.

The server also shortens pauses inside the speech: a silence longer than 0.15 s is cut to 0.10 s
(env `VIDUB_PAUSE_MAX`, `VIDUB_PAUSE_KEEP`). This is applied when the audio is sent, so the cache
keeps the original audio. On sample audio it saves about 7% of the speech time before any
speed-up.

Every sentence is anchored to its own timestamp, so delays never add up beyond the allowed lag. Actual playback speed =
sentence speed × video playback speed. Seeking stops the current sentence and restarts from the
new position; pause/play pauses and resumes the voice; ads stop dubbing until the ad ends.

Preloading runs one request at a time (CPU server), nearest sentence first, also while the video
is paused. The extension keeps up to 300 audio clips in memory (LRU, about 100 KB per second of
speech).

## Tests

```powershell
node --test extension/tests
```

Covers caption parsing (json3, srv3 XML, legacy XML), text cleanup, sentence merging and its
thresholds, and the sync planning (fit, spread over the next sentences, burst, early start, catch up, skip, wait).

## Project layout

```
youtube-dubbling-vi\
├── README.md
├── server\
│   ├── requirements.txt
│   ├── main.py             FastAPI app: routes, CORS, uvicorn
│   ├── tts.py              VieNeu wrapper: load once, lock, infer, trim silence, WAV, cache
│   ├── start-server.bat    creates the venv on first run, sets the config, runs the server
│   └── cache\              generated audio (ignored by git)
└── extension\
    ├── manifest.json
    ├── inject.js           caption capture (page world)
    ├── settings.js         shared settings defaults and ranges
    ├── core.js             pure functions (tested with Node)
    ├── content.js          scheduler, preloading, playback, muting
    ├── background.js       requests to the local server
    ├── popup.html / popup.css / popup.js
    └── tests\core.test.js
```

## Troubleshooting

| Problem | What to do |
|---|---|
| Popup: server "not running" | Run `server\start-server.bat` and wait for the "model loaded" line. Check the address in Advanced is `http://127.0.0.1:8000` (use `127.0.0.1`, not `localhost`). |
| Popup: "loading model" for a long time | The first start downloads the model; watch the server console. |
| Popup: no Vietnamese captions | Turn on CC → ⚙ → Subtitles/CC → Auto-translate → Vietnamese. Captions captured before the extension was loaded are missed: reload the page and turn them on again. |
| Popup: "not a YouTube video page" on a video | Reload the tab (F5) after installing or reloading the extension. |
| No voice, error "click the page to allow audio" | Chrome blocked autoplay: click anywhere on the page once. |
| Many skipped sentences | Pause for a few seconds after switching dubbing on so the prepare-ahead window fills, raise the max catch-up speed, or try `int8` / `v3nano` on a slow CPU. |
| Distorted voice with int8 | Your CPU probably lacks VNNI: go back to `fp32`. |
| Console errors | Open DevTools on the YouTube tab and filter the console by `[YTDub]`; each sentence logs ▶ (played) or ⏭ (skipped) with the reason. |
| Server errors in Git Bash `curl` with Vietnamese text | Git Bash may send non-UTF-8 bytes. Use `curl.exe` from PowerShell/cmd or send the body from a UTF-8 file. |

## Not supported

Translation, GPU, voice cloning, exporting audio/video/subtitles, access over the network,
the Chrome Web Store, YouTube Shorts, live streams and embedded players.
