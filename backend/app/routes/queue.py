"""Queue management, upload ingestion (audio, .mid/.kar & .zip/.rar/.7z/.tar.* archives), and live SSE queue stream."""
import asyncio
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import logging
import os
from pathlib import Path
import shutil
import tempfile
import time
import uuid
from typing import Any, Dict, Literal, Optional

from fastapi import APIRouter, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from app.routes.song_assets import (
    MAX_LYRICS_BYTES,
    enrich_song_passive,
    refresh_song_lyrics,
)
from app.routes.songs import search_router, songs_router
from app.services import library
from app.services.archive_extract import extract_archive_to_dir, is_archive_filename
from app.services.fsutil import safe_upload_name
from app.services.lyrics import classify_lyrics_content, upgrade_lyrics_from_file
from app.services.metadata import extract_raw_metadata
from app.services.midi_karaoke import (
    MAX_MIDI_BYTES,
    find_song_midi_file,
    ingest_midi_karaoke_file,
    is_midi_filename,
    parse_midi_karaoke,
)
from app.services.paths import upload_dir
from app.services.queue_manager import QueueItem, QueuePriority, queue_manager
from app.services.settings import (
    find_song_directory,
    get_auto_fetch_missing_metadata,
    get_auto_reflow_midi_lyrics,
    get_lyrics_auto_fetch,
    get_midi_library_dir,
    get_output_dir,
)
from app.services.storage import ensure_output_root_available
from app.services.tagging import AUDIO_SUFFIXES, read_display_names, read_duration

__all__ = ["router", "songs_router", "search_router"]

logger = logging.getLogger("uvicorn")
router = APIRouter(prefix="/api/queue", tags=["Queue"])

UPLOAD_CHUNK_BYTES = 1024 * 1024
HEARTBEAT_SECONDS = 15.0
STREAM_POLL_SECONDS = 0.75
ARCHIVE_KARAOKE_ENQUEUE_LIMIT = 100
MAX_CONCURRENT_QUEUE_ENRICH = 2

_enrich_semaphore: Optional[asyncio.Semaphore] = None
_enrich_in_flight: set[str] = set()


def _has_playable_stems(song_dir: Path) -> bool:
    stems_dir = song_dir / "stems"
    if not stems_dir.is_dir():
        return False
    names = {
        path.name.casefold()
        for path in stems_dir.iterdir()
        if path.is_file() and path.suffix.lower() in AUDIO_SUFFIXES
    }
    return all(
        any(name.endswith(f"({kind}){suffix}") for name in names for suffix in AUDIO_SUFFIXES)
        for kind in ("vocals", "instrumental")
    )


def _background_enrich_queued_song(
    song_dir: Path,
    artist: str,
    album: str,
    title: str,
    is_midi_only: bool,
) -> bool:
    """Silently warm lyrics/MIDI reflow and missing covers/tags once a song enters the karaoke queue."""
    ran_any = False
    try:
        reflow_midi = get_auto_reflow_midi_lyrics()
        auto_lyrics = get_lyrics_auto_fetch()
        if is_midi_only:
            if reflow_midi or auto_lyrics:
                refresh_song_lyrics(song_dir, artist, album, title, reflow_midi=reflow_midi)
                ran_any = True
        elif auto_lyrics:
            refresh_song_lyrics(song_dir, artist, album, title, reflow_midi=False)
            ran_any = True
    except Exception as exc:
        logger.debug("[QueueAutoFetch] Lyrics warmup skipped for %s: %s", title, exc)

    try:
        if get_auto_fetch_missing_metadata():
            if enrich_song_passive(
                song_dir,
                artist,
                album,
                title,
                fetch_cover=True,
                fetch_metadata=True,
                force=False,
            ):
                ran_any = True
    except Exception as exc:
        logger.debug("[QueueAutoFetch] Metadata/cover warmup skipped for %s: %s", title, exc)

    return ran_any


def _schedule_queue_enrichment(
    song_dir: Path,
    artist: str,
    album: str,
    title: str,
    is_midi_only: bool,
) -> None:
    """Rate-limit and deduplicate passive background enrichment, waking Queue SSE when done."""
    global _enrich_semaphore
    key = str(song_dir.resolve())
    if key in _enrich_in_flight:
        return
    _enrich_in_flight.add(key)

    if _enrich_semaphore is None:
        _enrich_semaphore = asyncio.Semaphore(MAX_CONCURRENT_QUEUE_ENRICH)
    sem = _enrich_semaphore

    async def _runner() -> None:
        try:
            async with sem:
                ran_any = await asyncio.to_thread(
                    _background_enrich_queued_song,
                    song_dir,
                    artist,
                    album,
                    title,
                    is_midi_only,
                )
            if ran_any:
                queue_manager.notify()
        except Exception as exc:
            logger.debug("[QueueAutoFetch] Background task failed for %s: %s", title, exc)
        finally:
            _enrich_in_flight.discard(key)

    asyncio.create_task(_runner(), name=f"queue-enrich-{title[:24]}")


class QueueReorderRequest(BaseModel):
    karaoke_queue: list[str]


class ProcessingReorderRequest(BaseModel):
    processing_queue: list[str]


class ProcessedSongRequest(BaseModel):
    artist: str
    album: str
    title: str
    play_next: bool = False
    after_task_id: str | None = None


def _collect_extracted_files_recursive(root: Path, depth: int = 0) -> list[Path]:
    """Flatten extracted files and expand 1 level of nested archives if present."""
    collected: list[Path] = []
    for entry in sorted(root.rglob("*"), key=lambda p: str(p).casefold()):
        if not entry.is_file():
            continue
        if depth < 2 and is_archive_filename(entry.name):
            nested_dir = entry.parent / f".nested_{uuid.uuid4().hex[:8]}"
            try:
                extract_archive_to_dir(entry, nested_dir)
                collected.extend(_collect_extracted_files_recursive(nested_dir, depth + 1))
            except Exception as exc:
                logger.warning("[QueueArchive] Could not extract nested archive %s: %s", entry.name, exc)
            continue
        collected.append(entry)
    return collected


async def _ingest_uploaded_archive(
    file: UploadFile,
    safe_name: str,
    priority: int,
    force_reprocess: bool,
    midi_mode: Literal["auto", "attach", "standalone"],
    output_root: Path,
) -> Dict[str, Any]:
    with tempfile.TemporaryDirectory(prefix="kanta-upload-archive-") as tmp_str:
        tmp_root = Path(tmp_str)
        archive_path = tmp_root / safe_name
        extract_root = tmp_root / "extracted"

        with archive_path.open("wb") as buffer:
            while chunk := await file.read(UPLOAD_CHUNK_BYTES):
                await asyncio.to_thread(buffer.write, chunk)

        try:
            await asyncio.to_thread(extract_archive_to_dir, archive_path, extract_root)
            all_files = await asyncio.to_thread(_collect_extracted_files_recursive, extract_root)
        except Exception as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

        lyrics_by_key: dict[tuple[Path, str], list[Path]] = {}
        audio_list: list[Path] = []
        midi_list: list[Path] = []

        for fpath in all_files:
            ext = fpath.suffix.lower()
            if ext in {".ttml", ".lrc"}:
                lyrics_by_key.setdefault((fpath.parent, fpath.stem.casefold()), []).append(fpath)
            elif is_midi_filename(fpath.name):
                midi_list.append(fpath)
            elif ext in AUDIO_SUFFIXES:
                audio_list.append(fpath)

        if not audio_list and not midi_list:
            raise HTTPException(
                status_code=422,
                detail=f"No supported audio or MIDI/KAR files found inside '{safe_name}'.",
            )

        queued_audio = 0
        midi_imported = 0
        midi_attached = 0
        upgraded_lyrics = 0
        skipped_library = 0
        skipped_queued = 0
        failed = 0
        first_item: Optional[QueueItem] = None

        if audio_list:
            try:
                await asyncio.to_thread(ensure_output_root_available, output_root)
                upload_dir(output_root).mkdir(parents=True, exist_ok=True)
            except (OSError, RuntimeError) as exc:
                raise HTTPException(
                    status_code=503, detail=f"Output folder is unavailable: {exc}"
                ) from exc

            for audio_src in audio_list:
                safe_audio = safe_upload_name(audio_src.name, "track.audio")
                task_id = str(uuid.uuid4())
                dest_audio = upload_dir(output_root) / f"{task_id}_{safe_audio}"
                staged_lyrics: Optional[Path] = None

                siblings = lyrics_by_key.get((audio_src.parent, audio_src.stem.casefold()), [])
                chosen_lyr: Optional[Path] = None
                if siblings:
                    ttmls = [p for p in siblings if p.suffix.lower() == ".ttml"]
                    chosen_lyr = ttmls[0] if ttmls else siblings[0]

                try:
                    await asyncio.to_thread(shutil.copy2, audio_src, dest_audio)
                    if chosen_lyr is not None and chosen_lyr.stat().st_size <= MAX_LYRICS_BYTES:
                        raw_txt = await asyncio.to_thread(chosen_lyr.read_text, "utf-8-sig")
                        if classify_lyrics_content(raw_txt, chosen_lyr.suffix.lower()) != "none":
                            staged_lyrics = dest_audio.with_suffix(chosen_lyr.suffix.lower())
                            await asyncio.to_thread(staged_lyrics.write_text, raw_txt, "utf-8")

                    metadata = await asyncio.to_thread(extract_raw_metadata, dest_audio)
                    duration = await asyncio.to_thread(read_duration, dest_audio)
                except Exception as exc:
                    dest_audio.unlink(missing_ok=True)
                    if staged_lyrics is not None:
                        staged_lyrics.unlink(missing_ok=True)
                    logger.warning("[QueueArchive] Skipping audio %s: %s", audio_src.name, exc)
                    failed += 1
                    continue

                item = QueueItem(
                    task_id=task_id,
                    file_path=str(dest_audio.resolve()),
                    duration_seconds=duration,
                    priority=QueuePriority(priority),
                    status="pending",
                    raw_artist=metadata["raw_artist"],
                    raw_album=metadata["raw_album"],
                    raw_title=metadata["raw_title"],
                    artist=metadata["artist"],
                    album=metadata["album"],
                    title=metadata["title"],
                )

                location = find_song_directory(item.artist, item.album, item.title)
                if location and _has_playable_stems(location[0]) and not force_reprocess:
                    if staged_lyrics is not None and staged_lyrics.is_file():
                        upgraded = await asyncio.to_thread(
                            upgrade_lyrics_from_file, location[0] / "lyrics", staged_lyrics, item.title
                        )
                        if upgraded:
                            upgraded_lyrics += 1
                            library.invalidate(location[0])
                    dest_audio.unlink(missing_ok=True)
                    if staged_lyrics is not None:
                        staged_lyrics.unlink(missing_ok=True)
                    skipped_library += 1
                    continue

                duplicate = await queue_manager.add_item(item)
                if duplicate is not None:
                    dest_audio.unlink(missing_ok=True)
                    if staged_lyrics is not None:
                        staged_lyrics.unlink(missing_ok=True)
                    skipped_queued += 1
                    continue

                queued_audio += 1
                if first_item is None:
                    first_item = item

        if midi_list:
            midi_root = get_midi_library_dir()
            try:
                await asyncio.to_thread(ensure_output_root_available, midi_root)
            except (OSError, RuntimeError) as exc:
                raise HTTPException(
                    status_code=503, detail=f"Standalone MIDI folder is unavailable: {exc}"
                ) from exc

            def _ingest_one_midi(midi_src: Path) -> Optional[dict[str, Any]]:
                if midi_src.stat().st_size > MAX_MIDI_BYTES:
                    return None
                raw_midi = midi_src.read_bytes()
                parsed = parse_midi_karaoke(raw_midi, filename=midi_src.name)
                attach_dir: Optional[Path] = None
                if midi_mode in ("auto", "attach"):
                    matched = library.find_matching_song_dir(
                        parsed["raw_artist"],
                        parsed["raw_title"],
                        prefer_audio=True,
                        pair_candidates=parsed.get("pair_candidates"),
                    )
                    if matched is not None:
                        attach_dir = matched[0]
                    elif midi_mode == "attach":
                        return None
                return ingest_midi_karaoke_file(
                    raw_midi,
                    midi_src.name,
                    target_song_dir=attach_dir,
                    output_root=midi_root,
                    apply_aligned_melody=True,
                    fill_missing_lyrics=True,
                )

            def _run_midi_batch() -> tuple[list[dict[str, Any]], int]:
                ok_results: list[dict[str, Any]] = []
                err_count = 0
                workers = max(1, min(6, os.cpu_count() or 2, len(midi_list)))
                with ThreadPoolExecutor(max_workers=workers) as pool:
                    futures = {pool.submit(_ingest_one_midi, p): p for p in midi_list}
                    for fut in as_completed(futures):
                        src_p = futures[fut]
                        try:
                            res = fut.result()
                            if res is not None:
                                ok_results.append(res)
                        except Exception as exc:
                            logger.warning("[QueueArchive] Failed MIDI %s: %s", src_p.name, exc)
                            err_count += 1
                if ok_results:
                    library.upsert_song_dirs_batch([Path(r["song_dir"]) for r in ok_results])
                return ok_results, err_count

            midi_results, midi_errors = await asyncio.to_thread(_run_midi_batch)
            failed += midi_errors
            karaoke_enqueued = 0

            for res in midi_results:
                if res.get("is_standalone"):
                    midi_imported += 1
                else:
                    midi_attached += 1

                if priority == QueuePriority.KARAOKE.value and karaoke_enqueued < ARCHIVE_KARAOKE_ENQUEUE_LIMIT:
                    song_dir = Path(res["song_dir"])
                    playable_ref = await asyncio.to_thread(library.reference_audio, song_dir)
                    if playable_ref is None:
                        playable_ref = find_song_midi_file(song_dir)
                    raw_dur = res.get("duration_seconds")
                    dur_val: Optional[float] = (
                        float(raw_dur) if isinstance(raw_dur, (int, float)) and raw_dur > 0 else None
                    )
                    q_item = QueueItem(
                        task_id=str(uuid.uuid4()),
                        duration_seconds=dur_val,
                        file_path=str(playable_ref.resolve()) if playable_ref else str(song_dir),
                        raw_title=str(res.get("display_title") or res["title"]),
                        raw_artist=str(res.get("display_artist") or res["artist"]),
                        raw_album=str(res.get("display_album") or res["album"]),
                        title=str(res["title"]),
                        artist=str(res["artist"]),
                        album=str(res["album"]),
                        priority=QueuePriority.KARAOKE,
                        status="completed",
                        progress=100,
                        step="Ready (MIDI Karaoke).",
                        output_dir=str(song_dir),
                        source_type="processed",
                    )
                    q_item = await queue_manager.add_karaoke_item(q_item)
                    _schedule_queue_enrichment(
                        song_dir,
                        str(res["artist"]),
                        str(res["album"]),
                        str(res["title"]),
                        bool(res.get("is_standalone")),
                    )
                    karaoke_enqueued += 1
                    if first_item is None:
                        first_item = q_item

        summary_parts: list[str] = []
        if queued_audio:
            summary_parts.append(f"{queued_audio} audio queued")
        if midi_imported:
            summary_parts.append(f"{midi_imported} MIDI imported")
        if midi_attached:
            summary_parts.append(f"{midi_attached} MIDI attached")
        if upgraded_lyrics:
            summary_parts.append(f"{upgraded_lyrics} lyrics upgraded")
        if skipped_library:
            summary_parts.append(f"{skipped_library} already in library")
        if skipped_queued:
            summary_parts.append(f"{skipped_queued} already queued")
        if failed:
            summary_parts.append(f"{failed} failed")

        return {
            "message": f"Extracted '{safe_name}': " + (", ".join(summary_parts) or "nothing new to import"),
            "item": first_item.model_dump() if first_item else None,
            "skipped": None,
            "archive_import": {
                "archive_name": safe_name,
                "queued_audio": queued_audio,
                "midi_imported": midi_imported,
                "midi_attached": midi_attached,
                "upgraded_lyrics": upgraded_lyrics,
                "skipped_library": skipped_library,
                "skipped_queued": skipped_queued,
                "failed": failed,
            },
        }


@router.post("/add", status_code=202)
async def add_to_queue(
    request: Request,
    file: UploadFile = File(...),
    priority: int = Form(QueuePriority.PROCESSING_ONLY.value),
    lyrics: UploadFile | None = File(None),
    force_reprocess: bool = Form(False),
    midi_mode: Literal["auto", "attach", "standalone"] = Form("auto"),
    target_artist: Optional[str] = Form(None),
    target_album: Optional[str] = Form(None),
    target_title: Optional[str] = Form(None),
) -> Dict[str, Any]:
    if priority not in (QueuePriority.KARAOKE.value, QueuePriority.PROCESSING_ONLY.value):
        raise HTTPException(status_code=400, detail="priority must be 1 or 2")

    safe_name = safe_upload_name(file.filename, "track.audio")
    output_root = get_output_dir()

    if is_archive_filename(safe_name):
        return await _ingest_uploaded_archive(
            file,
            safe_name,
            priority,
            force_reprocess,
            midi_mode,
            output_root,
        )

    if is_midi_filename(safe_name):
        raw_midi = await file.read(MAX_MIDI_BYTES + 1)
        if len(raw_midi) > MAX_MIDI_BYTES:
            raise HTTPException(status_code=413, detail="MIDI / KAR file exceeds 10 MB limit")
        try:
            parsed = await asyncio.to_thread(parse_midi_karaoke, raw_midi, filename=safe_name)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

        attach_dir: Optional[Path] = None
        if target_artist and target_album and target_title:
            loc = find_song_directory(target_artist, target_album, target_title)
            if loc is None:
                raise HTTPException(status_code=404, detail="Target song for MIDI attachment not found")
            attach_dir = loc[0]
        elif midi_mode in ("auto", "attach"):
            matched = await asyncio.to_thread(
                library.find_matching_song_dir,
                parsed["raw_artist"],
                parsed["raw_title"],
                prefer_audio=True,
                pair_candidates=parsed.get("pair_candidates"),
            )
            if matched is not None:
                attach_dir = matched[0]
            elif midi_mode == "attach":
                raise HTTPException(
                    status_code=404,
                    detail="No matching song found in library to attach this MIDI/KAR file",
                )

        midi_root = get_midi_library_dir()
        if attach_dir is None:
            try:
                await asyncio.to_thread(ensure_output_root_available, midi_root)
            except (OSError, RuntimeError) as exc:
                raise HTTPException(
                    status_code=503, detail=f"Standalone MIDI folder is unavailable: {exc}"
                ) from exc

        try:
            result = await asyncio.to_thread(
                ingest_midi_karaoke_file,
                raw_midi,
                safe_name,
                target_song_dir=attach_dir,
                output_root=midi_root,
                apply_aligned_melody=True,
                fill_missing_lyrics=True,
            )
        except (OSError, ValueError) as exc:
            raise HTTPException(status_code=400, detail=f"Could not import MIDI/KAR: {exc}") from exc

        song_dir = Path(result["song_dir"])
        library.invalidate(song_dir)
        manifest = await asyncio.to_thread(
            library.get_song,
            result["artist"],
            result["album"],
            result["title"],
            str(request.base_url),
        )

        queued_item: Optional[QueueItem] = None
        if priority == QueuePriority.KARAOKE.value:
            playable_ref = await asyncio.to_thread(library.reference_audio, song_dir)
            if playable_ref is None:
                playable_ref = find_song_midi_file(song_dir)
            raw_dur = (manifest.get("duration_seconds") if manifest else None) or result.get("duration_seconds")
            dur_val: Optional[float] = float(raw_dur) if isinstance(raw_dur, (int, float)) and raw_dur > 0 else None
            queued_item = QueueItem(
                task_id=str(uuid.uuid4()),
                duration_seconds=dur_val,
                file_path=str(playable_ref.resolve()) if playable_ref else str(song_dir),
                raw_title=str((manifest.get("display_title") if manifest else None) or result["display_title"] or result["title"]),
                raw_artist=str((manifest.get("display_artist") if manifest else None) or result["display_artist"] or result["artist"]),
                raw_album=str((manifest.get("display_album") if manifest else None) or result["display_album"] or result["album"]),
                title=str(result["title"]),
                artist=str(result["artist"]),
                album=str(result["album"]),
                priority=QueuePriority.KARAOKE,
                status="completed",
                progress=100,
                step="Ready (MIDI Karaoke).",
                output_dir=str(song_dir),
                source_type="processed",
            )
            queued_item = await queue_manager.add_karaoke_item(queued_item)
            _schedule_queue_enrichment(
                song_dir,
                str(result["artist"]),
                str(result["album"]),
                str(result["title"]),
                bool(result.get("is_standalone")),
            )

        action_msg = (
            f"Attached MIDI Karaoke to {result['display_artist']} – {result['display_title']}"
            if not result["is_standalone"]
            else f"Imported MIDI Karaoke: {result['display_artist']} – {result['display_title']}"
        )
        return {
            "message": action_msg,
            "item": queued_item.model_dump() if queued_item else None,
            "skipped": None,
            "midi_import": result,
            "song": manifest,
        }

    task_id = str(uuid.uuid4())
    input_path = upload_dir(output_root) / f"{task_id}_{safe_name}"
    lyrics_path = input_path.with_suffix(".ttml")
    content: Optional[str] = None

    if lyrics is not None:
        lyrics_name = safe_upload_name(lyrics.filename)
        lyrics_suffix = Path(lyrics_name).suffix.lower()
        if (
            lyrics_suffix not in {".ttml", ".lrc"}
            or Path(lyrics_name).stem.casefold() != Path(safe_name).stem.casefold()
        ):
            raise HTTPException(
                status_code=400, detail="TTML or LRC filename must match the audio filename"
            )
        lyrics_path = input_path.with_suffix(lyrics_suffix)
        raw = await lyrics.read(MAX_LYRICS_BYTES + 1)
        if len(raw) > MAX_LYRICS_BYTES:
            raise HTTPException(status_code=413, detail="Lyrics file too large")
        try:
            content = raw.decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise HTTPException(status_code=422, detail="Lyrics file must be UTF-8 text") from exc
        if classify_lyrics_content(content, lyrics_suffix) == "none":
            raise HTTPException(status_code=422, detail="No timed lyrics found in file")

    try:
        await asyncio.to_thread(ensure_output_root_available, output_root)
        input_path.parent.mkdir(parents=True, exist_ok=True)
    except (OSError, RuntimeError) as exc:
        raise HTTPException(status_code=503, detail=f"Output folder is unavailable: {exc}") from exc

    try:
        with input_path.open("wb") as buffer:
            while chunk := await file.read(UPLOAD_CHUNK_BYTES):
                await asyncio.to_thread(buffer.write, chunk)
        metadata = await asyncio.to_thread(extract_raw_metadata, input_path)
        if content is not None:
            await asyncio.to_thread(lyrics_path.write_text, content, encoding="utf-8")
    except Exception as exc:
        input_path.unlink(missing_ok=True)
        lyrics_path.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail=f"Could not read audio metadata: {exc}") from exc

    duration = await asyncio.to_thread(read_duration, input_path)
    item = QueueItem(
        task_id=task_id,
        file_path=str(input_path.resolve()),
        duration_seconds=duration,
        priority=QueuePriority(priority),
        status="pending",
        raw_artist=metadata["raw_artist"],
        raw_album=metadata["raw_album"],
        raw_title=metadata["raw_title"],
        artist=metadata["artist"],
        album=metadata["album"],
        title=metadata["title"],
    )

    location = find_song_directory(item.artist, item.album, item.title)
    if location and _has_playable_stems(location[0]) and not force_reprocess:
        upgraded = False
        if content is not None and lyrics_path.is_file():
            upgraded = await asyncio.to_thread(
                upgrade_lyrics_from_file, location[0] / "lyrics", lyrics_path, item.title
            )
            if upgraded:
                library.invalidate(location[0])
        input_path.unlink(missing_ok=True)
        lyrics_path.unlink(missing_ok=True)
        return {
            "message": (
                "Already in library (upgraded lyrics)."
                if upgraded
                else "Already in library."
            ),
            "item": None,
            "skipped": "already_in_library",
            "existing": {
                "artist": item.artist,
                "album": item.album,
                "title": item.title,
                "display_title": item.raw_title or item.title,
                "display_artist": item.raw_artist or item.artist,
                "display_album": item.raw_album or item.album,
                "upgraded_lyrics": upgraded,
            },
        }

    duplicate = await queue_manager.add_item(item)
    if duplicate is not None:
        return {
            "message": "Skipped; this song is already queued.",
            "item": None,
            "skipped": "already_queued",
        }
    return {"message": "Added to queue", "item": item.model_dump(), "skipped": None}


@router.post("/add-processed", status_code=202)
async def add_processed_to_queue(song: ProcessedSongRequest) -> Dict[str, Any]:
    location = find_song_directory(song.artist, song.album, song.title)
    if location is None:
        raise HTTPException(status_code=404, detail="Processed song not found")
    song_dir, _, _ = location

    reference = await asyncio.to_thread(library.reference_audio, song_dir)
    midi_ref = await asyncio.to_thread(find_song_midi_file, song_dir) if reference is None else None
    if reference is None and midi_ref is None:
        raise HTTPException(status_code=409, detail="Processed song has no playable audio or MIDI file")

    is_midi_only = reference is None
    if reference is not None:
        names = await asyncio.to_thread(read_display_names, reference)
        duration = await asyncio.to_thread(read_duration, reference)
        playable_path = reference.resolve()
    else:
        indexed = await asyncio.to_thread(library.lookup, song.artist, song.album, song.title)
        if indexed is None:
            indexed = await asyncio.to_thread(library.get_song, song.artist, song.album, song.title, "")
        names = {
            "title": str((indexed or {}).get("display_title") or song.title),
            "artist": str((indexed or {}).get("display_artist") or song.artist),
            "album": str((indexed or {}).get("display_album") or song.album),
        }
        raw_dur = (indexed or {}).get("duration_seconds")
        duration = float(raw_dur) if isinstance(raw_dur, (int, float)) and raw_dur > 0 else None
        assert midi_ref is not None
        playable_path = midi_ref.resolve()

    task_id = str(uuid.uuid4())
    item = QueueItem(
        task_id=task_id,
        duration_seconds=duration,
        file_path=str(playable_path),
        raw_title=str(names.get("title") or song.title),
        raw_artist=str(names.get("artist") or song.artist),
        raw_album=str(names.get("album") or song.album),
        title=song.title,
        artist=song.artist,
        album=song.album,
        priority=QueuePriority.KARAOKE,
        status="completed",
        progress=100,
        step="Already processed.",
        output_dir=str(song_dir.resolve()),
        source_type="processed",
    )
    item = await queue_manager.add_karaoke_item(
        item,
        at_front=song.play_next,
        after_task_id=song.after_task_id,
    )
    _schedule_queue_enrichment(
        song_dir,
        song.artist,
        song.album,
        song.title,
        is_midi_only,
    )
    return {"message": "Processed song added to Karaoke Queue", "item": item.model_dump()}


async def build_queue_snapshot(base_url: str) -> Dict[str, Any]:
    snapshot = await queue_manager.get_queue_snapshot()
    base = base_url.rstrip("/")

    def attach_all_assets() -> None:
        cache: dict[tuple[str, str, str, Optional[str]], tuple[Any, Any, Any, Any]] = {}

        def attach_one(item: Dict[str, Any] | None) -> None:
            if item is None:
                return
            key = (item["artist"], item["album"], item["title"], item.get("output_dir"))
            cached = cache.get(key)
            if cached is None:
                cached = library.queue_assets(*key)
                cache[key] = cached
            level, offset, cover, is_duet = cached
            item["lyrics_level"] = level
            item["is_duet"] = is_duet
            item["lyrics_offset_ms"] = offset
            item["cover_url"] = base + cover if cover else None

        for item in snapshot["karaoke_queue"] + snapshot["processing_queue"]:
            attach_one(item)
        attach_one(snapshot["current_task"])

    await asyncio.to_thread(attach_all_assets)
    return snapshot


@router.get("")
async def get_queue(request: Request) -> Dict[str, Any]:
    return await build_queue_snapshot(str(request.base_url))


@router.get("/stream")
async def stream_queue(request: Request) -> StreamingResponse:
    base_url = str(request.base_url)

    async def events():
        changed = queue_manager.subscribe()
        last_payload: Optional[str] = None
        last_sent = 0.0
        try:
            while not await request.is_disconnected():
                changed.clear()
                snapshot = await build_queue_snapshot(base_url)
                payload = json.dumps(snapshot)
                now = time.monotonic()
                if payload != last_payload:
                    last_payload = payload
                    last_sent = now
                    yield f"data: {payload}\n\n"
                elif now - last_sent >= HEARTBEAT_SECONDS:
                    last_sent = now
                    yield ": heartbeat\n\n"

                is_active = snapshot.get("current_task") is not None
                timeout = STREAM_POLL_SECONDS if is_active else HEARTBEAT_SECONDS
                try:
                    await asyncio.wait_for(changed.wait(), timeout)
                except asyncio.TimeoutError:
                    pass
        finally:
            queue_manager.unsubscribe(changed)

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.post("/promote/{task_id}")
async def promote_task(task_id: str) -> Dict[str, Any]:
    try:
        item = await queue_manager.promote_to_karaoke(task_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Task not found") from exc
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return {"message": "Task promoted", "item": item.model_dump()}


@router.patch("/reorder")
async def reorder_queue(request: QueueReorderRequest) -> Dict[str, str]:
    try:
        await queue_manager.reorder_karaoke(request.karaoke_queue)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"message": "Queue reordered"}


@router.patch("/reorder-processing")
async def reorder_processing_queue(request: ProcessingReorderRequest) -> Dict[str, str]:
    await queue_manager.reorder_processing(request.processing_queue)
    return {"message": "Processing queue reordered"}


@router.delete("/karaoke/{task_id}")
async def remove_karaoke_item(task_id: str) -> Dict[str, str]:
    await queue_manager.remove_karaoke_item(task_id)
    return {"message": "Item removed from Karaoke Queue"}


@router.post("/pause/{task_id}")
async def pause_task(task_id: str) -> Dict[str, Any]:
    try:
        item = await queue_manager.pause_item(task_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Task not found") from exc
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return {"message": "Task paused", "item": item.model_dump()}


@router.post("/resume/{task_id}")
async def resume_task(task_id: str) -> Dict[str, Any]:
    try:
        item = await queue_manager.resume_item(task_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Task not found") from exc
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return {"message": "Task resumed", "item": item.model_dump()}


@router.post("/pause-all")
async def pause_all_tasks() -> Dict[str, str]:
    await queue_manager.pause_all()
    return {"message": "Processing queue paused"}


@router.post("/resume-all")
async def resume_all_tasks() -> Dict[str, str]:
    await queue_manager.resume_all()
    return {"message": "Processing queue resumed"}


@router.delete("/clear/{queue_name}")
async def clear_queue_section(queue_name: str) -> Dict[str, str]:
    priorities = {
        "karaoke": QueuePriority.KARAOKE,
        "processing": None,
    }
    if queue_name not in priorities:
        raise HTTPException(status_code=400, detail="queue_name must be karaoke or processing")
    await queue_manager.clear(priorities[queue_name])
    return {"message": f"{queue_name} queue cleared"}


@router.delete("/{task_id}")
async def remove_task(task_id: str) -> Dict[str, Any]:
    try:
        item = await queue_manager.remove_item(task_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Task not found") from exc
    message = "Cancellation requested" if item.status == "processing" else "Task removed"
    return {"message": message, "item": item.model_dump()}