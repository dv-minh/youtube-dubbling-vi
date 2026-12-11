"""youtube-dubbling-vi server: text -> Vietnamese speech (VieNeu-TTS), localhost only.

Run:  python main.py   (or double-click start-server.bat)
"""

from __future__ import annotations

import logging
import os
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path

import uvicorn
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from pydantic import BaseModel

from tts import NotReadyError, TTSEngine, VoiceNotFoundError, clean_text

BASE_DIR = Path(__file__).resolve().parent

HOST = os.environ.get("VIDUB_HOST", "127.0.0.1")
PORT = int(os.environ.get("VIDUB_PORT", "8000"))
MODE = os.environ.get("VIDUB_MODE", "v3turbo").strip().lower()
PRECISION = os.environ.get("VIDUB_PRECISION", "fp32").strip().lower()
CACHE_DIR = Path(os.environ.get("VIDUB_CACHE_DIR") or BASE_DIR / "cache")

MAX_TEXT_CHARS = 1000

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s",
                    datefmt="%H:%M:%S")
log = logging.getLogger("vidub")

if MODE not in ("v3turbo", "v3nano"):
    raise SystemExit(f"VIDUB_MODE không hợp lệ: {MODE!r} (chỉ nhận v3turbo hoặc v3nano)")
if PRECISION not in ("fp32", "int8"):
    raise SystemExit(f"VIDUB_PRECISION không hợp lệ: {PRECISION!r} (chỉ nhận fp32 hoặc int8)")

engine = TTSEngine(MODE, PRECISION, CACHE_DIR)


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Load in a daemon thread so the server answers /health (ready=false) while loading,
    # and Ctrl+C still exits immediately during a long first download.
    threading.Thread(target=engine.load, name="vieneu-load", daemon=True).start()
    log.info("Server lắng nghe tại http://%s:%d, cache: %s", HOST, PORT, CACHE_DIR)
    yield


app = FastAPI(title="youtube-dubbling-vi", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Duration", "X-Cache"],
)


class TTSRequest(BaseModel):
    text: str
    voice: str | None = None


@app.get("/health")
def health():
    body = {
        "ok": True,
        "ready": engine.ready,
        "mode": MODE,
        "precision": PRECISION,
        "sample_rate": engine.sample_rate,
    }
    if engine.load_error:
        body["error"] = engine.load_error
    return body


@app.get("/voices")
def voices():
    if not engine.ready:
        raise HTTPException(503, "Model đang được tải, hãy thử lại sau")
    return {"default": engine.default_voice, "voices": engine.voices}


@app.post("/tts")
async def tts(req: TTSRequest):
    text = clean_text(req.text)
    if not text:
        raise HTTPException(400, "Text rỗng")
    if len(text) > MAX_TEXT_CHARS:
        raise HTTPException(400, f"Text dài quá {MAX_TEXT_CHARS} ký tự")

    t0 = time.perf_counter()
    try:
        result = await engine.synthesize(text, req.voice)
    except NotReadyError:
        raise HTTPException(503, "Model chưa sẵn sàng")
    except VoiceNotFoundError:
        raise HTTPException(404, f"Không có giọng: {req.voice}")
    except Exception as e:
        log.exception("Lỗi sinh audio")
        raise HTTPException(500, f"Lỗi sinh audio: {type(e).__name__}: {e}")
    elapsed = time.perf_counter() - t0

    log.info("POST /tts: %d ký tự, %.2f s, audio %.2f s, RTF %.2f, cache %s",
             len(text), elapsed, result.duration, elapsed / max(result.duration, 1e-6), result.cache)
    return Response(
        content=result.wav,
        media_type="audio/wav",
        headers={"X-Duration": f"{result.duration:.3f}", "X-Cache": result.cache},
    )


if __name__ == "__main__":
    uvicorn.run(app, host=HOST, port=PORT, log_level="info")
