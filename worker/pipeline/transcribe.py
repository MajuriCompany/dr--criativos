"""ElevenLabs Scribe transcription. Ported from video-use/helpers/transcribe.py,
self-contained (no cross-repo import) per the plan's isolation rule.
"""
from __future__ import annotations

import json
import subprocess
import tempfile
import time
from pathlib import Path

import requests

SCRIBE_URL = "https://api.elevenlabs.io/v1/speech-to-text"

# MiniMax language_boost name (tts.LANGUAGES) -> ISO 639-3 code for Scribe's
# language_code. Scribe's auto-detect has misfired on clean Spanish TTS
# (detected "jpn" and returned 3 junk words for a 64s ad), so when the
# pipeline knows the language it generated, it's passed through instead.
MINIMAX_TO_SCRIBE_LANGUAGE = {
    "Chinese": "zho", "Chinese,Yue": "yue", "English": "eng", "Arabic": "ara",
    "Russian": "rus", "Spanish": "spa", "French": "fra", "Portuguese": "por",
    "German": "deu", "Turkish": "tur", "Dutch": "nld", "Ukrainian": "ukr",
    "Vietnamese": "vie", "Indonesian": "ind", "Japanese": "jpn", "Italian": "ita",
    "Korean": "kor", "Thai": "tha", "Polish": "pol", "Romanian": "ron",
    "Greek": "ell", "Czech": "ces", "Finnish": "fin", "Hindi": "hin",
    "Bulgarian": "bul", "Danish": "dan", "Hebrew": "heb", "Malay": "msa",
    "Persian": "fas", "Slovak": "slk", "Swedish": "swe", "Croatian": "hrv",
    "Filipino": "fil", "Hungarian": "hun", "Norwegian": "nor", "Slovenian": "slv",
    "Catalan": "cat", "Nynorsk": "nor", "Tamil": "tam", "Afrikaans": "afr",
}

# Normal speech runs ~2-3 words/s. Far below this means the transcript is
# junk (wrong language detected, etc.), and every downstream step would
# fail with a confusing error (e.g. NoSplitPointError on one 58s "sentence").
_MIN_WORDS_PER_SECOND = 0.5
_MIN_DURATION_TO_CHECK_S = 5.0


def scribe_language_for(language_boost: str | None) -> str | None:
    """None for "auto"/unknown, so Scribe falls back to auto-detect."""
    return MINIMAX_TO_SCRIBE_LANGUAGE.get(language_boost or "")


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


def extract_audio(source_path: Path, dest: Path) -> None:
    cmd = [
        "ffmpeg", "-y", "-i", str(source_path),
        "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
        str(dest),
    ]
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def call_scribe(audio_path: Path, api_key: str, language: str | None = None, num_speakers: int | None = None) -> dict:
    data: dict[str, str] = {
        "model_id": "scribe_v1",
        "diarize": "true",
        "tag_audio_events": "true",
        "timestamps_granularity": "word",
    }
    if language:
        data["language_code"] = language
    if num_speakers:
        data["num_speakers"] = str(num_speakers)

    with open(audio_path, "rb") as f:
        resp = requests.post(
            SCRIBE_URL,
            headers={"xi-api-key": api_key},
            files={"file": (audio_path.name, f, "audio/wav")},
            data=data,
            timeout=1800,
        )
    if resp.status_code != 200:
        raise RuntimeError(f"Scribe returned {resp.status_code}: {resp.text[:500]}")
    return resp.json()


def transcribe_one(
    source: Path,
    edit_dir: Path,
    api_key: str,
    language: str | None = None,
    num_speakers: int | None = None,
    cache_key: str | None = None,
) -> Path:
    """Transcribe a single audio/video file. Returns path to transcript JSON.
    Cached: returns existing path immediately if the transcript already exists.
    cache_key defaults to source.stem; pass an explicit one when source files
    from different subfolders could share a filename, to avoid collisions.
    """
    transcripts_dir = edit_dir / "transcripts"
    transcripts_dir.mkdir(parents=True, exist_ok=True)
    out_path = transcripts_dir / f"{cache_key or source.stem}.json"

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

    with tempfile.TemporaryDirectory() as tmp:
        audio = Path(tmp) / f"{source.stem}.wav"
        extract_audio(source, audio)
        payload = call_scribe(audio, api_key, language, num_speakers)

    problem = _transcript_problem(payload)
    if problem:
        out_path.unlink(missing_ok=True)
        raise RuntimeError(problem)

    out_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    return out_path
