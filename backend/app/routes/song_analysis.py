"""Per-song and batch audio analysis HTTP routes (vocal profile v2, Key/BPM, ReplayGain, 3-stem queue upgrades & vocal swap)."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
import logging
import time
import uuid
from pathlib import Path
from typing import Any, Dict, Literal, Optional

from fastapi import APIRouter, Body, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from app.routes._song_lookup import locate_song as _locate
from app.services.analysis import pitch_guide
from app.services.analysis.batch import analysis as batch_analysis
from app.services.analysis import batch as batch_tools
from app.services.catalog import service as library
from app.services.separation import pipeline as separator_service
from app.services.analysis.batch.registry import spawn_thread_task
from app.services.core.power_guard import (
    background_worker_priority,
    configure_worker_cpu_threads,
    run_in_heavy_executor,
)
from app.services.separation.queue_manager import queue_manager
from app.services.separation.runtime import batch_gpu_use, wait_while_separating
from app.services.config.settings import find_song_directory, get_analysis_karaoke_split
from app.services.media.tagging import read_display_names, write_tags
from app.services.analysis.vocal_analysis import analyze_and_save_track_metadata
from app.tasks import clear_task_control

logger = logging.getLogger(__name__)
router = APIRouter()

_single_song_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="kanta-song-analysis")


def shutdown_song_analysis_executor() -> None:
    _single_song_executor.shutdown(wait=False)


class SongTarget(BaseModel):
    artist: str
    album: str
    title: str


class SongAnalysisOptions(BaseModel):
    vocal_range: bool = True
    musical_key: bool = False
    bpm: bool = False
    replaygain: bool = False
    save_karaoke_stems: bool = False


class BatchSongAnalysisOptions(SongAnalysisOptions):
    missing_only: bool = True
    songs: Optional[list[SongTarget]] = None
    source_scope: Literal["all", "studio", "midi"] = "all"


def _validate_analysis_options(options: SongAnalysisOptions) -> None:
    if not any(
        (
            options.vocal_range,
            options.musical_key,
            options.bpm,
            options.replaygain,
            options.save_karaoke_stems,
        )
    ):
        raise HTTPException(status_code=400, detail="Select at least one analysis or stem upgrade.")


def _run_low_priority(fn, *args, **kwargs):
    configure_worker_cpu_threads()
    with background_worker_priority():
        return fn(*args, **kwargs)


def _run_single_song_vocals(
    song_dir: Path,
    *,
    allow_karaoke_split: bool,
    bpm: Optional[float],
) -> Optional[dict[str, Any]]:
    """Run single-song vocal analysis at low OS priority and coordinate GPU usage with Queue Separation."""
    configure_worker_cpu_threads()
    with background_worker_priority():
        primary, _, _ = batch_analysis.find_vocal_stems(song_dir)
        has_lead = primary is not None and "(lead vocals)" in primary.stem.casefold()
        needs_gpu_split = allow_karaoke_split and not has_lead
        if not needs_gpu_split:
            return separator_service.analyze_song_vocals(
                song_dir,
                allow_karaoke_split=False,
                bpm=bpm,
            )

        wait_while_separating()
        with batch_gpu_use():
            return separator_service.analyze_song_vocals(
                song_dir,
                allow_karaoke_split=True,
                bpm=bpm,
            )


def _swap_lead_and_backing_files(song_dir: Path) -> tuple[str, str]:
    """Atomically swap (Lead Vocals) and (Backing Vocals) filenames and internal title tags."""
    primary, _, backing = batch_analysis.find_vocal_stems(song_dir)
    if (
        primary is None
        or backing is None
        or "(lead vocals)" not in primary.stem.casefold()
        or "(backing vocals)" not in backing.stem.casefold()
    ):
        raise HTTPException(
            status_code=409,
            detail="Song must have both (Lead Vocals) and (Backing Vocals) stems to swap.",
        )

    title_prefix = song_dir.name
    old_lead_ext = primary.suffix
    old_backing_ext = backing.suffix

    new_lead_path = primary.with_name(f"{title_prefix} (Lead Vocals){old_backing_ext}")
    new_backing_path = backing.with_name(f"{title_prefix} (Backing Vocals){old_lead_ext}")

    tmp_lead = primary.with_name(f".swap_lead_{uuid.uuid4().hex[:8]}{old_lead_ext}")
    tmp_backing = backing.with_name(f".swap_backing_{uuid.uuid4().hex[:8]}{old_backing_ext}")

    primary.rename(tmp_lead)
    try:
        backing.rename(tmp_backing)
        tmp_backing.rename(new_lead_path)
        tmp_lead.rename(new_backing_path)
    except Exception:
        if tmp_backing.exists() and not backing.exists():
            tmp_backing.rename(backing)
        if tmp_lead.exists() and not primary.exists():
            tmp_lead.rename(primary)
        raise

    ref = library.reference_audio(song_dir)
    base_title = (read_display_names(ref).get("title") if ref else None) or title_prefix
    for target_file, suffix_label in (
        (new_lead_path, "Lead Vocals"),
        (new_backing_path, "Backing Vocals"),
    ):
        try:
            write_tags(target_file, {"title": f"{base_title} ({suffix_label})"})
        except Exception:
            pass

    return new_lead_path.name, new_backing_path.name


def _scan_karaoke_upgrade_candidates(
    target_songs: Optional[list[dict[str, str]]],
    missing_only: bool,
) -> tuple[list[dict[str, Any]], int]:
    """Off-event-loop studio-only pre-scan for 3-stem karaoke upgrade candidates."""
    rows = batch_analysis._filter_target_records(
        library.list_analysis_records(source_scope="studio"),
        target_songs,
    )
    total_studio_targets = sum(1 for r in rows if not r.get("is_midi_only"))
    candidates: list[dict[str, Any]] = []
    for record in rows:
        if record.get("is_midi_only"):
            continue
        song_dir = Path(record["path"])
        if missing_only and batch_analysis.has_karaoke_vocal_stems(song_dir):
            continue
        primary, _, _ = batch_analysis.find_vocal_stems(song_dir)
        if primary is None:
            continue
        candidates.append(record)
    return candidates, total_studio_targets


def _run_reanalysis_entry(
    task_id: str,
    vocal_range: bool,
    musical_key: bool,
    bpm: bool,
    replaygain: bool,
    missing_only: bool,
    target_songs: Optional[list[dict[str, str]]],
    skip_vocal_paths: Optional[set[str]],
    source_scope: str = "all",
) -> None:
    batch_analysis.run_library_reanalysis(
        task_id,
        vocal_range=vocal_range,
        musical_key=musical_key,
        bpm=bpm,
        replaygain=replaygain,
        missing_only=missing_only,
        save_karaoke_stems=False,
        target_songs=target_songs,
        skip_vocal_paths=skip_vocal_paths,
        source_scope=source_scope,
    )


@router.post("/songs/reanalyze", status_code=202)
async def start_library_reanalysis(
    options: BatchSongAnalysisOptions = Body(default=BatchSongAnalysisOptions()),
) -> Dict[str, Any]:
    _validate_analysis_options(options)
    if options.songs is not None and len(options.songs) == 0:
        raise HTTPException(status_code=400, detail="Select at least one song to analyze.")

    target_songs = [s.model_dump() for s in options.songs] if options.songs else None

    # Enqueue 2-stem -> 3-stem upgrades directly into the visible Processing Queue.
    # upgrade_song_karaoke_stems() already runs post-upgrade vocal analysis on the new lead stem.
    queued_upgrades = 0
    queued_upgrade_paths: set[str] = set()
    upgrade_records: list[dict[str, Any]] = []
    total_studio_targets = 0
    if options.save_karaoke_stems and options.source_scope != "midi":
        upgrade_records, total_studio_targets = await asyncio.to_thread(
            _scan_karaoke_upgrade_candidates,
            target_songs,
            options.missing_only,
        )
        for record in upgrade_records:
            song_dir = Path(record["path"])
            raw_dur = record.get("duration_seconds")
            dur = float(raw_dur) if isinstance(raw_dur, (int, float)) and raw_dur > 0 else None
            dup = await queue_manager.add_karaoke_upgrade_item(
                task_id=str(uuid.uuid4()),
                song_dir=song_dir,
                artist=str(record["artist"]),
                album=str(record["album"]),
                title=str(record["title"]),
                raw_artist=str(record.get("display_artist") or record["artist"]),
                raw_album=str(record.get("display_album") or record["album"]),
                raw_title=str(record.get("display_title") or record["title"]),
                duration_seconds=dur,
            )
            queued_upgrade_paths.add(batch_analysis.norm_path_key(record["path"]))
            if dup is None:
                queued_upgrades += 1

    has_non_vocal_analysis = any((options.musical_key, options.bpm, options.replaygain))
    needs_remaining_vocals = options.vocal_range and (
        options.source_scope != "studio"
        or total_studio_targets > len(queued_upgrade_paths)
    )
    needs_batch_task = (
        not options.save_karaoke_stems
        or has_non_vocal_analysis
        or needs_remaining_vocals
    )

    if options.save_karaoke_stems and not needs_batch_task:
        task_id = str(uuid.uuid4())
        summary = (
            f"Queued {queued_upgrades} {'song' if queued_upgrades == 1 else 'songs'} "
            "for 3-stem separation in Processing Queue."
            if queued_upgrades
            else (
                "Selected songs are already queued for 3-stem separation."
                if queued_upgrade_paths
                else "All matching songs already have 3-stem karaoke vocals."
            )
        )
        if not batch_tools.is_batch_active("analysis"):
            claimed = batch_tools.claim_batch_task(
                "analysis",
                task_id,
                {
                    "task_id": task_id,
                    "kind": "analysis",
                    "status": "completed",
                    "progress": 100,
                    "step": summary,
                    "cancel_requested": False,
                    "created_at": time.time(),
                    "total": queued_upgrades,
                    "processed": queued_upgrades,
                    "analyzed": queued_upgrades,
                    "skipped": 0,
                    "failed": 0,
                },
            )
            if claimed:
                clear_task_control(task_id)
        return {
            "task_id": task_id,
            "status": "completed",
            "step": summary,
            "queued_upgrades": queued_upgrades,
        }

    task_id = str(uuid.uuid4())
    scope_label = (
        f"Preparing analysis for {len(target_songs)} selected "
        f"{'song' if len(target_songs) == 1 else 'songs'}..."
        if target_songs
        else "Preparing library re-analysis..."
    )
    initial = {
        "task_id": task_id,
        "kind": "analysis",
        "status": "pending",
        "progress": 0,
        "step": scope_label,
        "cancel_requested": False,
        "created_at": time.time(),
        "total": 0,
        "processed": 0,
        "analyzed": 0,
        "skipped": 0,
        "failed": 0,
    }
    if not batch_tools.claim_batch_task("analysis", task_id, initial):
        raise HTTPException(status_code=409, detail="A library analysis task is already running.")

    spawn_thread_task(
        task_id,
        _run_reanalysis_entry,
        options.vocal_range,
        options.musical_key,
        options.bpm,
        options.replaygain,
        options.missing_only,
        target_songs,
        queued_upgrade_paths or None,
        options.source_scope,
    )
    return {"task_id": task_id, "status": "pending", "queued_upgrades": queued_upgrades}


@router.get("/songs/{artist}/{album}/{title}/vocal-profile")
async def get_song_vocal_profile(artist: str, album: str, title: str) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    profile = await asyncio.to_thread(library.get_song_vocal_profile, song_dir)
    if profile is None:
        raise HTTPException(status_code=404, detail="Vocal profile not analyzed yet")
    return profile


@router.get("/songs/{artist}/{album}/{title}/pitch-guide")
async def get_song_pitch_guide(
    artist: str,
    album: str,
    title: str,
    refresh: bool = False,
    mode: Literal["audio", "midi"] = "audio",
) -> Any:
    song_dir, _, _ = _locate(artist, album, title)
    if not refresh:
        cached = await asyncio.to_thread(pitch_guide.load_current_pitch_guide, song_dir, mode)
        if cached is not None:
            return {**cached, "cached": True}
    try:
        payload = await run_in_heavy_executor(
            pitch_guide.build_and_save_pitch_guide,
            song_dir,
            refresh,
            True,
            mode,
        )
    except pitch_guide.PitchGuideDeferred:
        return JSONResponse(
            status_code=202,
            content={
                "status": "deferred",
                "reason": "separation_active",
                "retry_after_ms": 5000,
            },
            headers={"Retry-After": "5"},
        )
    except Exception as exc:
        logger.exception("[PitchGuide] Failed to extract pitch guide for %s", song_dir)
        raise HTTPException(status_code=500, detail=f"Pitch guide extraction failed: {exc}") from exc
    return {**payload, "cached": False}


@router.post("/songs/{artist}/{album}/{title}/stems/swap-vocals")
async def swap_song_vocal_stems(
    request: Request,
    artist: str,
    album: str,
    title: str,
) -> Dict[str, Any]:
    """Swap (Lead Vocals) and (Backing Vocals) stem files on disk."""
    song_dir, _, _ = _locate(artist, album, title)
    lead_name, backing_name = await asyncio.to_thread(_swap_lead_and_backing_files, song_dir)
    await asyncio.to_thread(pitch_guide.invalidate_pitch_guide, song_dir)
    library.invalidate(song_dir)
    manifest = await asyncio.to_thread(library.get_song, artist, album, title, str(request.base_url))
    return {
        "swapped": True,
        "lead_file": lead_name,
        "backing_file": backing_name,
        "song": manifest,
    }


@router.post("/songs/{artist}/{album}/{title}/vocal-range/analyze")
async def analyze_song_vocal_range(
    request: Request,
    artist: str,
    album: str,
    title: str,
    options: SongAnalysisOptions = Body(default=SongAnalysisOptions()),
) -> Dict[str, Any]:
    _validate_analysis_options(options)
    song_dir, _, _ = _locate(artist, album, title)
    vocal_range = None
    replaygain_values = None
    analysis_values = None
    karaoke_stems_saved = False
    upgrade_task_id: Optional[str] = None
    upgrade_already_queued = False
    detected_bpm: Optional[float] = None
    changed = False
    loop = asyncio.get_running_loop()

    try:
        if options.musical_key or options.bpm:
            key_path = batch_analysis.key_analysis_audio_path(song_dir) if options.musical_key else None
            bpm_path = batch_analysis.analysis_audio_path(song_dir) if options.bpm else None
            target_path = key_path or bpm_path
            if target_path is None:
                raise HTTPException(
                    status_code=409,
                    detail="Song has no vocal, master, or instrumental audio to analyze",
                )
            try:
                args = [song_dir, target_path, options.musical_key, options.bpm]
                if options.musical_key and options.bpm and bpm_path != target_path:
                    args.append(bpm_path)
                analysis_values = await loop.run_in_executor(
                    _single_song_executor,
                    _run_low_priority,
                    analyze_and_save_track_metadata,
                    *args,
                )
                if isinstance(analysis_values, dict) and analysis_values.get("bpm"):
                    detected_bpm = float(analysis_values["bpm"])
            except (OSError, ValueError, RuntimeError) as exc:
                raise HTTPException(status_code=500, detail=f"Key/BPM analysis failed: {exc}") from exc
            changed = True

        if options.save_karaoke_stems:
            primary, _, _ = batch_analysis.find_vocal_stems(song_dir)
            if primary is None:
                raise HTTPException(status_code=409, detail="Song has no vocal stem to split")
            indexed = await asyncio.to_thread(library.lookup, artist, album, title) or {}
            raw_dur = indexed.get("duration_seconds")
            dur = float(raw_dur) if isinstance(raw_dur, (int, float)) and raw_dur > 0 else None
            upgrade_task_id = str(uuid.uuid4())
            dup = await queue_manager.add_karaoke_upgrade_item(
                task_id=upgrade_task_id,
                song_dir=song_dir,
                artist=artist,
                album=album,
                title=title,
                raw_artist=str(indexed.get("display_artist") or artist),
                raw_album=str(indexed.get("display_album") or album),
                raw_title=str(indexed.get("display_title") or title),
                duration_seconds=dur,
            )
            if dup is not None:
                upgrade_already_queued = True
                dup_id = getattr(dup, "id", None) or getattr(dup, "task_id", None)
                if dup_id:
                    upgrade_task_id = str(dup_id)

        if options.vocal_range and not options.save_karaoke_stems:
            primary, _, _ = batch_analysis.find_vocal_stems(song_dir)
            if primary is None:
                raise HTTPException(status_code=409, detail="Song has no vocal stem to analyze")
            try:
                vocal_range = await loop.run_in_executor(
                    _single_song_executor,
                    lambda: _run_single_song_vocals(
                        song_dir,
                        allow_karaoke_split=get_analysis_karaoke_split(),
                        bpm=detected_bpm,
                    ),
                )
            except (OSError, ValueError, RuntimeError) as exc:
                raise HTTPException(
                    status_code=500, detail=f"Vocal range analysis failed: {exc}"
                ) from exc
            changed = True

        if options.replaygain:
            try:
                replaygain_values = await loop.run_in_executor(
                    _single_song_executor,
                    _run_low_priority,
                    batch_analysis.analyze_replaygain,
                    song_dir,
                )
            except (OSError, RuntimeError, Exception) as exc:
                raise HTTPException(status_code=500, detail=f"Loudness analysis failed: {exc}") from exc
            changed = True
    finally:
        if changed:
            if options.vocal_range or options.musical_key:
                try:
                    await asyncio.to_thread(pitch_guide.invalidate_pitch_guide, song_dir)
                except Exception:
                    pass
            library.invalidate(song_dir)

    manifest = await asyncio.to_thread(library.get_song, artist, album, title, str(request.base_url))
    if manifest is None:
        raise HTTPException(status_code=404, detail="Song not found")
    return {
        "vocal_range": vocal_range,
        "analysis": analysis_values,
        "replaygain": replaygain_values,
        "karaoke_stems_saved": karaoke_stems_saved,
        "upgrade_queued": upgrade_task_id is not None,
        "upgrade_already_queued": upgrade_already_queued,
        "upgrade_task_id": upgrade_task_id,
        "song": manifest,
    }


@router.post("/songs/{artist}/{album}/{title}/replaygain/analyze")
async def analyze_song_replaygain(artist: str, album: str, title: str) -> Dict[str, float]:
    song_dir, _, _ = _locate(artist, album, title)
    loop = asyncio.get_running_loop()
    try:
        values = await loop.run_in_executor(
            _single_song_executor,
            _run_low_priority,
            batch_analysis.analyze_replaygain,
            song_dir,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Loudness analysis failed: {exc}") from exc
    library.invalidate(song_dir)
    return values
