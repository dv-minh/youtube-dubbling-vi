"""VieNeu-TTS wrapper: load once, one inference at a time, WAV encoding, disk cache.

Verified against vieneu 3.8.7 (installed):
- ``Vieneu(mode="v3turbo", precision="fp32"|"int8")`` -> ONNX/CPU engine when torch is absent.
  ``Vieneu(mode="v3nano")`` has no ``precision`` argument, so it is only passed for v3turbo.
- ``infer(text, voice=<id>, apply_watermark=...)`` -> 1-D float32 numpy array at ``tts.sample_rate``
  (48000 for v3turbo, 24000 for v3nano). Unknown voice -> ValueError.
- ``list_preset_voices()`` -> [(label, voice_id)]; default voice in ``tts._default_voice``.
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import logging
import os
import tempfile
import threading
import time
import wave
from dataclasses import dataclass
from pathlib import Path

import numpy as np

log = logging.getLogger("vidub.tts")

# Silence trimming: amplitude threshold and padding kept on each side.
TRIM_THRESHOLD = 0.01
TRIM_PAD_SEC = 0.05

# Pause compression (applied to every response, cached audio included): a pause inside the
# speech longer than PAUSE_MAX_SEC is shortened to PAUSE_KEEP_SEC. A pause = consecutive
# PAUSE_FRAME_SEC frames whose RMS is below PAUSE_RMS_THRESHOLD.
PAUSE_FRAME_SEC = 0.01
PAUSE_RMS_THRESHOLD = 0.01
PAUSE_MAX_SEC = float(os.environ.get("VIDUB_PAUSE_MAX", "0.15"))
PAUSE_KEEP_SEC = float(os.environ.get("VIDUB_PAUSE_KEEP", "0.10"))


class NotReadyError(Exception):
    """Model is still loading (or failed to load)."""


class VoiceNotFoundError(Exception):
    """Requested voice id is not a preset of the loaded model."""


@dataclass
class TTSResult:
    wav: bytes          # complete WAV file (PCM 16-bit mono)
    duration: float     # seconds
    cache: str          # "hit" | "miss"


def clean_text(text: str) -> str:
    """Minimal server-side cleanup: collapse whitespace, trim."""
    return " ".join((text or "").split())


def trim_silence(wav: np.ndarray, sample_rate: int) -> np.ndarray:
    """Cut leading/trailing samples below TRIM_THRESHOLD, keeping TRIM_PAD_SEC of padding."""
    if wav.size == 0:
        return wav
    loud = np.flatnonzero(np.abs(wav) > TRIM_THRESHOLD)
    if loud.size == 0:
        return wav  # all quiet: leave untouched rather than return nothing
    pad = int(TRIM_PAD_SEC * sample_rate)
    start = max(0, int(loud[0]) - pad)
    end = min(wav.size, int(loud[-1]) + 1 + pad)
    return wav[start:end]


def encode_wav(wav: np.ndarray, sample_rate: int) -> bytes:
    """float32 [-1, 1] -> 16-bit PCM mono WAV bytes (stdlib ``wave`` only)."""
    pcm = (np.clip(wav, -1.0, 1.0) * 32767.0).astype("<i2")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(pcm.tobytes())
    return buf.getvalue()


def decode_wav(data: bytes) -> tuple[np.ndarray, int]:
    """16-bit PCM mono WAV bytes -> (float32 [-1, 1], sample_rate)."""
    with wave.open(io.BytesIO(data), "rb") as w:
        rate = w.getframerate()
        pcm = np.frombuffer(w.readframes(w.getnframes()), dtype="<i2")
    return pcm.astype(np.float32) / 32767.0, rate


def compress_pauses(wav: np.ndarray, sample_rate: int,
                    max_pause: float = PAUSE_MAX_SEC, keep: float = PAUSE_KEEP_SEC) -> np.ndarray:
    """Shorten quiet runs longer than max_pause to `keep` seconds (half kept on each side, so
    the cut is in the middle of the silence). Leading/trailing silence is left to trim_silence."""
    frame = max(1, int(PAUSE_FRAME_SEC * sample_rate))
    n = wav.size // frame
    if n < 3 or keep >= max_pause:
        return wav
    rms = np.sqrt(np.mean(wav[: n * frame].reshape(n, frame) ** 2, axis=1))
    quiet = rms < PAUSE_RMS_THRESHOLD
    min_frames = int(round(max_pause / PAUSE_FRAME_SEC))
    half_keep = int(keep * sample_rate) // 2

    pieces, pos, i = [], 0, 0
    while i < n:
        if not quiet[i]:
            i += 1
            continue
        j = i
        while j < n and quiet[j]:
            j += 1
        # Only pauses between sounds: a run touching either end is edge silence.
        if i > 0 and j < n and j - i > min_frames:
            a, b = i * frame, j * frame
            pieces.append(wav[pos: a + half_keep])
            pos = b - half_keep
        i = j
    if not pieces:
        return wav
    pieces.append(wav[pos:])
    return np.concatenate(pieces)


def postprocess(data: bytes) -> tuple[bytes, float]:
    """WAV bytes as cached -> (WAV bytes with long pauses shortened, duration in seconds)."""
    wav, rate = decode_wav(data)
    out = compress_pauses(wav, rate)
    if out.size == wav.size:
        return data, wav.size / float(rate)
    return encode_wav(out, rate), out.size / float(rate)


def wav_duration(data: bytes) -> float:
    with wave.open(io.BytesIO(data), "rb") as w:
        return w.getnframes() / float(w.getframerate())


class TTSEngine:
    def __init__(self, mode: str, precision: str, cache_dir: Path):
        self.mode = mode
        self.precision = precision
        self.cache_dir = Path(cache_dir)
        self.cache_dir.mkdir(parents=True, exist_ok=True)

        self.ready = False
        self.load_error: str | None = None
        self.sample_rate: int | None = None
        self.default_voice: str | None = None
        self.voices: list[dict] = []          # [{"id", "label"}]

        self._tts = None
        self._voice_ids: set[str] = set()
        self._infer_lock = threading.Lock()   # CPU: only one inference at a time
        self._inflight: dict[str, asyncio.Task] = {}

    # ── Loading ──────────────────────────────────────────────────────────────
    def load(self) -> None:
        """Blocking model load. Call from a background thread."""
        try:
            log.info("Đang tải model VieNeu (mode=%s, precision=%s). Lần đầu sẽ tải từ Hugging Face, có thể mất vài phút...",
                     self.mode, self.precision)
            t0 = time.perf_counter()
            from vieneu import Vieneu

            kwargs = {"mode": self.mode}
            if self.mode == "v3turbo":
                kwargs["precision"] = self.precision
            tts = Vieneu(**kwargs)

            voices = [{"id": vid, "label": label} for label, vid in tts.list_preset_voices()]
            if not voices:
                raise RuntimeError("Model không có giọng preset nào")
            default = getattr(tts, "_default_voice", None)
            if default not in {v["id"] for v in voices}:
                default = voices[0]["id"]

            self._tts = tts
            self.sample_rate = int(tts.sample_rate)
            self.voices = voices
            self._voice_ids = {v["id"] for v in voices}
            self.default_voice = default
            self.ready = True
            log.info("Đã tải model sau %.1f s: backend=%s, sample_rate=%d Hz",
                     time.perf_counter() - t0, getattr(tts, "backend", "?"), self.sample_rate)
            log.info("Giọng mặc định: %s. Có %d giọng: %s", default, len(voices),
                     ", ".join(v["id"] for v in voices))
        except Exception as e:  # keep the server up so /health can report it
            self.load_error = f"{type(e).__name__}: {e}"
            log.exception("Tải model thất bại")

    # ── Voices ───────────────────────────────────────────────────────────────
    def resolve_voice(self, voice: str | None) -> str:
        if not self.ready:
            raise NotReadyError()
        if not voice:
            return self.default_voice
        if voice in self._voice_ids:
            return voice
        resolver = getattr(self._tts, "resolve_voice_name", None)  # aliases of renamed voices
        if resolver:
            target = resolver(voice)
            if target in self._voice_ids:
                return target
        raise VoiceNotFoundError(voice)

    # ── Synthesis ────────────────────────────────────────────────────────────
    def _cache_path(self, key: str) -> Path:
        return self.cache_dir / f"{key}.wav"

    def _cache_key(self, voice: str, text: str) -> str:
        raw = f"{self.mode}|{self.precision}|{voice}|{text}"
        return hashlib.sha1(raw.encode("utf-8")).hexdigest()

    async def synthesize(self, text: str, voice: str | None) -> TTSResult:
        """text must already be cleaned and non-empty. Raises NotReadyError / VoiceNotFoundError."""
        voice_id = self.resolve_voice(voice)
        key = self._cache_key(voice_id, text)
        path = self._cache_path(key)

        if path.exists():
            data = await asyncio.to_thread(path.read_bytes)
            return await self._finish(data, "hit")

        # Same text already being generated: share that result instead of generating twice.
        task = self._inflight.get(key)
        shared = task is not None
        if task is None:
            task = asyncio.create_task(self._generate(key, path, text, voice_id))
            self._inflight[key] = task
            task.add_done_callback(lambda _t, k=key: self._inflight.pop(k, None))
        # shield: a client disconnecting must not cancel a generation others may share.
        data, _duration = await asyncio.shield(task)
        return await self._finish(data, "hit" if shared else "miss")

    async def _finish(self, data: bytes, cache: str) -> TTSResult:
        """The cache keeps the audio as generated; pauses are shortened on the way out, so the
        pause settings can change without regenerating anything."""
        out, duration = await asyncio.to_thread(postprocess, data)
        return TTSResult(out, duration, cache)

    async def _generate(self, key: str, path: Path, text: str, voice_id: str) -> tuple[bytes, float]:
        return await asyncio.to_thread(self._generate_blocking, path, text, voice_id)

    def _generate_blocking(self, path: Path, text: str, voice_id: str) -> tuple[bytes, float]:
        with self._infer_lock:
            t0 = time.perf_counter()
            wav = self._tts.infer(text, voice=voice_id, apply_watermark=False)
            gen = time.perf_counter() - t0
        wav = np.asarray(wav, dtype=np.float32).reshape(-1)
        wav = trim_silence(wav, self.sample_rate)
        if wav.size == 0:
            raise RuntimeError("Model trả về audio rỗng")
        data = encode_wav(wav, self.sample_rate)
        duration = wav.size / float(self.sample_rate)
        self._atomic_write(path, data)
        log.info("TTS miss: %d ký tự, sinh %.2f s, audio %.2f s, RTF %.2f, giọng %s",
                 len(text), gen, duration, gen / max(duration, 1e-6), voice_id)
        return data, duration

    def _atomic_write(self, path: Path, data: bytes) -> None:
        fd, tmp = tempfile.mkstemp(dir=self.cache_dir, prefix=".tmp-", suffix=".wav")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
