"""Song catalog, paginated SQLite queries, metadata updates, deletion, maintenance, batch tools, and FTS5 search."""
import asyncio
import errno
import json
import logging
import os
import shutil
import stat
import tempfile
import threading
import uuid
from pathlib import Path
from typing import Any, Dict, Literal, Optional

import mutagen
from fastapi import APIRouter, Body, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, Field

from app.routes.song_analysis import router as song_analysis_router
from app.routes.song_assets import router as song_assets_router
from app.services import batch_tools, library, playlists
from app.services.fsutil import atomic_write_json
from app.services.library_record import midi_bucket_name
from app.services.metadata import sanitize_filename
from app.services.midi_karaoke import (
    find_song_midi_file,
    promote_all_matching_standalone_midi,
)
from app.services.queue_manager import queue_manager
from app.services.settings import MIDI_ROOT_INDEX, find_song_directory
from app.services.tagging import (
    EXTENDED_FIELDS,
    audio_files,
    get_basic_tag,
    strip_stem_suffix,
    write_tags,
)

logger = logging.getLogger("uvicorn")

songs_router = APIRouter(prefix="/api", tags=["Songs"])
search_router = APIRouter(prefix="/api", tags=["Search"])


def _locate(artist: str, album: str, title: str) -> tuple[Path, Path, int]:
    location = find_song_directory(artist, album, title)
    if location is None:
        raise HTTPException(status_code=404, detail="Song not found")
    return location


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


class BatchLyricsRequest(BaseModel):
    scope: Literal["missing", "upgrade", "all"] = "upgrade"
    include_locked: bool = False


class BatchMetadataRequest(BaseModel):
    fields: list[str] = Field(default_factory=lambda: ["genre", "year", "cover"])
    conflict_policy: Literal["missing_only", "overwrite"] = "missing_only"
    dry_run: bool = True


class BatchCoversRequest(BaseModel):
    overwrite: bool = False
    dry_run: bool = True


class BatchMetadataApplyRequest(BaseModel):
    selections: list[dict[str, Any]]


class BatchMidiArchiveRequest(BaseModel):
    archive_path: str = Field(..., min_length=1, max_length=2048)
    mode: Literal["attach_only", "attach_and_import"] = "attach_only"
    overwrite_existing_midi: bool = False
    include_possible: bool = False
    verify_title_only_with_lyrics: bool = True
    max_standalone: int = Field(default=500, ge=0, le=50000)
    dry_run: bool = True


class BatchMidiRealignRequest(BaseModel):
    reset_tracks: bool = True


class LibraryCleanupRequest(BaseModel):
    clear_work_dirs: bool = True
    clear_image_cache: bool = True


class PromoteMidiRequest(BaseModel):
    overwrite: bool = False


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


@songs_router.get("/songs/page")
async def get_songs_page_endpoint(
    request: Request,
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=500),
    sort: str = Query(default="az"),
    lyrics_filter: str = Query(default="all"),
    source_filter: str = Query(default="all"),
    q: str = Query(default=""),
    singer_min_hz: Optional[float] = Query(default=None, gt=0),
    singer_max_hz: Optional[float] = Query(default=None, gt=0),
) -> Dict[str, Any]:
    return await asyncio.to_thread(
        library.get_songs_page,
        str(request.base_url),
        offset=offset,
        limit=limit,
        sort=sort,
        lyrics_filter=lyrics_filter,
        source_filter=source_filter,
        query=q,
        singer_min_hz=singer_min_hz,
        singer_max_hz=singer_max_hz,
    )


@songs_router.get("/catalog/albums")
async def get_albums_page_endpoint(
    request: Request,
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=500),
    sort: str = Query(default="az"),
) -> Dict[str, Any]:
    return await asyncio.to_thread(
        library.get_albums_page,
        str(request.base_url),
        offset=offset,
        limit=limit,
        sort=sort,
    )


@songs_router.get("/catalog/artists")
async def get_artists_page_endpoint(
    request: Request,
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=500),
    sort: str = Query(default="az"),
) -> Dict[str, Any]:
    return await asyncio.to_thread(
        library.get_artists_page,
        str(request.base_url),
        offset=offset,
        limit=limit,
        sort=sort,
    )


@songs_router.get("/catalog/genres")
async def get_genres_page_endpoint(
    request: Request,
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=500),
    sort: str = Query(default="az"),
) -> Dict[str, Any]:
    return await asyncio.to_thread(
        library.get_genres_page,
        str(request.base_url),
        offset=offset,
        limit=limit,
        sort=sort,
    )


@songs_router.get("/catalog/group-songs")
async def get_group_songs_endpoint(
    request: Request,
    kind: Literal["album", "artist", "genre"] = Query(...),
    key: str = Query(..., min_length=1),
) -> list[Dict[str, Any]]:
    return await asyncio.to_thread(
        library.get_group_songs,
        str(request.base_url),
        kind=kind,
        key=key,
    )


@songs_router.get("/songs/stream")
async def stream_songs(
    request: Request,
    refresh: bool = Query(default=False),
) -> StreamingResponse:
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


@songs_router.get("/library/stats")
async def get_library_stats_endpoint() -> Dict[str, Any]:
    return await asyncio.to_thread(library.get_library_stats)


@songs_router.post("/library/rescan")
async def rescan_library_endpoint() -> Dict[str, Any]:
    records = await asyncio.to_thread(library.refresh_now)
    return {"total_songs": len(records)}


@songs_router.post("/library/promote-midi")
async def promote_standalone_midi_endpoint(
    request: PromoteMidiRequest = Body(default=PromoteMidiRequest()),
) -> Dict[str, Any]:
    result = await asyncio.to_thread(
        promote_all_matching_standalone_midi,
        overwrite=request.overwrite,
    )
    for item in result.get("items") or ():
        old_key = item.get("old_key")
        new_key = item.get("new_key")
        old_dir = item.get("promoted_from")
        new_dir = item.get("song_dir")
        if (
            isinstance(old_key, list)
            and len(old_key) == 3
            and isinstance(new_key, list)
            and len(new_key) == 3
            and old_dir
            and new_dir
        ):
            await queue_manager.update_processed_song_metadata(
                str(old_key[0]),
                str(old_key[1]),
                str(old_key[2]),
                str(new_key[0]),
                str(new_key[1]),
                str(new_key[2]),
                Path(old_dir),
                Path(new_dir),
            )
    return result


@songs_router.post("/library/cleanup")
async def cleanup_library_endpoint(
    request: LibraryCleanupRequest = Body(default=LibraryCleanupRequest()),
) -> Dict[str, Any]:
    return await asyncio.to_thread(
        library.cleanup_library_caches,
        clear_work_dirs=request.clear_work_dirs,
        clear_image_cache=request.clear_image_cache,
    )


@songs_router.get("/batch/active")
def get_active_batch_endpoint() -> Dict[str, Any]:
    return batch_tools.get_active_batch_tasks()


@songs_router.post("/batch/lyrics", status_code=202)
async def start_batch_lyrics_endpoint(
    request: BatchLyricsRequest = Body(default=BatchLyricsRequest()),
) -> Dict[str, Any]:
    try:
        return await batch_tools.start_batch_lyrics(
            scope=request.scope,
            include_locked=request.include_locked,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@songs_router.post("/batch/metadata", status_code=202)
async def start_batch_metadata_endpoint(
    request: BatchMetadataRequest = Body(default=BatchMetadataRequest()),
) -> Dict[str, Any]:
    try:
        return await batch_tools.start_batch_metadata(
            fields=request.fields,
            conflict_policy=request.conflict_policy,
            dry_run=request.dry_run,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@songs_router.post("/batch/covers", status_code=202)
async def start_batch_covers_endpoint(
    request: BatchCoversRequest = Body(default=BatchCoversRequest()),
) -> Dict[str, Any]:
    try:
        return await batch_tools.start_batch_metadata(
            fields=["cover"],
            conflict_policy="overwrite" if request.overwrite else "missing_only",
            dry_run=request.dry_run,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@songs_router.post("/batch/metadata/apply")
async def apply_batch_metadata_endpoint(
    request: BatchMetadataApplyRequest,
) -> Dict[str, int]:
    return await asyncio.to_thread(batch_tools.apply_selected_metadata, request.selections)


@songs_router.post("/batch/midi-archive", status_code=202)
async def start_batch_midi_archive_endpoint(
    request: BatchMidiArchiveRequest,
) -> Dict[str, Any]:
    try:
        return await batch_tools.start_batch_midi_archive(
            archive_path=request.archive_path,
            mode=request.mode,
            overwrite_existing_midi=request.overwrite_existing_midi,
            include_possible=request.include_possible,
            verify_title_only_with_lyrics=request.verify_title_only_with_lyrics,
            max_standalone=request.max_standalone,
            dry_run=request.dry_run,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@songs_router.post("/batch/midi-realign", status_code=202)
async def start_batch_midi_realign_endpoint(
    request: BatchMidiRealignRequest = Body(default=BatchMidiRealignRequest()),
) -> Dict[str, Any]:
    try:
        return await batch_tools.start_batch_midi_realign(reset_tracks=request.reset_tracks)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


# Mount sub-routers before parameterized song routes so static paths like /songs/reanalyze match first.
songs_router.include_router(song_analysis_router)
songs_router.include_router(song_assets_router)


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


def _remove_empty_song_parents(song_dir: Path, root: Path) -> None:
    resolved_root = root.resolve()
    parent = song_dir.parent
    for _ in range(3):
        if parent == resolved_root or not parent.is_relative_to(resolved_root):
            break
        try:
            parent.rmdir()
        except OSError as exc:
            if exc.errno not in (errno.ENOTEMPTY, errno.EEXIST):
                logger.warning("Could not remove empty song folder %s: %s", parent, exc)
            break
        parent = parent.parent


def _delete_song_files(song_dir: Path, root: Path) -> None:
    def _make_writable(func, path, _exc):
        os.chmod(path, stat.S_IWRITE)
        func(path)

    shutil.rmtree(song_dir, onerror=_make_writable)
    _remove_empty_song_parents(song_dir, root)


def _rename_song_dir(old_song_dir: Path, new_song_dir: Path, case_only: bool) -> None:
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


def _apply_metadata(
    old: tuple[str, str, str],
    old_song_dir: Path,
    root: Path,
    root_index: int,
    new: tuple[str, str, str],
    extended: Dict[str, Any],
    display: tuple[str, str, str] | None = None,
) -> Path:
    if root_index == MIDI_ROOT_INDEX:
        bucket = midi_bucket_name(new[0], new[2])
        new_song_dir = (root / bucket / new[0] / new[1] / new[2]).resolve()
    else:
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

    display = display or new
    files = audio_files(old_song_dir)

    if not files:
        if find_song_midi_file(old_song_dir) is None:
            raise HTTPException(status_code=400, detail="No audio or MIDI files found for this song")
        sidecar_path = old_song_dir / ".kanta.json"
        try:
            data = json.loads(sidecar_path.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                data = {}
        except (FileNotFoundError, OSError, ValueError):
            data = {}
        data["display_artist"] = display[0]
        data["display_album"] = display[1]
        data["display_title"] = display[2]
        tags = data.get("tags")
        merged_tags = dict(tags) if isinstance(tags, dict) else {}
        merged_tags.update(extended)
        data["tags"] = merged_tags
        atomic_write_json(sidecar_path, data, indent=None)
        _rename_song_dir(old_song_dir, new_song_dir, case_only)
        if new_song_dir != old_song_dir:
            _remove_empty_song_parents(old_song_dir, root)
        if "musical_key" in extended or "bpm" in extended:
            library.update_sidecar_analysis_fields(new_song_dir, extended)
        return new_song_dir

    reference = library.reference_audio(old_song_dir)
    raw_ref_title = get_basic_tag(reference, "title") if reference else old[2]
    old_title = strip_stem_suffix(raw_ref_title) or old[2]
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
            _rename_song_dir(old_song_dir, new_song_dir, case_only)
        except Exception:
            for audio_file, backup in backups:
                shutil.copy2(backup, audio_file)
            raise
    if new_song_dir != old_song_dir:
        _remove_empty_song_parents(old_song_dir, root)
    if "musical_key" in extended or "bpm" in extended:
        library.update_sidecar_analysis_fields(new_song_dir, extended)
    return new_song_dir


@songs_router.patch("/songs/{artist}/{album}/{title}/metadata")
async def update_song_metadata(
    request: Request,
    artist: str,
    album: str,
    title: str,
    metadata: SongMetadataRequest,
) -> Dict[str, Any]:
    old_song_dir, root, root_index = _locate(artist, album, title)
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
            root_index,
            (new_artist, new_album, new_title),
            extended,
            (
                metadata.artist.strip() if metadata.artist is not None else artist,
                metadata.album.strip() if metadata.album is not None else album,
                metadata.title.strip() if metadata.title is not None else title,
            ),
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
        raise HTTPException(
            status_code=500, detail="Metadata saved, but the updated song could not be loaded"
        )
    return record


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