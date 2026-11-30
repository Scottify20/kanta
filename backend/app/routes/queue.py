import threading
import asyncio
from concurrent.futures import ThreadPoolExecutor
import errno
import io
import json
import logging
import os
import re
import shutil
import stat
import subprocess
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any, Dict, Literal, Optional

import mutagen
from fastapi import APIRouter, Body, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, Field

from app.tasks import (
    TaskCancelledException,
    check_cancellation_and_update,
    clear_task_control,
    pause_events,
    tasks_db,
)
from app.services import library, playlists
from app.services.fsutil import safe_upload_name
from app.services.paths import upload_dir, ffmpeg_path, subprocess_kwargs
from app.services.lyrics import (
    LOCK_FILE,
    fetch_and_save_lyrics,
    find_lyrics_candidate,
    classify_lyrics_content,
    classify_lyrics_file,
    convert_subtitles_to_lrc,
    lyrics_locked,
    max_offset_ms_for_duration,
    save_lyrics_offset_ms,
    saved_lyrics_level,
    upgrade_lyrics_from_file,
)
from app.services.metadata import extract_raw_metadata, sanitize_filename
from app.services.queue_manager import QueueItem, QueuePriority, queue_manager
from app.services.settings import find_song_directory, get_lyrics_auto_fetch, get_output_dir
from app.services.storage import ensure_output_root_available
from app.services.tagging import (
    AUDIO_SUFFIXES,
    EXTENDED_FIELDS,
    audio_files,
    embed_cover,
    get_basic_tag,
    read_display_names,
    read_duration,
    remove_cover,
    write_tags,
)
from app.services.vocal_analysis import (
    analyze_and_save_track_metadata,
    analyze_and_save_vocal_range,
)

_audio_analysis_executor = ThreadPoolExecutor(
    max_workers=1, thread_name_prefix="kanta-audio-analysis"
)

router = APIRouter(prefix="/api/queue", tags=["Queue"])
songs_router = APIRouter(prefix="/api", tags=["Songs"])
search_router = APIRouter(prefix="/api", tags=["Search"])

UPLOAD_CHUNK_BYTES = 1024 * 1024
MAX_IMAGE_BYTES = 20 * 1024 * 1024
MAX_LYRICS_BYTES = 5 * 1024 * 1024
HEARTBEAT_SECONDS = 15.0
STREAM_POLL_SECONDS = 0.5
REFERENCE_LUFS = -18.0
logger = logging.getLogger("uvicorn")
_analysis_background_tasks: set[asyncio.Task] = set()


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


class QueueReorderRequest(BaseModel):
    karaoke_queue: list[str]


class ProcessedSongRequest(BaseModel):
    artist: str
    album: str
    title: str
    play_next: bool = False
    after_task_id: str | None = None


class SongMetadataRequest(BaseModel):
    artist: Optional[str] = None
    album: Optional[str] = None
    title: Optional[str] = None
    album_artist: Optional[str] = None
    year: Optional[int] = Field(default=None, ge=0, le=9999)
    genre: Optional[str] = None
    track_number: Optional[int] = Field(default=None, ge=0)
    disc_number: Optional[int] = Field(default=None, ge=0)
    comment: Optional[str] = None
    composer: Optional[str] = None
    bpm: Optional[float] = Field(default=None, ge=0)
    musical_key: Optional[str] = Field(default=None, max_length=32)
    replaygain_track_gain: Optional[float] = None
    replaygain_track_peak: Optional[float] = Field(default=None, ge=0)
    replaygain_album_gain: Optional[float] = None
    replaygain_album_peak: Optional[float] = Field(default=None, ge=0)


class SongAnalysisOptions(BaseModel):
    vocal_range: bool = True
    musical_key: bool = False
    bpm: bool = False
    replaygain: bool = False


class BatchSongAnalysisOptions(SongAnalysisOptions):
    missing_only: bool = True


class LyricsTimingRequest(BaseModel):
    offset_ms: int


class RefetchLyricsRequest(BaseModel):
    mode: Literal["auto", "ttml", "lrc"] = "auto"


@router.post("/add", status_code=202)
async def add_to_queue(
    file: UploadFile = File(...),
    priority: int = Form(QueuePriority.PROCESSING_ONLY.value),
    lyrics: UploadFile | None = File(None),
) -> Dict[str, Any]:
    if priority not in (QueuePriority.KARAOKE.value, QueuePriority.PROCESSING_ONLY.value):
        raise HTTPException(status_code=400, detail="priority must be 1 or 2")

    task_id = str(uuid.uuid4())
    safe_name = safe_upload_name(file.filename, "track.audio")
    output_root = get_output_dir()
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
            raise HTTPException(status_code=400, detail="TTML or LRC filename must match the audio filename")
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
    if location and _has_playable_stems(location[0]):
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
                "Skipped; already in library (upgraded lyrics)."
                if upgraded
                else "Skipped; this song is already in the library."
            ),
            "item": None,
            "skipped": "already_in_library",
        }
    duplicate = await queue_manager.add_item(item)
    if duplicate is not None:
        return {
            "message": "Skipped; this song is already queued.",
            "item": None,
            "skipped": "already_queued",
        }
    return {"message": "Added to queue", "item": item.model_dump(), "skipped": None}


_lyrics_locks: dict[str, threading.Lock] = {}


def _refresh_lyrics(song_dir: Path, artist: str, album: str, title: str) -> str:
    """Fetch lyrics unless word-level ones exist or the user locked them; returns the resulting level."""
    lyrics_dir = song_dir / "lyrics"
    level = saved_lyrics_level(lyrics_dir)
    key = str(song_dir)
    if level == "word" or lyrics_locked(lyrics_dir):
        return level
    # Concurrent callers wait for the running fetch instead of returning stale state.
    with _lyrics_locks.setdefault(key, threading.Lock()):
        level = saved_lyrics_level(lyrics_dir)
        if level == "word" or lyrics_locked(lyrics_dir):
            return level
        reference = library.reference_audio(song_dir)
        names = read_display_names(reference) if reference else {}
        fetch_and_save_lyrics(
            song_dir,
            names.get("artist") or artist,
            names.get("album") or album,
            names.get("title") or title,
            sanitize_filename(title),
            read_duration(reference) if reference else None,
        )
    library.invalidate(song_dir)
    return saved_lyrics_level(lyrics_dir)


@router.post("/add-processed", status_code=202)
async def add_processed_to_queue(song: ProcessedSongRequest) -> Dict[str, Any]:
    location = find_song_directory(song.artist, song.album, song.title)
    if location is None:
        raise HTTPException(status_code=404, detail="Processed song not found")
    song_dir, _, _ = location

    reference = await asyncio.to_thread(library.reference_audio, song_dir)
    if reference is None:
        raise HTTPException(status_code=409, detail="Processed song has no playable audio file")

    names = await asyncio.to_thread(read_display_names, reference)
    duration = await asyncio.to_thread(read_duration, reference)
    task_id = str(uuid.uuid4())
    item = QueueItem(
        task_id=task_id,
        duration_seconds=duration,
        file_path=str(reference.resolve()),
        raw_title=names.get("title") or song.title,
        raw_artist=names.get("artist") or song.artist,
        raw_album=names.get("album") or song.album,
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
    if get_lyrics_auto_fetch():
        asyncio.create_task(
            asyncio.to_thread(_refresh_lyrics, song_dir, song.artist, song.album, song.title)
        )
    return {"message": "Processed song added to Karaoke Queue", "item": item.model_dump()}


async def build_queue_snapshot(base_url: str) -> Dict[str, Any]:
    snapshot = await queue_manager.get_queue_snapshot()
    base = base_url.rstrip("/")

    def attach_assets(item: Dict[str, Any] | None) -> None:
        if item is None:
            return
        level, offset, cover, is_duet = library.queue_assets(
            item["artist"], item["album"], item["title"], item.get("output_dir")
        )
        item["lyrics_level"] = level
        item["is_duet"] = is_duet
        item["lyrics_offset_ms"] = offset
        item["cover_url"] = base + cover if cover else None

    def attach_all_assets() -> None:
        for item in snapshot["karaoke_queue"] + snapshot["processing_queue"]:
            attach_assets(item)
        attach_assets(snapshot["current_task"])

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

                # Only poll every 0.5s while a separation job is actively running.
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


class ProcessingReorderRequest(BaseModel):
    processing_queue: list[str]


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


def _locate(artist: str, album: str, title: str) -> tuple[Path, Path, int]:
    location = find_song_directory(artist, album, title)
    if location is None:
        raise HTTPException(status_code=404, detail="Song not found")
    return location


@songs_router.get("/songs")
async def list_songs(
    request: Request,
    refresh: bool = Query(default=False),
) -> Response:
    if refresh:
        await asyncio.to_thread(library.refresh_now)
    etag = await asyncio.to_thread(library.get_etag)
    if not refresh and request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers={"ETag": etag})
    songs = await asyncio.to_thread(library.list_songs, str(request.base_url))
    return JSONResponse(content=songs, headers={"ETag": etag, "Cache-Control": "no-cache"})


@songs_router.get("/songs/stream")
async def stream_songs(
    request: Request,
    refresh: bool = Query(default=False),
) -> StreamingResponse:
    """NDJSON: one JSON array of songs per line, so the UI can fill in while the library is scanned."""
    base_url = str(request.base_url)
    cancel = threading.Event()
    batches = library.stream_songs(base_url, cancel=cancel, force_refresh=refresh)

    async def body():
        try:
            while not await request.is_disconnected():
                batch = await asyncio.to_thread(next, batches, None)
                if batch is None:
                    return
                yield json.dumps(batch) + "\n"
        finally:
            cancel.set()

    return StreamingResponse(
        body(),
        media_type="application/x-ndjson",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@songs_router.get("/songs/{artist}/{album}/{title}")
async def get_song_manifest(
    request: Request,
    artist: str,
    album: str,
    title: str,
) -> Dict[str, Any]:
    record = await asyncio.to_thread(
        library.get_song, artist, album, title, str(request.base_url)
    )
    if record is None:
        raise HTTPException(status_code=404, detail="Song not found")
    return record


@search_router.get("/search")
async def search(
    request: Request,
    q: str = "",
    limit: int = Query(20, ge=1, le=200),
) -> Dict[str, Any]:
    base_url = str(request.base_url)
    result = await asyncio.to_thread(library.search_library, q, limit, base_url)
    needle = library.normalize_text(q)
    matches = []
    if needle:
        for playlist in await asyncio.to_thread(playlists.list_playlists):
            name = library.normalize_text(playlist["name"])
            if needle in name:
                matches.append((0 if name.startswith(needle) else 1, name, playlist))
    matches.sort(key=lambda m: (m[0], m[1]))
    result["playlists"] = []
    for _, _, playlist in matches[:limit]:
        rendered = playlists.render(playlist, base_url)
        result["playlists"].append(
            {
                "id": rendered["id"],
                "name": rendered["name"],
                "cover_urls": rendered["cover_urls"],
                "song_count": rendered["song_count"],
            }
        )
    return result


def _apply_metadata(
    old: tuple[str, str, str],
    old_song_dir: Path,
    root: Path,
    new: tuple[str, str, str],
    extended: Dict[str, Any],
    display: tuple[str, str, str] | None = None,
) -> Path:
    new_song_dir = (root / new[0] / new[1] / new[2]).resolve()
    if not new_song_dir.is_relative_to(root):
        raise HTTPException(status_code=400, detail="Invalid song metadata path")
    case_only = (
        new_song_dir != old_song_dir
        and str(new_song_dir).casefold() == str(old_song_dir).casefold()
        and new_song_dir.exists()
        and new_song_dir.samefile(old_song_dir)
    )
    if new_song_dir != old_song_dir and not case_only and new_song_dir.exists():
        raise HTTPException(status_code=409, detail="A song with that metadata already exists")

    files = audio_files(old_song_dir)
    if not files:
        raise HTTPException(status_code=400, detail="No audio files found for this song")
    display = display or new
    reference = library.reference_audio(old_song_dir)
    old_title = get_basic_tag(reference, "title") if reference else old[2]
    with tempfile.TemporaryDirectory(prefix="kanta-tags-") as temp:
        backups = []
        for index, audio_file in enumerate(files):
            backup = Path(temp) / str(index)
            shutil.copy2(audio_file, backup)
            backups.append((audio_file, backup))
        try:
            for audio_file in files:
                updates: Dict[str, Any] = dict(extended)
                updates["artist"], updates["album"] = display[0], display[1]
                existing_title = get_basic_tag(audio_file, "title")
                if existing_title and old_title and existing_title.startswith(old_title):
                    updates["title"] = display[2] + existing_title[len(old_title):]
                else:
                    updates["title"] = display[2]
                write_tags(audio_file, updates)
            if case_only:
                staging = old_song_dir.with_name(f".{old_song_dir.name}.{uuid.uuid4().hex[:8]}")
                old_song_dir.rename(staging)
                try:
                    staging.rename(new_song_dir)
                except OSError:
                    staging.rename(old_song_dir)
                    raise
            elif new_song_dir != old_song_dir:
                new_song_dir.parent.mkdir(parents=True, exist_ok=True)
                old_song_dir.rename(new_song_dir)
        except Exception:
            for audio_file, backup in backups:
                shutil.copy2(backup, audio_file)
            raise
    if new_song_dir != old_song_dir:
        _remove_empty_song_parents(old_song_dir, root)
    return new_song_dir


@songs_router.patch("/songs/{artist}/{album}/{title}/metadata")
async def update_song_metadata(
    request: Request,
    artist: str,
    album: str,
    title: str,
    metadata: SongMetadataRequest,
) -> Dict[str, Any]:
    old_song_dir, root, _ = _locate(artist, album, title)
    new_artist = sanitize_filename(metadata.artist) if metadata.artist is not None else artist
    new_album = sanitize_filename(metadata.album) if metadata.album is not None else album
    new_title = sanitize_filename(metadata.title) if metadata.title is not None else title
    if not all((new_artist, new_album, new_title)):
        raise HTTPException(status_code=400, detail="Artist, album, and title are required")

    extended: Dict[str, Any] = {}
    for field in EXTENDED_FIELDS:
        if field not in metadata.model_fields_set:
            continue
        value = getattr(metadata, field)
        if isinstance(value, str):
            value = value.strip() or None
        extended[field] = value

    try:
        new_song_dir = await asyncio.to_thread(
            _apply_metadata,
            (artist, album, title),
            old_song_dir,
            root,
            (new_artist, new_album, new_title),
            extended,
            (metadata.artist.strip() if metadata.artist is not None else artist,
             metadata.album.strip() if metadata.album is not None else album,
             metadata.title.strip() if metadata.title is not None else title),
        )
        await queue_manager.update_processed_song_metadata(
            artist,
            album,
            title,
            new_artist,
            new_album,
            new_title,
            old_song_dir,
            new_song_dir,
        )
    except (OSError, ValueError, mutagen.MutagenError) as exc:
        raise HTTPException(status_code=400, detail=f"Could not update song metadata: {exc}") from exc

    if (new_artist, new_album, new_title) != (artist, album, title):
        await asyncio.to_thread(
            playlists.rename_song, (artist, album, title), (new_artist, new_album, new_title)
        )
    library.invalidate(old_song_dir)
    library.invalidate(new_song_dir)
    record = await asyncio.to_thread(
        library.get_song, new_artist, new_album, new_title, str(request.base_url)
    )
    if record is None:
        raise HTTPException(status_code=500, detail="Metadata saved, but the updated song could not be loaded")
    return record


@songs_router.post("/songs/{artist}/{album}/{title}/lyrics/auto-fetch")
async def auto_fetch_song_lyrics(artist: str, album: str, title: str) -> Dict[str, Any]:
    """Pre-playback lyrics upgrade; a no-op when the auto-fetch setting is off."""
    song_dir, _, _ = _locate(artist, album, title)
    before = saved_lyrics_level(song_dir / "lyrics")
    if not get_lyrics_auto_fetch():
        return {"lyrics_level": before, "changed": False}
    after = await asyncio.to_thread(_refresh_lyrics, song_dir, artist, album, title)
    return {"lyrics_level": after, "changed": after != before}


@songs_router.put("/songs/{artist}/{album}/{title}/lyrics-timing")
async def update_lyrics_timing(
    artist: str,
    album: str,
    title: str,
    timing: LyricsTimingRequest,
) -> Dict[str, int]:
    song_dir, _, _ = _locate(artist, album, title)
    reference = await asyncio.to_thread(library.reference_audio, song_dir)
    duration = await asyncio.to_thread(read_duration, reference) if reference else None
    limit = max_offset_ms_for_duration(duration)
    if abs(timing.offset_ms) > limit:
        raise HTTPException(
            status_code=422,
            detail=f"offset_ms must be between -{limit} and {limit} (half the song duration)",
        )
    offset_ms = save_lyrics_offset_ms(song_dir / "lyrics", timing.offset_ms)
    library.invalidate(song_dir)
    return {"offset_ms": offset_ms}


def _image_to_cover_bytes(data: bytes) -> bytes:
    from PIL import Image, UnidentifiedImageError

    try:
        image = Image.open(io.BytesIO(data))
        image.load()
    except (UnidentifiedImageError, OSError) as exc:
        raise HTTPException(status_code=422, detail="Uploaded file is not a valid image") from exc
    if image.format == "JPEG":
        return data
    out = io.BytesIO()
    image.convert("RGB").save(out, format="JPEG", quality=92)
    return out.getvalue()


def _set_cover(song_dir: Path, data: bytes) -> None:
    covers_dir = song_dir / "covers"
    covers_dir.mkdir(parents=True, exist_ok=True)
    for old in covers_dir.iterdir():
        if old.is_file():
            old.unlink()
    (covers_dir / "cover.jpg").write_bytes(data)
    for audio_file in audio_files(song_dir):
        try:
            embed_cover(audio_file, data)
        except Exception:
            continue


def _clear_cover(song_dir: Path) -> None:
    covers_dir = song_dir / "covers"
    if covers_dir.is_dir():
        for old in covers_dir.iterdir():
            if old.is_file():
                old.unlink()
    for audio_file in audio_files(song_dir):
        try:
            remove_cover(audio_file)
        except Exception:
            continue


@songs_router.put("/songs/{artist}/{album}/{title}/cover")
async def upload_song_cover(
    request: Request, artist: str, album: str, title: str, file: UploadFile = File(...)
) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    data = await file.read(MAX_IMAGE_BYTES + 1)
    if len(data) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="Image too large")
    cover = await asyncio.to_thread(_image_to_cover_bytes, data)
    await asyncio.to_thread(_set_cover, song_dir, cover)
    library.invalidate(song_dir)
    record = await asyncio.to_thread(library.get_song, artist, album, title, str(request.base_url))
    return {"cover_url": record["cover_url"] if record else None}


def _remove_empty_song_parents(song_dir: Path, root: Path) -> None:
    for parent in (song_dir.parent, song_dir.parent.parent):
        if parent == root or not parent.is_relative_to(root):
            break
        try:
            parent.rmdir()
        except OSError as exc:
            if exc.errno not in (errno.ENOTEMPTY, errno.EEXIST):
                logger.warning("Could not remove empty song folder %s: %s", parent, exc)
            break


def _delete_song_files(song_dir: Path, root: Path) -> None:
    def _make_writable(func, path, _exc):
        # Windows refuses to delete read-only files (and files copied from read-only media).
        os.chmod(path, stat.S_IWRITE)
        func(path)

    shutil.rmtree(song_dir, onerror=_make_writable)
    _remove_empty_song_parents(song_dir, root)


@songs_router.delete("/songs/{artist}/{album}/{title}")
async def delete_song(artist: str, album: str, title: str) -> Dict[str, str]:
    song_dir, root, _ = _locate(artist, album, title)
    try:
        await asyncio.to_thread(_delete_song_files, song_dir, root)
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"Could not delete song: {exc}") from exc
    library.invalidate(song_dir)
    playlists.remove_song((artist, album, title))
    return {"message": "Song deleted"}


@songs_router.delete("/songs/{artist}/{album}/{title}/cover")
async def delete_song_cover(artist: str, album: str, title: str) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    await asyncio.to_thread(_clear_cover, song_dir)
    library.invalidate(song_dir)
    return {"cover_url": None}


def _clear_lyrics_files(lyrics_dir: Path, keep: Path | None = None) -> None:
    for pattern in ("*.ttml", "*.lrc"):
        for file in lyrics_dir.glob(pattern):
            if file != keep:
                file.unlink()


@songs_router.post("/songs/{artist}/{album}/{title}/lyrics")
async def upload_song_lyrics(
    artist: str, album: str, title: str, file: UploadFile = File(...)
) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    suffix = Path(file.filename or "").suffix.lower()
    if suffix not in {".lrc", ".ttml", ".srt", ".vtt"}:
        raise HTTPException(
            status_code=415, detail="Lyrics must be a .lrc, .ttml, .srt or .vtt file"
        )
    raw = await file.read(MAX_LYRICS_BYTES + 1)
    if len(raw) > MAX_LYRICS_BYTES:
        raise HTTPException(status_code=413, detail="Lyrics file too large")
    try:
        content = raw.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise HTTPException(status_code=422, detail="Lyrics file must be UTF-8 text") from exc

    if suffix in {".srt", ".vtt"}:
        content = convert_subtitles_to_lrc(content) or ""
        suffix = ".lrc"

    lyrics_dir = song_dir / "lyrics"
    lyrics_dir.mkdir(parents=True, exist_ok=True)
    target = lyrics_dir / f"{sanitize_filename(title)}{suffix}"
    staged = lyrics_dir / f".upload{suffix}"
    staged.write_text(content, encoding="utf-8")
    try:
        if classify_lyrics_file(staged) == "none":
            raise HTTPException(status_code=422, detail="No timed lyrics found in file")
        _clear_lyrics_files(lyrics_dir, keep=staged)
        staged.replace(target)
    finally:
        staged.unlink(missing_ok=True)
    (lyrics_dir / LOCK_FILE).write_text("", encoding="utf-8")
    library.invalidate(song_dir)
    return {"name": target.name, "lyrics_level": saved_lyrics_level(lyrics_dir)}


@songs_router.post("/songs/{artist}/{album}/{title}/lyrics/refetch")
async def refetch_song_lyrics(
    artist: str,
    album: str,
    title: str,
    options: RefetchLyricsRequest = Body(default=RefetchLyricsRequest()),
) -> Dict[str, Any]:
    """Search the enabled providers for lyrics and return the best match without saving it."""
    song_dir, _, _ = _locate(artist, album, title)
    reference = await asyncio.to_thread(library.reference_audio, song_dir)
    names = await asyncio.to_thread(read_display_names, reference) if reference else {}
    duration = await asyncio.to_thread(read_duration, reference) if reference else None
    candidate = await asyncio.to_thread(
        find_lyrics_candidate,
        names.get("artist") or artist,
        names.get("album") or album,
        names.get("title") or title,
        duration,
        options.mode,
    )
    return {"found": candidate is not None, **(candidate or {})}


class ApplyLyricsRequest(BaseModel):
    format: Literal["ttml", "lrc"]
    content: str


@songs_router.put("/songs/{artist}/{album}/{title}/lyrics/apply")
async def apply_song_lyrics(
    artist: str, album: str, title: str, lyrics: ApplyLyricsRequest
) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    if len(lyrics.content.encode("utf-8")) > MAX_LYRICS_BYTES:
        raise HTTPException(status_code=413, detail="Lyrics too large")
    lyrics_dir = song_dir / "lyrics"
    lyrics_dir.mkdir(parents=True, exist_ok=True)
    suffix = f".{lyrics.format}"
    target = lyrics_dir / f"{sanitize_filename(title)}{suffix}"
    staged = lyrics_dir / f".apply{suffix}"
    staged.write_text(lyrics.content, encoding="utf-8")
    try:
        if classify_lyrics_file(staged) == "none":
            raise HTTPException(status_code=422, detail="No timed lyrics found")
        _clear_lyrics_files(lyrics_dir, keep=staged)
        staged.replace(target)
    finally:
        staged.unlink(missing_ok=True)
    (lyrics_dir / LOCK_FILE).write_text("", encoding="utf-8")
    library.invalidate(song_dir)
    return {"name": target.name, "lyrics_level": saved_lyrics_level(lyrics_dir)}


@songs_router.delete("/songs/{artist}/{album}/{title}/lyrics")
async def delete_song_lyrics(artist: str, album: str, title: str) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    lyrics_dir = song_dir / "lyrics"
    lyrics_dir.mkdir(parents=True, exist_ok=True)
    _clear_lyrics_files(lyrics_dir)
    (lyrics_dir / LOCK_FILE).write_text("", encoding="utf-8")
    library.invalidate(song_dir)
    return {"lyrics_level": "none"}


def _analyze_replaygain(song_dir: Path) -> Dict[str, float]:
    reference = library.reference_audio(song_dir)
    if reference is None:
        raise HTTPException(status_code=409, detail="Song has no audio file to analyze")
    try:
        result = subprocess.run(
            [
                ffmpeg_path(), "-hide_banner", "-nostats", "-i", str(reference),
                "-vn", "-af", "ebur128=peak=true", "-f", "null", "-",
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=True,
            **subprocess_kwargs(),
        )
    except (OSError, subprocess.CalledProcessError) as exc:
        raise HTTPException(status_code=500, detail=f"Loudness analysis failed: {exc}") from exc

    summary = result.stderr.rsplit("Summary:", 1)[-1]
    loudness = re.search(r"I:\s*(-?\d+(?:\.\d+)?)\s*LUFS", summary)
    peak = re.search(r"Peak:\s*(-?\d+(?:\.\d+)?|-?inf)\s*dBFS", summary)
    if not loudness:
        raise HTTPException(status_code=500, detail="Could not measure loudness")
    peak_db = float(peak.group(1)) if peak and "inf" not in peak.group(1) else -120.0
    values = {
        "replaygain_track_gain": round(REFERENCE_LUFS - float(loudness.group(1)), 2),
        "replaygain_track_peak": round(10 ** (peak_db / 20), 6),
    }
    for audio_file in audio_files(song_dir):
        try:
            write_tags(audio_file, values)
        except Exception:
            continue
    return values


def _validate_analysis_options(options: SongAnalysisOptions) -> None:
    if not any((options.vocal_range, options.musical_key, options.bpm, options.replaygain)):
        raise HTTPException(status_code=400, detail="Select at least one analysis.")


def _find_vocal_stems(song_dir: Path) -> tuple[Path | None, Path | None]:
    """Return (primary_vocal_stem, fallback_vocal_stem), preferring Lead Vocals over full Vocals."""
    stems_dir = song_dir / "stems"
    try:
        files = list(stems_dir.iterdir())
    except FileNotFoundError:
        return None, None
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"Could not inspect vocal stems: {exc}") from exc

    def _by_suffix(suffix: str) -> Path | None:
        stems = sorted(
            (
                path for path in files
                if path.is_file()
                and path.suffix.casefold() in AUDIO_SUFFIXES
                and path.stem.casefold().endswith(suffix)
            ),
            key=lambda path: path.name.casefold(),
        )
        return stems[0] if stems else None

    lead = _by_suffix("(lead vocals)")
    full = _by_suffix("(vocals)")
    if lead is not None:
        return lead, full
    return full, None


def _find_vocal_stem(song_dir: Path) -> Path | None:
    return _find_vocal_stems(song_dir)[0]


def _vocal_stem_paths(song_dir: Path) -> tuple[Path, Path | None]:
    primary, fallback = _find_vocal_stems(song_dir)
    if primary is None:
        raise HTTPException(status_code=409, detail="Song has no vocal stem to analyze")
    return primary, fallback


def _sidecar_has_vocal_range(song_dir: Path) -> bool:
    sidecar = song_dir / library.SIDECAR_NAME
    try:
        value = json.loads(sidecar.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return False
    if not isinstance(value, dict):
        raise ValueError(f"Song sidecar must contain a JSON object: {sidecar}")
    return "vocal_range" in value


def _sidecar_has_analysis(song_dir: Path, field: str) -> bool:
    try:
        value = json.loads((song_dir / library.SIDECAR_NAME).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return False
    if not isinstance(value, dict):
        raise ValueError(f"Song sidecar must contain a JSON object: {song_dir / library.SIDECAR_NAME}")
    return field in value


def _analysis_audio_path(song_dir: Path) -> Path | None:
    masters = library.top_level_audio(song_dir)
    if masters:
        return masters[0]
    stems_dir = song_dir / "stems"
    try:
        instrumental_stems = sorted(
            (
                path for path in stems_dir.iterdir()
                if path.is_file()
                and path.suffix.casefold() in AUDIO_SUFFIXES
                and path.stem.casefold().endswith("(instrumental)")
            ),
            key=lambda path: path.name.casefold(),
        )
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"Could not inspect instrumental stems: {exc}") from exc
    return instrumental_stems[0] if instrumental_stems else None


def _key_analysis_audio_path(song_dir: Path) -> Path | None:
    """Prefer isolated lead vocals, falling back to vocals then master/instrumental."""
    return _find_vocal_stem(song_dir) or _analysis_audio_path(song_dir)


def _run_library_reanalysis(
    task_id: str, options: BatchSongAnalysisOptions
) -> None:
    task = tasks_db[task_id]
    analyzed = 0
    skipped = 0
    processed = 0
    total = 0
    try:
        check_cancellation_and_update(task_id, "Scanning processed songs...", 0)
        records = library.list_songs("")
        total = len(records)
        task["total"] = total

        for index, record in enumerate(records, start=1):
            title = record.get("title", "song")
            check_cancellation_and_update(
                task_id,
                f"Analyzing {index}/{total}: {title}",
                int((index - 1) * 100 / total) if total else 0,
            )
            song_dir = Path(record["path"])
            analyze_vocals = options.vocal_range
            if analyze_vocals and options.missing_only and _sidecar_has_vocal_range(song_dir):
                analyze_vocals = False
            analyze_key = options.musical_key and not (
                options.missing_only
                and (record.get("musical_key") is not None or _sidecar_has_analysis(song_dir, "musical_key"))
            )
            analyze_bpm = options.bpm and not (
                options.missing_only
                and (record.get("bpm") is not None or _sidecar_has_analysis(song_dir, "bpm"))
            )

            vocal_path = None
            vocal_fallback = None
            if analyze_vocals:
                try:
                    vocal_path, vocal_fallback = _vocal_stem_paths(song_dir)
                except HTTPException as exc:
                    if exc.status_code != 409:
                        raise
                    analyze_vocals = False

            if vocal_path is not None:
                _audio_analysis_executor.submit(
                    analyze_and_save_vocal_range, song_dir, vocal_path, vocal_fallback
                ).result()
                library.invalidate(song_dir)
            key_path = _key_analysis_audio_path(song_dir) if analyze_key else None
            bpm_path = _analysis_audio_path(song_dir) if analyze_bpm else None
            analysis_path = key_path or bpm_path
            if analysis_path is not None and (analyze_key or analyze_bpm):
                analysis_args = [
                    song_dir,
                    analysis_path,
                    analyze_key,
                    analyze_bpm,
                ]
                if analyze_key and analyze_bpm and bpm_path != analysis_path:
                    analysis_args.append(bpm_path)
                _audio_analysis_executor.submit(
                    analyze_and_save_track_metadata,
                    *analysis_args,
                ).result()
                library.invalidate(song_dir)
            if options.replaygain:
                _analyze_replaygain(song_dir)
                library.invalidate(song_dir)

            if vocal_path is not None or analysis_path is not None or options.replaygain:
                analyzed += 1
            else:
                skipped += 1

            processed = index
            task.update({"processed": processed, "analyzed": analyzed, "skipped": skipped})
            check_cancellation_and_update(
                task_id,
                f"Processed {processed}/{total}: {title}",
                int(processed * 100 / total) if total else 100,
            )

        check_cancellation_and_update(task_id, "Completed.", 100)
        task.update(
            {
                "status": "completed",
                "progress": 100,
                "step": "Completed.",
                "result": {
                    "total": total,
                    "processed": processed,
                    "analyzed": analyzed,
                    "skipped": skipped,
                },
            }
        )
    except TaskCancelledException as exc:
        task.update({"status": "cancelled", "step": "Cancelled by user.", "error": str(exc)})
    except Exception as exc:
        logger.exception("Library re-analysis task %s failed", task_id)
        task.update({"status": "failed", "step": "Error.", "error": str(exc)})
    finally:
        clear_task_control(task_id)


@songs_router.post("/songs/{artist}/{album}/{title}/vocal-range/analyze")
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
    changed = False
    try:
        if options.vocal_range:
            vocal_path, vocal_fallback = _vocal_stem_paths(song_dir)
            try:
                vocal_range = await asyncio.get_running_loop().run_in_executor(
                    _audio_analysis_executor,
                    analyze_and_save_vocal_range,
                    song_dir,
                    vocal_path,
                    vocal_fallback,
                )
            except (OSError, ValueError, RuntimeError) as exc:
                raise HTTPException(
                    status_code=500, detail=f"Vocal range analysis failed: {exc}"
                ) from exc
            changed = True
        if options.musical_key or options.bpm:
            key_path = _key_analysis_audio_path(song_dir) if options.musical_key else None
            bpm_path = _analysis_audio_path(song_dir) if options.bpm else None
            analysis_path = key_path or bpm_path
            if analysis_path is None:
                raise HTTPException(
                    status_code=409,
                    detail="Song has no vocal, master, or instrumental audio to analyze",
                )
            try:
                analysis_args = [
                    song_dir,
                    analysis_path,
                    options.musical_key,
                    options.bpm,
                ]
                if options.musical_key and options.bpm and bpm_path != analysis_path:
                    analysis_args.append(bpm_path)
                analysis_values = await asyncio.get_running_loop().run_in_executor(
                    _audio_analysis_executor,
                    analyze_and_save_track_metadata,
                    *analysis_args,
                )
            except (OSError, ValueError, RuntimeError) as exc:
                raise HTTPException(
                    status_code=500, detail=f"Key/BPM analysis failed: {exc}"
                ) from exc
            changed = True
        if options.replaygain:
            replaygain_values = await asyncio.to_thread(_analyze_replaygain, song_dir)
            changed = True
    finally:
        if changed:
            library.invalidate(song_dir)

    manifest = await asyncio.to_thread(
        library.get_song, artist, album, title, str(request.base_url)
    )
    if manifest is None:
        raise HTTPException(status_code=404, detail="Song not found")
    return {
        "vocal_range": vocal_range,
        "analysis": analysis_values,
        "replaygain": replaygain_values,
        "song": manifest,
    }


@songs_router.post("/songs/reanalyze", status_code=202)
async def start_library_reanalysis(
    options: BatchSongAnalysisOptions = Body(default=BatchSongAnalysisOptions()),
) -> Dict[str, Any]:
    _validate_analysis_options(options)
    task_id = str(uuid.uuid4())
    tasks_db[task_id] = {
        "task_id": task_id,
        "status": "pending",
        "progress": 0,
        "step": "Preparing library re-analysis...",
        "cancel_requested": False,
        "created_at": time.time(),
        "total": 0,
        "processed": 0,
        "analyzed": 0,
        "skipped": 0,
    }
    pause_events[task_id] = threading.Event()
    background_task = asyncio.create_task(asyncio.to_thread(_run_library_reanalysis, task_id, options))
    _analysis_background_tasks.add(background_task)
    background_task.add_done_callback(_analysis_background_tasks.discard)
    return {"task_id": task_id, "status": "pending"}


@songs_router.post("/songs/{artist}/{album}/{title}/replaygain/analyze")
async def analyze_song_replaygain(artist: str, album: str, title: str) -> Dict[str, float]:
    song_dir, _, _ = _locate(artist, album, title)
    values = await asyncio.to_thread(_analyze_replaygain, song_dir)
    library.invalidate(song_dir)
    return values