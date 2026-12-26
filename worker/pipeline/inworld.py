"""Inworld API client: voices, text-to-speech (TTS-2 Flash) and speech-to-text.
Docs: https://docs.inworld.ai (confirmed live 2026-12). INWORLD_API_KEY is the
Base64 credential exactly as the Inworld portal shows it.
"""
from __future__ import annotations

import base64
import io
import re
import subprocess
import tempfile
import time
import wave
from pathlib import Path

import requests

API_BASE = "https://api.inworld.ai"
TTS_MODEL = "inworld-tts-2-flash"
STT_MODEL = "inworld/inworld-stt-1"
# Same endpoint and nearly the same price; covers the languages STT_MODEL doesn't.
STT_FALLBACK_MODEL = "groq/whisper-large-v3"

# How the rest of the system tells an Inworld voice from a MiniMax one: the
# catalog, the queue and the panel all carry "inworld:<voiceId>".
VOICE_PREFIX = "inworld:"

SPEED_MIN, SPEED_MAX = 0.5, 1.5
# The endpoint takes 2,000 UTF-16 units and returns at most 16 MB of audio.
# Shorter requests at slow speeds keep the WAV under that size.
_MAX_CHARS = 1900
_SAMPLE_RATE = 44100

# Panel language (MiniMax's language_boost names) -> BCP-47 for TTS and ISO
# 639-1 for STT. es-MX, not plain "es": the API reads "es" as Spain.
_TTS_LANGUAGES = {
    "Spanish": "es-MX", "Portuguese": "pt-BR", "English": "en-US", "French": "fr-FR",
    "Italian": "it-IT", "German": "de-DE",
}
_STT_LANGUAGES = {
    "Arabic": "ar", "Chinese,Yue": "yue", "Chinese": "zh", "Czech": "cs", "Danish": "da",
    "Dutch": "nl", "English": "en", "Filipino": "fil", "Finnish": "fi", "French": "fr",
    "German": "de", "Greek": "el", "Hindi": "hi", "Hungarian": "hu", "Indonesian": "id",
    "Italian": "it", "Japanese": "ja", "Korean": "ko", "Malay": "ms", "Persian": "fa",
    "Polish": "pl", "Portuguese": "pt", "Romanian": "ro", "Russian": "ru", "Spanish": "es",
    "Swedish": "sv", "Thai": "th", "Turkish": "tr", "Vietnamese": "vi",
}
_STT_FALLBACK_LANGUAGES = {
    "Ukrainian": "uk", "Bulgarian": "bg", "Hebrew": "he", "Slovak": "sk", "Croatian": "hr",
    "Norwegian": "no", "Nynorsk": "nn", "Slovenian": "sl", "Catalan": "ca", "Tamil": "ta",
    "Afrikaans": "af",
}

_RETRY_STATUS = {429, 500, 502, 503, 504}
_ATTEMPTS = 4


class InworldError(RuntimeError):
    """str() starts with "Inworld <status>" so jobs.ERROR_HINTS can match it."""


def is_inworld_voice(voice_id: str | None) -> bool:
    return bool(voice_id) and voice_id.startswith(VOICE_PREFIX)


def _request(method: str, path: str, api_key: str, timeout: int, **kwargs) -> dict:
    for attempt in range(_ATTEMPTS):
        last = attempt == _ATTEMPTS - 1
        try:
            resp = requests.request(method, f"{API_BASE}{path}", timeout=timeout,
                                    headers={"Authorization": f"Basic {api_key}"}, **kwargs)
        except requests.ConnectionError as exc:
            if last:
                raise InworldError(f"Inworld sem conexão: {exc}") from exc
        else:
            if resp.ok:
                return resp.json()
            if last or resp.status_code not in _RETRY_STATUS:
                raise InworldError(f"Inworld {resp.status_code}: {resp.text[:500]}")
        time.sleep(2 ** (attempt + 1))
    raise AssertionError("unreachable")


def list_custom_voices(api_key: str) -> list[dict]:
    """The account's own voices (cloned/designed), in the catalog's shape."""
    data = _request("GET", "/voices/v1/voices", api_key, 20,
                    params={"pageSize": 2000, "filter": 'owned="true"'})
    voices = [
        {
            "name": (v.get("displayName") or v["voiceId"]).strip(),
            "voice_id": f"{VOICE_PREFIX}{v['voiceId']}",
            "created": (v.get("createTime") or "")[:10],
        }
        for v in data.get("voices", [])
    ]
    return sorted(voices, key=lambda v: v["name"].lower())


# --- text-to-speech -------------------------------------------------------

def _utf16_len(text: str) -> int:
    return len(text.encode("utf-16-le")) // 2


def split_text(text: str, limit: int = _MAX_CHARS) -> list[str]:
    """Pieces of at most `limit`, cut at a line end, else a sentence end, else
    a comma, else a space."""
    pieces = []
    rest = text.strip()
    while _utf16_len(rest) > limit:
        window = rest[:limit]
        while _utf16_len(window) > limit:
            window = window[:-1]
        cut = 0
        for pattern in (r"\n+", r"[.!?…]+[\"'”’»)\]]*\s", r"[,;:]\s", r"\s"):
            ends = [m.end() for m in re.finditer(pattern, window)]
            # A cut in the first half would leave a needlessly tiny piece.
            if ends and (ends[-1] >= len(window) // 2 or pattern == r"\s"):
                cut = ends[-1]
                break
        cut = cut or len(window)
        pieces.append(rest[:cut].strip())
        rest = rest[cut:].strip()
    if rest:
        pieces.append(rest)
    return pieces


def _merge_tts_tokens(alignment: dict, offset: float) -> list[dict]:
    """The API times words, spaces and punctuation as separate tokens; glue
    them back into whitespace-separated words ("cabo" + "," -> "cabo,"),
    timed by the spoken part only."""
    words: list[dict] = []
    current: dict | None = None
    spoken = False
    for token, start, end in zip(alignment.get("words", []), alignment.get("wordStartTimeSeconds", []),
                                 alignment.get("wordEndTimeSeconds", [])):
        for part in re.findall(r"\s+|\S+", token):
            if part.isspace():
                current = None
                continue
            is_spoken = bool(re.search(r"\w", part))
            if current is None:
                current = {"text": part, "start": start + offset, "end": end + offset, "type": "word"}
                words.append(current)
                spoken = is_spoken
                continue
            current["text"] += part
            if is_spoken:
                if not spoken:
                    current["start"] = start + offset
                    spoken = True
                current["end"] = end + offset
    # A stand-alone dash or "..." isn't a word; keep its punctuation on the previous one.
    merged: list[dict] = []
    for w in words:
        if re.search(r"\w", w["text"]) or not merged:
            merged.append(w)
        else:
            merged[-1]["text"] += w["text"]
    return merged


def generate_speech(api_key: str, text: str, voice_id: str, out_path: Path,
                    speed: float = 1.0, language_boost: str | None = None) -> dict:
    """Writes the mp3 to out_path and returns its transcript, with word times,
    in the format transcribe.py stores: the API knows exactly what it said and
    when, so there's nothing left to transcribe."""
    if not SPEED_MIN <= speed <= SPEED_MAX:
        raise ValueError(f"velocidade fora do limite da Inworld ({SPEED_MIN} a {SPEED_MAX}): {speed}")
    if not text.strip():
        raise ValueError("texto vazio")

    language = _TTS_LANGUAGES.get(language_boost or "") or _STT_LANGUAGES.get(language_boost or "")
    frames: list[bytes] = []
    wav_format: tuple[int, int, int] | None = None
    words: list[dict] = []
    offset = 0.0
    for piece in split_text(text, int(_MAX_CHARS * min(1.0, speed))):
        body = {
            "text": piece,
            "voiceId": voice_id.removeprefix(VOICE_PREFIX),
            "modelId": TTS_MODEL,
            "timestampType": "WORD",
            "audioConfig": {"audioEncoding": "WAV", "sampleRateHertz": _SAMPLE_RATE, "speakingRate": speed},
        }
        if language:
            body["language"] = language
        data = _request("POST", "/tts/v1/voice", api_key, 300, json=body)
        with wave.open(io.BytesIO(base64.b64decode(data["audioContent"]))) as wav:
            this_format = (wav.getnchannels(), wav.getsampwidth(), wav.getframerate())
            # Counted from the bytes: a streamed WAV header can lie about its length.
            pcm = wav.readframes(wav.getnframes())
        if wav_format not in (None, this_format):
            raise InworldError(f"Inworld devolveu áudios em formatos diferentes: {wav_format} e {this_format}")
        wav_format = this_format
        frames.append(pcm)
        words += _merge_tts_tokens((data.get("timestampInfo") or {}).get("wordAlignment") or {}, offset)
        channels, width, rate = this_format
        offset += len(pcm) / (channels * width * rate)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        joined = Path(tmp) / "joined.wav"
        with wave.open(str(joined), "wb") as out:
            out.setnchannels(wav_format[0])
            out.setsampwidth(wav_format[1])
            out.setframerate(wav_format[2])
            out.writeframes(b"".join(frames))
        subprocess.run(["ffmpeg", "-y", "-i", str(joined), "-c:a", "libmp3lame", "-b:a", "256k", str(out_path)],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    return {
        "language_code": language,
        "text": " ".join(w["text"] for w in words),
        "audio_duration_secs": round(offset, 3),
        "words": words,
        "source": TTS_MODEL,
    }


# --- speech-to-text -------------------------------------------------------

def _letters(text: str) -> str:
    return "".join(c for c in text.lower() if c.isalnum())


def _restore_punctuation(transcript: str, words: list[dict]) -> list[dict]:
    """STT words come bare ("tanto"), only the full transcript has "tanto.".
    The sync step ends sentences on that punctuation, so take the text from
    the transcript and the times from the words."""
    tokens: list[str] = []
    for token in transcript.split():
        if _letters(token) or not tokens:
            tokens.append(token)
        else:
            tokens[-1] += token
    owner = [i for i, w in enumerate(words) for _ in _letters(w["text"])]
    if "".join(_letters(t) for t in tokens) != "".join(_letters(w["text"]) for w in words):
        # Should be the same speech; if not, the bare words are still right.
        return _punctuate_matching(tokens, words)
    out = []
    pos = 0
    for token in tokens:
        size = len(_letters(token))
        if not size:
            continue
        first, last = words[owner[pos]], words[owner[pos + size - 1]]
        out.append({**first, "text": token, "end": last["end"]})
        pos += size
    return out


def _punctuate_matching(tokens: list[str], words: list[dict]) -> list[dict]:
    from difflib import SequenceMatcher

    out = [dict(w) for w in words]
    matcher = SequenceMatcher(None, [_letters(w["text"]) for w in words], [_letters(t) for t in tokens], autojunk=False)
    for block in matcher.get_matching_blocks():
        for k in range(block.size):
            out[block.a + k]["text"] = tokens[block.b + k]
    return out


def transcribe(api_key: str, audio_path: Path, language_boost: str | None = None) -> dict:
    """One request (the API takes about 16 MB). Times are in seconds."""
    model, language = STT_MODEL, _STT_LANGUAGES.get(language_boost or "")
    if language is None and language_boost in _STT_FALLBACK_LANGUAGES:
        model, language = STT_FALLBACK_MODEL, _STT_FALLBACK_LANGUAGES[language_boost]
    cfg = {"modelId": model, "audioEncoding": "MP3", "includeWordTimestamps": True}
    if language:
        cfg["language"] = language
    data = _request("POST", "/stt/v1/transcribe", api_key, 600, json={
        "transcribeConfig": cfg,
        "audioData": {"content": base64.b64encode(audio_path.read_bytes()).decode()},
    })
    result = data.get("transcription") or {}
    text = (result.get("transcript") or "").strip()
    words = [
        {"text": w["word"].strip(), "start": w["startTimeMs"] / 1000, "end": w["endTimeMs"] / 1000, "type": "word"}
        for w in result.get("wordTimestamps") or [] if w["word"].strip()
    ]
    return {"language_code": language, "text": text, "words": _restore_punctuation(text, words), "source": model}
