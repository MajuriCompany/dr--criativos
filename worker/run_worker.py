"""Main worker loop: claim a pending job from Upstash, run the matching
pipeline step(s) using the local files in EDICAO_VIDEOS_ROOT, report status
back. Nothing here ever uploads media anywhere — only text (job params/
status) crosses the network, via Upstash.

Run with: python run_worker.py  (or double-click start_worker.bat)
"""
from __future__ import annotations

import json
import msvcrt
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path
from typing import BinaryIO

import config
from jobs import (add_artifact, claim_job, mark_done, mark_error,
                   push_recent, report_progress, sweep_stale_processing_jobs)
from pipeline import capcut_draft, catalog, cut_silence as cut_silence_pipeline
from pipeline import render as render_pipeline
from pipeline import inworld, sync_takes, transcribe, tts
from upstash_client import Upstash

WORKER_ID = f"{socket.gethostname()}:{uuid.uuid4().hex[:8]}"
SINGLE_INSTANCE_LOCK_FILE = Path(tempfile.gettempdir()) / "painel_corte_sincronia_worker.lock"


def _ffprobe_duration(path: Path) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
        capture_output=True, text=True, check=True,
    )
    return float(out.stdout.strip())


def _take_durations(expert_dir: Path) -> dict[str, float]:
    # pycapcut-sourced, not ffprobe — see capcut_draft.probe_duration's
    # docstring for why: keeping this the single source of truth for how
    # much of a take sync_takes.py can allocate is what makes the CapCut
    # draft's video track land exactly on the audio track's total,
    # instead of drifting short by however much ffprobe over-reported.
    durations = {}
    for f in sorted(expert_dir.glob("*.mp4")):
        durations[f.stem] = capcut_draft.probe_duration(f)
    if not durations:
        # Without this, an empty dict silently reaches sync_takes.py's
        # compute_pieces(), which crashes on `max(take_durations.values())`
        # with a bare "max() iterable argument is empty" — real case: takes
        # existed on disk but nested under a subfolder (e.g.
        # "Obediencia/VSL/...") instead of directly in the expert folder,
        # which this glob (deliberately non-recursive — see
        # scan_expert_folders in catalog.py) never sees. Surface it as an
        # actionable message instead of that traceback.
        raise RuntimeError(
            f"[capcut_draft_erro] nenhum vídeo .mp4 encontrado direto na pasta do expert "
            f"({expert_dir}) — os takes precisam estar soltos nessa pasta, não em subpastas."
        )
    return durations


def _sanitize_filename(name: str, fallback: str) -> str:
    stem = Path(name).stem.strip() if name else ""
    stem = re.sub(r"[^A-Za-z0-9_-]+", "_", stem).strip("_")
    return stem or fallback


def _base_name_for_rel_path(rel: str) -> str:
    """Turn a (possibly subfolder-qualified) source filename like
    'nivel1/audio.mp3' into a flat, collision-resistant base name
    ('nivel1_audio') used to namespace edit/ outputs for that source."""
    flat = str(Path(rel).with_suffix("")).replace("\\", "/").replace("/", "_")
    return _sanitize_filename(flat, "audio")


_CUT_SUFFIX = "_CORTADO"


def _clean_stem(audio: Path) -> str:
    """'AD14_CORTADO' -> 'AD14': picking the already-cut copy should reuse
    (and name outputs after) the original audio's cut."""
    stem = audio.stem
    return stem[: -len(_CUT_SUFFIX)] if stem.endswith(_CUT_SUFFIX) and len(stem) > len(_CUT_SUFFIX) else stem


def _find_existing_cut(ad_dir: Path, rel: str) -> tuple[Path, Path, Path] | None:
    """Cut results live in one of two places: <ad>/edit/<flattened rel> (Cortar
    Silêncio tab) or <audio's folder>/edit/<stem> (Fluxo Completo, and the
    Sincronizar queue). Checks both, so a queued sync reuses a cut instead of
    paying to transcribe again. If both exist the newest wins, so a redone cut
    is never shadowed by the old one. A cut older than its audio is ignored
    (the audio was regenerated under the same name since)."""
    source = ad_dir / rel
    found = []
    candidates = [(ad_dir, _base_name_for_rel_path(rel)), (source.parent, source.stem),
                  (source.parent, _clean_stem(source))]
    for folder, base in candidates:
        final_mp3, sentences_json, kept_ranges_json = catalog.resolve_cut_result(folder, base)
        if not (final_mp3.exists() and sentences_json.exists()):
            continue
        if source.exists() and final_mp3.stat().st_mtime < source.stat().st_mtime:
            continue
        found.append((final_mp3, sentences_json, kept_ranges_json))
    return max(found, key=lambda cut: cut[0].stat().st_mtime, default=None)


def _uncut_audio(source: Path) -> Path:
    """The original behind a "_CORTADO" pick. Redoing a cut needs it: what the
    old cut removed can't be recovered from the cut copy."""
    if _clean_stem(source) == source.stem:
        return source
    for ext in (".mp3", ".wav", ".m4a"):
        original = source.with_name(_clean_stem(source) + ext)
        if original.exists():
            return original
    raise FileNotFoundError(
        f"[capcut_draft_erro] para refazer o corte preciso do áudio original, e não achei "
        f"{_clean_stem(source)} ao lado de {source.name}."
    )


def run_voice_cut_step(up: Upstash, job: dict, source: Path, voice_id: str) -> dict:
    """Cuts (again) with the settings of the voice the user picked. Same
    layout as Fluxo Completo, next to the audio, so it replaces that audio's
    previous cut and reuses its transcript."""
    audio = _uncut_audio(source)
    return run_cut_silence_step(
        up, job, audio.parent, audio, audio.stem,
        publish_final_as=audio.with_name(f"{audio.stem}{_CUT_SUFFIX}.mp3"),
        voice_id=voice_id,
    )


def run_tts_step(up: Upstash, job: dict, ad_dir: Path) -> Path:
    p = job["params"]["tts"]
    provider = "Inworld" if inworld.is_inworld_voice(p["voice_id"]) else "MiniMax"
    report_progress(up, job, "tts", f"gerando áudio via {provider}...")
    filename = _sanitize_filename(p.get("filename", ""), "raw_tts")
    out_path = ad_dir / f"{filename}.mp3"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    if provider == "Inworld":
        transcript = inworld.generate_speech(
            config.inworld_api_key(), p["text"], p["voice_id"], out_path,
            speed=p.get("speed", 1.0), language_boost=p.get("language_boost"),
        )
        # Saved where the cut step looks for a cached transcript, so it
        # doesn't pay to transcribe audio whose words are already timed.
        transcribe.save_transcript(ad_dir / "edit", out_path.stem, transcript)
    else:
        tts.generate_speech(
            config.minimax_api_key(), p["text"], p["voice_id"], out_path,
            speed=p.get("speed", 1.0), emotion=p.get("emotion") or None, language_boost=p.get("language_boost"),
        )
    add_artifact(up, job, str(out_path))
    return out_path


def run_cut_silence_step(up: Upstash, job: dict, ad_dir: Path, source_audio: Path,
                          base_name: str | None = None,
                          publish_final_as: Path | None = None,
                          voice_id: str | None = None,
                          language_boost: str | None = None) -> dict:
    base_name = base_name or source_audio.stem
    report_progress(up, job, "cut_silence", "transcrevendo áudio...")
    edit_dir = ad_dir / "edit"
    edit_dir.mkdir(parents=True, exist_ok=True)
    # language_boost: only known in the pipeline flow (same as voice_id) —
    # the language the TTS step was told to speak, so the transcription
    # doesn't have to guess it. None/"auto" keeps auto-detect.
    transcript_path = transcribe.transcribe_one(
        source_audio, edit_dir, config.inworld_api_key(), cache_key=base_name,
        language_boost=language_boost,
    )

    report_progress(up, job, "cut_silence", "cortando silêncio...")
    # voice_id: known in the pipeline flow (the TTS step just used it) or
    # picked by the user in "Cortar Silêncio"/"Sincronizar" (see
    # run_voice_cut_step). None cuts with the defaults.
    result = cut_silence_pipeline.cut_silence(source_audio, transcript_path, edit_dir, base_name, voice_id=voice_id)

    # publish_final_as (Fluxo Completo only): the edit/ copy is internal
    # working state — sentences.json/kept_ranges.json there still matter
    # for sync_takes.py downstream — but the user-facing deliverable they
    # asked to land directly in their chosen folder is this copy.
    if publish_final_as:
        publish_final_as.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(result["final_mp3"], publish_final_as)
        add_artifact(up, job, str(publish_final_as))
    else:
        add_artifact(up, job, str(result["final_mp3"]))
    return result


def run_sync_step(up: Upstash, job: dict, ad_dir: Path, expert_folder: str,
                   sentences_json: Path, final_mp3: Path,
                   kept_ranges_json: Path | None = None, base_name: str | None = None,
                   raw_audio_path: Path | None = None,
                   out_video_override: Path | None = None,
                   generate_draft: bool = True,
                   append_to_draft_name: str | None = None) -> Path:
    report_progress(up, job, "sync", "montando EDL de sincronização...")
    expert_dir = catalog.resolve_expert_dir(config.EDICAO_VIDEOS_ROOT, expert_folder)
    if not expert_dir.is_dir():
        raise FileNotFoundError(f"expert folder not found: {expert_folder}")

    take_durations = _take_durations(expert_dir)
    sources = {label: str(expert_dir / f"{label}.mp4") for label in take_durations}
    sentences = json.loads(sentences_json.read_text(encoding="utf-8"))
    total_duration = _ffprobe_duration(final_mp3)

    edl = sync_takes.build_sync_edl(sentences, sources, take_durations, total_duration, str(final_mp3))

    report_progress(up, job, "sync", "renderizando vídeo final...")
    edit_dir = ad_dir / "edit"
    out_video = out_video_override or (ad_dir / "final_sincronizado.mp4")
    render_result = render_pipeline.render_video(edl, edit_dir, out_video)

    drift = abs(render_result["final_duration"] - total_duration)
    if drift > 0.5:
        raise RuntimeError(
            f"vídeo renderizado ({render_result['final_duration']:.2f}s) não bate com "
            f"o áudio ({total_duration:.2f}s) — diferença de {drift:.2f}s, algo deu "
            f"errado na montagem da EDL"
        )

    add_artifact(up, job, str(out_video))

    if generate_draft and raw_audio_path and kept_ranges_json and kept_ranges_json.exists():
        report_progress(up, job, "sync", "gerando draft do CapCut...")
        kept_ranges = [tuple(r) for r in json.loads(kept_ranges_json.read_text(encoding="utf-8"))]
        try:
            if append_to_draft_name:
                # Continuation of an existing project (e.g. Part 2 of the
                # same CTV/VSL) — lands in the SAME CapCut draft, appended
                # after whatever's already there, not a fresh one.
                draft_path = capcut_draft.append_to_draft(
                    append_to_draft_name, config.CAPCUT_DRAFTS_ROOT, raw_audio_path, kept_ranges, edl,
                )
            else:
                # Same name the user typed in "Nome do arquivo de áudio a
                # gerar" (base_name already IS that value in the pipeline
                # flow — see run_tts_step/_sanitize_filename) — no
                # ad-folder prefix or "_auto" suffix, per explicit
                # request. Two different ads sharing that exact filename
                # would overwrite each other's draft in CapCut's single
                # shared drafts folder; accepted tradeoff for the simpler
                # name.
                draft_name = base_name or final_mp3.stem
                draft_path = capcut_draft.build_draft(
                    draft_name, config.CAPCUT_DRAFTS_ROOT, raw_audio_path, kept_ranges, edl,
                )
            add_artifact(up, job, str(draft_path))
        except Exception as exc:
            # A bonus artifact, not the job's main output — a CapCut/pycapcut
            # hiccup here shouldn't fail a sync that otherwise succeeded.
            report_progress(up, job, "sync", f"aviso: draft do CapCut falhou ({exc})")

    return out_video


def run_sync_from_capcut_step(up: Upstash, job: dict, draft_name: str, expert_folder: str) -> Path:
    """Adds a video sync track directly onto a CapCut draft the user cut
    themselves (Sincronizar tab's "escolher projeto do CapCut" option) —
    reads the audio ALREADY placed on that draft's own voice track
    (capcut_draft.read_existing_audio_track) instead of running our own
    cut_silence on some source file, then adds the video track on top
    without touching that audio at all. No standalone .mp4 is produced —
    the only output is the draft itself; the user exports from CapCut.

    A draft can be several source audio files concatenated back to back
    (e.g. Part 1 + Part 2 of the same VSL dragged into one project) —
    grouped here into contiguous same-source-file runs ("parts"), each
    transcribed/mapped through its OWN kept ranges independently, then
    stitched into one sentence list spanning the whole draft timeline
    before handing off to sync_takes.py exactly like every other sync
    path does."""
    report_progress(up, job, "sync", "lendo áudio já cortado no draft do CapCut...")
    segs = capcut_draft.read_existing_audio_track(draft_name, config.CAPCUT_DRAFTS_ROOT, config.EDICAO_VIDEOS_ROOT)

    parts: list[dict] = []
    for seg in segs:
        if parts and parts[-1]["path"] == seg["path"]:
            parts[-1]["segs"].append(seg)
        else:
            parts.append({"path": seg["path"], "segs": [seg]})

    expert_dir = catalog.resolve_expert_dir(config.EDICAO_VIDEOS_ROOT, expert_folder)
    if not expert_dir.is_dir():
        raise FileNotFoundError(f"expert folder not found: {expert_folder}")
    take_durations = _take_durations(expert_dir)
    sources = {label: str(expert_dir / f"{label}.mp4") for label in take_durations}

    all_sentences: list[dict] = []
    for part in parts:
        audio_path = Path(part["path"])
        edit_dir = audio_path.parent / "edit"
        report_progress(up, job, "sync", f"transcrevendo {audio_path.name}...")
        transcript_path = transcribe.transcribe_one(
            audio_path, edit_dir, config.inworld_api_key(), cache_key=audio_path.stem,
        )
        data = json.loads(transcript_path.read_text(encoding="utf-8"))
        words = [w for w in data["words"] if w.get("type") == "word"]
        kept_ranges_local = [(s["source_start"], s["source_end"]) for s in part["segs"]]
        source_total = _ffprobe_duration(audio_path)
        part_offset = part["segs"][0]["target_start"]
        sent = cut_silence_pipeline.sentences_from_kept_ranges(
            words, kept_ranges_local, source_total, new_offset=part_offset,
        )
        all_sentences.extend(sent)

    audio_total = segs[-1]["target_end"]
    report_progress(up, job, "sync", "montando EDL de sincronização...")
    edl = sync_takes.build_sync_edl(all_sentences, sources, take_durations, audio_total, "n/a")

    audio_bounds_us = [0] + [round(s["target_end"] * 1_000_000) for s in segs]
    audio_total_us = round(audio_total * 1_000_000)
    report_progress(up, job, "sync", "adicionando sincronia no draft do CapCut...")
    draft_path = capcut_draft.add_video_sync_to_existing_draft(
        draft_name, config.CAPCUT_DRAFTS_ROOT, edl, audio_bounds_us, audio_total_us,
    )
    add_artifact(up, job, str(draft_path))
    return draft_path


def run_add_voice_step(up: Upstash, job: dict) -> None:
    p = job["params"]["voice"]
    report_progress(up, job, "add_voice", "salvando voz em tts/voices.md...")
    voices_path = config.EDICAO_VIDEOS_ROOT / "tts" / "voices.md"
    created = time.strftime("%Y-%m-%d", time.gmtime())
    catalog.append_voice(voices_path, p["name"], p["voice_id"], created)
    add_artifact(up, job, str(voices_path))


def run_delete_voice_step(up: Upstash, job: dict) -> None:
    voice_id = job["params"]["delete_voice_id"]
    report_progress(up, job, "delete_voice", "removendo voz de tts/voices.md...")
    voices_path = config.EDICAO_VIDEOS_ROOT / "tts" / "voices.md"
    catalog.remove_voice(voices_path, voice_id)
    add_artifact(up, job, str(voices_path))


def run_job(up: Upstash, job: dict) -> None:
    job_type = job["type"]
    params = job["params"]
    ad_folder = params.get("ad_folder")
    ad_dir = config.EDICAO_VIDEOS_ROOT / ad_folder if ad_folder else None

    if job_type == "add_voice":
        run_add_voice_step(up, job)

    elif job_type == "delete_voice":
        run_delete_voice_step(up, job)

    elif job_type == "tts":
        run_tts_step(up, job, ad_dir)

    elif job_type == "cut_silence":
        rel = params["audio_filename"]
        source_audio = ad_dir / rel
        if params.get("cut_voice_id"):
            run_voice_cut_step(up, job, source_audio, params["cut_voice_id"])
        else:
            run_cut_silence_step(up, job, ad_dir, source_audio, _base_name_for_rel_path(rel))

    elif job_type == "sync":
        rel = params["audio_filename"]
        source_audio = ad_dir / rel
        base_name = _base_name_for_rel_path(rel)
        # batch: sent by the Sincronizar queue (several audios, often from the
        # same folder) — so the video can't use the shared
        # final_sincronizado.mp4 name, and an audio never cut gets cut here
        # instead of failing the whole queue item. Like the Fluxo Completo
        # batch, it skips the CapCut draft.
        batch = bool(params.get("batch"))
        cut_voice_id = params.get("cut_voice_id")
        found = None if cut_voice_id else _find_existing_cut(ad_dir, rel)
        if cut_voice_id:
            # A picked voice means "redo the cut", even if one exists.
            cut = run_voice_cut_step(up, job, source_audio, cut_voice_id)
            final_mp3, sentences_json, kept_ranges_json = cut["final_mp3"], cut["sentences_json"], cut["kept_ranges_json"]
        elif found:
            final_mp3, sentences_json, kept_ranges_json = found
        elif not batch:
            _, sentences_json, _ = catalog.resolve_cut_result(ad_dir, base_name)
            raise FileNotFoundError(
                f"esse áudio ainda não foi cortado — rode \"Cortar Silêncio\" nele primeiro "
                f"(esperava encontrar {sentences_json.name} em edit/)"
            )
        else:
            # Cut next to the audio, same layout as Fluxo Completo, so a later
            # sync of this audio finds it via _find_existing_cut.
            cut = run_cut_silence_step(up, job, source_audio.parent, source_audio, _clean_stem(source_audio))
            final_mp3, sentences_json, kept_ranges_json = cut["final_mp3"], cut["sentences_json"], cut["kept_ranges_json"]
        out_video = source_audio.parent / f"{_clean_stem(source_audio)}_SINCRONIZADO.mp4"
        run_sync_step(up, job, ad_dir, params["expert_folder"], sentences_json, final_mp3,
                      kept_ranges_json, base_name, source_audio,
                      out_video_override=out_video if batch else None,
                      generate_draft=not batch)

    elif job_type == "sync_from_capcut":
        run_sync_from_capcut_step(up, job, params["capcut_draft_name"], params["expert_folder"])

    elif job_type == "cut_and_sync":
        # "Cortar Silêncio" tab's combined option — same two steps as
        # "pipeline", minus the TTS step: starts from an existing audio
        # file (not freshly generated). Reuses pipeline's
        # _CORTADO/_SINCRONIZADO naming for consistency. With a voice picked,
        # everything lands next to the audio, replacing its previous versions.
        rel = params["audio_filename"]
        source_audio = ad_dir / rel
        base_name = _base_name_for_rel_path(rel)
        output_dir = ad_dir
        if params.get("cut_voice_id"):
            source_audio = _uncut_audio(source_audio)
            output_dir, base_name = source_audio.parent, source_audio.stem
            cut_result = run_voice_cut_step(up, job, source_audio, params["cut_voice_id"])
        else:
            cut_result = run_cut_silence_step(
                up, job, ad_dir, source_audio, base_name,
                publish_final_as=ad_dir / f"{base_name}_CORTADO.mp3",
            )
        run_sync_step(up, job, output_dir, params["expert_folder"],
                      cut_result["sentences_json"], cut_result["final_mp3"],
                      cut_result["kept_ranges_json"], base_name, source_audio,
                      out_video_override=output_dir / f"{base_name}_SINCRONIZADO.mp4",
                      generate_draft=params.get("generate_capcut_draft", True),
                      append_to_draft_name=(params.get("capcut_append_to") or "").strip() or None)

    elif job_type == "pipeline":
        # "subfolder" (pasta dentro de pasta, e.g. "AD14" or "AD14/variant1")
        # makes this run's whole output — raw audio, cut audio, synced
        # video, and the edit/ working files — live together under one
        # folder the user picked, instead of scattered flat in ad_dir with
        # a fixed "final_sincronizado.mp4" name that collides across runs.
        subfolder = (params.get("subfolder") or "").strip()
        output_dir = (ad_dir / subfolder) if subfolder else ad_dir

        raw_tts = run_tts_step(up, job, output_dir)
        base_name = raw_tts.stem
        cut_result = run_cut_silence_step(
            up, job, output_dir, raw_tts, base_name,
            publish_final_as=output_dir / f"{base_name}_CORTADO.mp3",
            voice_id=params["tts"]["voice_id"],
            language_boost=params["tts"].get("language_boost"),
        )
        run_sync_step(up, job, output_dir, params["expert_folder"],
                      cut_result["sentences_json"], cut_result["final_mp3"],
                      cut_result["kept_ranges_json"], base_name, raw_tts,
                      out_video_override=output_dir / f"{base_name}_SINCRONIZADO.mp4",
                      generate_draft=params.get("generate_capcut_draft", True),
                      append_to_draft_name=(params.get("capcut_append_to") or "").strip() or None)

    else:
        raise ValueError(f"unknown job type: {job_type}")


def _claim_single_instance_lock() -> BinaryIO:
    """Holding this lock is what guarantees one ad at a time: a second worker
    window would otherwise run a job in parallel, and its startup sweep would
    mark the first window's running job as failed. Windows releases it
    however this process dies, so a crash can't leave a stale lock behind.
    The caller must keep the returned file open."""
    lock = SINGLE_INSTANCE_LOCK_FILE.open("a+b")
    lock.seek(0)
    try:
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        print("Já existe um worker rodando neste PC — feche esta janela e use a outra.")
        sys.exit(1)
    return lock


def main_loop() -> None:
    url, token = config.upstash_credentials()
    up = Upstash(url, token)
    instance_lock = _claim_single_instance_lock()  # noqa: F841 — held for the process lifetime

    swept = sweep_stale_processing_jobs(up)
    if swept:
        print(f"marcados como erro (worker anterior travou no meio): {swept}")

    print(f"worker rodando ({WORKER_ID}), aguardando jobs a cada {config.POLL_INTERVAL_S}s...")
    last_catalog_push = 0.0
    inworld_voices: list[dict] = []

    def push_catalog() -> None:
        nonlocal inworld_voices
        # Voices cloned on Inworld's site show up by themselves. If the list
        # can't be fetched, keep the last one: the folders still refresh.
        try:
            inworld_voices = inworld.list_custom_voices(config.inworld_api_key())
        except (Exception, SystemExit) as exc:  # noqa: BLE001
            print(f"não consegui listar as vozes da Inworld: {exc}")
        cat = catalog.build_catalog(config.EDICAO_VIDEOS_ROOT, config.CAPCUT_DRAFTS_ROOT)
        up.set("catalog:ads", json.dumps(cat["ads"]))
        up.set("catalog:experts", json.dumps(cat["experts"]))
        up.set("catalog:voices", json.dumps(inworld_voices + cat["voices"], ensure_ascii=False))
        up.set("catalog:ad_tree", json.dumps(cat["ad_tree"]))
        up.set("catalog:capcut_drafts", json.dumps(cat["capcut_drafts"]))
        up.set("catalog:updated_at", time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))

    def refresh_catalog_if_due() -> None:
        nonlocal last_catalog_push
        # Manual "atualizar" button on the panel sets this key; honored on the
        # next poll (<=10s) instead of waiting for the idle 60s auto-rescan.
        if up.get("catalog:refresh_requested"):
            up.delete("catalog:refresh_requested")
            push_catalog()
            last_catalog_push = time.time()
        elif time.time() - last_catalog_push > config.CATALOG_REFRESH_INTERVAL_S:
            push_catalog()
            last_catalog_push = time.time()

    while True:
        # Nothing in here may end the loop: whatever goes wrong with one
        # job, the catalog or the network, the rest of the queue still runs.
        try:
            job = claim_job(up, WORKER_ID)
            if job:
                push_recent(up, job["id"])
                print(f"[{job['id']}] iniciando ({job['type']})")
                try:
                    run_job(up, job)
                    mark_done(up, job)
                    print(f"[{job['id']}] concluído")
                # SystemExit: config._require()'s way of reporting a missing key.
                except (Exception, SystemExit) as exc:  # noqa: BLE001 — surfaced to the UI, not swallowed silently
                    step = job.get("progress", {}).get("step", job["type"])
                    mark_error(up, job, exc, step)
                    print(f"[{job['id']}] ERRO em '{step}': {exc}")

            # Between jobs too, not only when idle: during a long queue the
            # panel still needs to learn about the folders that just appeared.
            refresh_catalog_if_due()
        except Exception as exc:  # noqa: BLE001
            print(f"erro no loop do worker, continuando: {exc}")
            job = None

        if not job:
            time.sleep(config.POLL_INTERVAL_S)


if __name__ == "__main__":
    try:
        main_loop()
    except KeyboardInterrupt:
        print("\nworker encerrado.")
        sys.exit(0)
