"""Per-song and batch audio analysis HTTP routes (vocal profile v2, v3 melody, Key/BPM, ReplayGain, and 3-stem upgrade)."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from functools import partial
import time
import uuid
from pathlib import Path
from typing import Any, Dict, Optional

from fastapi import APIRouter, Body, HTTPException, Request
from pydantic import BaseModel

from app.services import batch_analysis, batch_tools, library, separator as separator_service
from app.services.settings import find_song_directory, get_analysis_karaoke_split
from app.services.vocal_analysis import analyze_and_save_track_metadata

router = APIRouter()

_single_song_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="kanta-song-analysis")
_analysis_background_tasks: set[asyncio.Task[Any]] = set()


def _locate(artist: str, album: str, title: str) -> tuple[Path, Path, int]:
    location = find_song_directory(artist, album, title)
    if location is None:
        raise HTTPException(status_code=404, detail="Song not found")
    return location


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


@router.post("/songs/reanalyze", status_code=202)
async def start_library_reanalysis(
    options: BatchSongAnalysisOptions = Body(default=BatchSongAnalysisOptions()),
) -> Dict[str, Any]:
    _validate_analysis_options(options)
    if options.songs is not None and len(options.songs) == 0:
        raise HTTPException(status_code=400, detail="Select at least one song to analyze.")

    task_id = str(uuid.uuid4())
    target_songs = [s.model_dump() for s in options.songs] if options.songs else None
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
    background_task = asyncio.create_task(
        asyncio.to_thread(
            batch_analysis.run_library_reanalysis,
            task_id,
            vocal_range=options.vocal_range,
            musical_key=options.musical_key,
            bpm=options.bpm,
            replaygain=options.replaygain,
            missing_only=options.missing_only,
            save_karaoke_stems=options.save_karaoke_stems,
            target_songs=target_songs,
        )
    )
    _analysis_background_tasks.add(background_task)
    background_task.add_done_callback(_analysis_background_tasks.discard)
    return {"task_id": task_id, "status": "pending"}


@router.get("/songs/{artist}/{album}/{title}/vocal-profile")
async def get_song_vocal_profile(artist: str, album: str, title: str) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    profile = await asyncio.to_thread(library.get_song_vocal_profile, song_dir)
    if profile is None:
        raise HTTPException(status_code=404, detail="Vocal profile not analyzed yet")
    return profile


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
    detected_bpm: Optional[float] = None
    changed = False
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
                analysis_values = await asyncio.get_running_loop().run_in_executor(
                    _single_song_executor,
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
            try:
                await asyncio.get_running_loop().run_in_executor(
                    _single_song_executor,
                    batch_analysis.upgrade_song_karaoke_stems,
                    song_dir,
                )
                karaoke_stems_saved = True
            except (OSError, ValueError, RuntimeError) as exc:
                raise HTTPException(
                    status_code=500, detail=f"Lead & backing stem split failed: {exc}"
                ) from exc
            changed = True

        if options.vocal_range:
            primary, _, _ = batch_analysis.find_vocal_stems(song_dir)
            if primary is None:
                raise HTTPException(status_code=409, detail="Song has no vocal stem to analyze")
            try:
                vocal_range = await asyncio.get_running_loop().run_in_executor(
                    _single_song_executor,
                    partial(
                        separator_service.analyze_song_vocals,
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
                replaygain_values = await asyncio.to_thread(batch_analysis.analyze_replaygain, song_dir)
            except (OSError, RuntimeError, Exception) as exc:
                raise HTTPException(status_code=500, detail=f"Loudness analysis failed: {exc}") from exc
            changed = True
    finally:
        if changed:
            library.invalidate(song_dir)

    manifest = await asyncio.to_thread(library.get_song, artist, album, title, str(request.base_url))
    if manifest is None:
        raise HTTPException(status_code=404, detail="Song not found")
    return {
        "vocal_range": vocal_range,
        "analysis": analysis_values,
        "replaygain": replaygain_values,
        "karaoke_stems_saved": karaoke_stems_saved,
        "song": manifest,
    }


@router.post("/songs/{artist}/{album}/{title}/replaygain/analyze")
async def analyze_song_replaygain(artist: str, album: str, title: str) -> Dict[str, float]:
    song_dir, _, _ = _locate(artist, album, title)
    try:
        values = await asyncio.to_thread(batch_analysis.analyze_replaygain, song_dir)
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Loudness analysis failed: {exc}") from exc
    library.invalidate(song_dir)
    return values