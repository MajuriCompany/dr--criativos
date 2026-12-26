"""Transcription with word timestamps, via Inworld speech-to-text. The stored
JSON keeps the shape of the ElevenLabs Scribe files this used to produce
("words" with text/start/end/type), so older cached transcripts stay valid.
"""
from __future__ import annotations

import json
import re
import subprocess
import tempfile
from pathlib import Path

from . import inworld

# One request takes ~16 MB; long audio goes in pieces, cut at a pause so no
# word is split. 10 min of the mp3 below is ~5 MB.
_MAX_PIECE_S = 600.0
_PAUSE_SEARCH_S = 60.0

# Normal speech runs ~2-3 words/s. Far below this means the transcript is
# junk (wrong language detected, etc.), and every downstream step would
# fail with a confusing error (e.g. NoSplitPointError on one 58s "sentence").
_MIN_WORDS_PER_SECOND = 0.5
_MIN_DURATION_TO_CHECK_S = 5.0


def _transcript_problem(payload: dict) -> str | None:
    words = [w for w in payload.get("words", []) if w.get("type") == "word"]
    duration = payload.get("audio_duration_secs") or (words[-1]["end"] if words else 0.0)
    if duration < _MIN_DURATION_TO_CHECK_S:
        return None
    if len(words) / duration >= _MIN_WORDS_PER_SECOND:
        return None
    return (
        f"a transcrição saiu quebrada: só {len(words)} palavra(s) em {duration:.0f}s de áudio "
        f"(idioma detectado: {payload.get('language_code')!r}, texto: {(payload.get('text') or '')[:60]!r}). "
        f"Escolha o idioma certo no painel (em vez de \"auto\") e tente de novo."
    )


def _duration(path: Path) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
        capture_output=True, text=True, check=True,
    )
    return float(out.stdout.strip())


def _piece_bounds(source: Path, total: float) -> list[tuple[float, float]]:
    if total <= _MAX_PIECE_S:
        return [(0.0, total)]
    result = subprocess.run(
        ["ffmpeg", "-i", str(source), "-vn", "-af", "silencedetect=noise=-30dB:d=0.25", "-f", "null", "-"],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    starts = [float(x) for x in re.findall(r"silence_start: (-?[\d.]+)", result.stderr)]
    ends = [float(x) for x in re.findall(r"silence_end: ([\d.]+)", result.stderr)]
    pauses = [(s + e) / 2 for s, e in zip(starts, ends)]
    bounds = []
    start = 0.0
    while total - start > _MAX_PIECE_S:
        limit = start + _MAX_PIECE_S
        cut = max((p for p in pauses if limit - _PAUSE_SEARCH_S <= p <= limit), default=limit)
        bounds.append((start, cut))
        start = cut
    bounds.append((start, total))
    return bounds


def _extract_piece(source: Path, dest: Path, start: float, end: float) -> None:
    subprocess.run(
        ["ffmpeg", "-y", "-ss", f"{start:.3f}", "-i", str(source), "-t", f"{end - start:.3f}",
         "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "64k", str(dest)],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
    )


def _transcribe_source(source: Path, api_key: str, language_boost: str | None) -> dict:
    total = _duration(source)
    payload: dict = {"language_code": None, "text": "", "audio_duration_secs": round(total, 3), "words": []}
    with tempfile.TemporaryDirectory() as tmp:
        for start, end in _piece_bounds(source, total):
            piece = Path(tmp) / "piece.mp3"
            _extract_piece(source, piece, start, end)
            part = inworld.transcribe(api_key, piece, language_boost)
            payload["language_code"] = part["language_code"]
            payload["source"] = part["source"]
            payload["text"] = f"{payload['text']} {part['text']}".strip()
            payload["words"] += [
                {**w, "start": round(w["start"] + start, 3), "end": round(w["end"] + start, 3)}
                for w in part["words"]
            ]
    return payload


def save_transcript(edit_dir: Path, cache_key: str, payload: dict) -> Path:
    """Where transcribe_one looks first. Call it after writing the audio: a
    transcript older than its audio is ignored."""
    out_path = edit_dir / "transcripts" / f"{cache_key}.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    return out_path


def transcribe_one(
    source: Path,
    edit_dir: Path,
    api_key: str,
    language_boost: str | None = None,
    cache_key: str | None = None,
) -> Path:
    """Transcribe a single audio/video file. Returns path to transcript JSON.
    Cached: returns existing path immediately if the transcript already exists.
    cache_key defaults to source.stem; pass an explicit one when source files
    from different subfolders could share a filename, to avoid collisions.
    """
    cache_key = cache_key or source.stem
    out_path = edit_dir / "transcripts" / f"{cache_key}.json"

    # A cached transcript is only valid if it's newer than the source audio.
    # Filenames get reused (e.g. regenerating TTS output under the same
    # base_name), so a stale cache-by-filename would feed word timestamps
    # for a *different, previously-deleted* audio into cut_silence.py against
    # the new file — corrupting every downstream timestamp without erroring
    # until sync_takes.py hits a piece boundary past the real total_duration.
    # A junk cached transcript (see _transcript_problem) is re-fetched rather
    # than reused, so "Tentar de novo" doesn't hit the same failure forever.
    if out_path.exists() and out_path.stat().st_mtime >= source.stat().st_mtime:
        cached = json.loads(out_path.read_text(encoding="utf-8"))
        if _transcript_problem(cached) is None:
            return out_path

    payload = _transcribe_source(source, api_key, language_boost)
    problem = _transcript_problem(payload)
    if problem:
        out_path.unlink(missing_ok=True)
        raise RuntimeError(problem)

    return save_transcript(edit_dir, cache_key, payload)
