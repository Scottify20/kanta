"""Song catalog, paginated SQLite queries, metadata search/streaming batch edits, MIDI promotion, and FTS5 search."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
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

from app.routes._song_lookup import locate_song as _locate
from app.routes.song_analysis import router as song_analysis_router
from app.routes.song_assets import router as song_assets_router
from app.services.analysis import batch as batch_tools
from app.services.media import cover_art
from app.services.catalog import service as library
from app.services.config import playlists
from app.services.analysis.batch.metadata import search_metadata_candidates
from app.services.core.fsutil import atomic_write_json
from app.services.catalog.record import midi_bucket_name
from app.services.media.metadata import sanitize_filename
from app.services.midi.karaoke import (
    find_song_midi_file,
    find_studio_match_for_midi,
    promote_all_matching_standalone_midi,
    promote_specific_standalone_midi,
)
from app.services.midi.metadata import read_sidecar
from app.services.separation.queue_manager import queue_manager
from app.services.config.settings import MIDI_ROOT_INDEX, find_song_directory
from app.services.media.tagging import (
    EXTENDED_FIELDS,
    audio_files,
    embed_cover,
    get_basic_tag,
    read_display_names,
    strip_stem_suffix,
    write_tags,
)

logger = logging.getLogger("uvicorn")

songs_router = APIRouter(prefix="/api", tags=["Songs"])
search_router = APIRouter(prefix="/api", tags=["Search"])


def _resolve_existing_display_names(
    song_dir: Path, artist: str, album: str, title: str
) -> tuple[str, str, str]:
    """Read real un-sanitized display names so partial edits never overwrite untouched punctuation."""
    indexed = library.lookup(artist, album, title)
    if indexed:
        return (
            str(indexed.get("display_artist") or artist),
            str(indexed.get("display_album") or album),
            str(indexed.get("display_title") or title),
        )
    ref = library.reference_audio(song_dir)
    if ref is not None:
        names = read_display_names(ref)
        return (
            str(names.get("artist") or artist),
            str(names.get("album") or album),
            str(names.get("title") or title),
        )
    sidecar = read_sidecar(song_dir)
    return (
        str(sidecar.get("display_artist") or artist),
        str(sidecar.get("display_album") or album),
        str(sidecar.get("display_title") or title),
    )


class SongTargetModel(BaseModel):
    artist: str
    album: str
    title: str


class SongMetadataRequest(BaseModel):
    artist: Optional[str] = None
    album: Optional[str] = None
    title: Optional[str] = None
    album_artist: Optional[str] = None
    year: Optional[int] = Field(default=None, ge=0, le=9999)
    genre: Optional[str] = None
    language: Optional[str] = Field(default=None, max_length=64)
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


class BatchSongMetadataEditRequest(BaseModel):
    songs: list[SongTargetModel] = Field(..., min_length=1, max_length=5000)
    changes: SongMetadataRequest
    cover_url: Optional[str] = Field(default=None, max_length=2048)


class SongMetadataSearchRequest(BaseModel):
    artist: str = Field(default="", max_length=256)
    album: str = Field(default="", max_length=256)
    title: str = Field(default="", max_length=256)
    duration_seconds: Optional[float] = Field(default=None, ge=0)
    sources: Optional[list[str]] = None
    limit: int = Field(default=12, ge=1, le=24)


class PromoteSingleMidiRequest(BaseModel):
    target_artist: str
    target_album: str
    target_title: str
    overwrite: bool = False


class BatchLyricsRequest(BaseModel):
    scope: Literal["missing", "upgrade", "all"] = "upgrade"
    include_locked: bool = False
    songs: Optional[list[SongTargetModel]] = None
    source_scope: Literal["all", "studio", "midi"] = "all"


class BatchMetadataRequest(BaseModel):
    fields: list[str] = Field(default_factory=lambda: ["genre", "year", "cover"])
    conflict_policy: Literal["missing_only", "overwrite"] = "missing_only"
    dry_run: bool = True
    songs: Optional[list[SongTargetModel]] = None
    source_scope: Literal["all", "studio", "midi"] = "all"


class BatchCoversRequest(BaseModel):
    overwrite: bool = False
    dry_run: bool = True
    songs: Optional[list[SongTargetModel]] = None
    source_scope: Literal["all", "studio", "midi"] = "all"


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
        await asyncio.to_thread(library.rescan_now)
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
    language: str = Query(default=""),
    q: str = Query(default=""),
    singer_min_hz: Optional[float] = Query(default=None, gt=0),
    singer_max_hz: Optional[float] = Query(default=None, gt=0),
    singer_tessitura_max_hz: Optional[float] = Query(default=None, gt=0),
) -> Dict[str, Any]:
    return await asyncio.to_thread(
        library.get_songs_page,
        str(request.base_url),
        offset=offset,
        limit=limit,
        sort=sort,
        lyrics_filter=lyrics_filter,
        source_filter=source_filter,
        language=language,
        query=q,
        singer_min_hz=singer_min_hz,
        singer_max_hz=singer_max_hz,
        singer_tessitura_max_hz=singer_tessitura_max_hz,
    )


@songs_router.post("/songs/metadata/search")
async def search_song_metadata_endpoint(body: SongMetadataSearchRequest) -> Dict[str, Any]:
    candidates = await asyncio.to_thread(
        search_metadata_candidates,
        body.artist,
        body.title,
        body.album,
        duration_seconds=body.duration_seconds,
        sources=body.sources,
        limit=body.limit,
    )
    return {"candidates": candidates}


@songs_router.get("/songs/match-studio")
async def match_studio_for_midi_endpoint(
    request: Request,
    artist: str = Query(default=""),
    title: str = Query(default=""),
) -> Dict[str, Any]:
    match = await asyncio.to_thread(find_studio_match_for_midi, artist, title)
    if match is None:
        return {"match": None}
    base = str(request.base_url).rstrip("/")
    if match.get("cover_url") and not str(match["cover_url"]).startswith(("http://", "https://")):
        match = {**match, "cover_url": base + str(match["cover_url"])}
    return {"match": match}


@songs_router.get("/catalog/languages")
async def get_catalog_languages_endpoint() -> Dict[str, Any]:
    languages = await asyncio.to_thread(library.list_languages)
    return {"languages": languages}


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
            try:
                await asyncio.to_thread(batches.close)
            except Exception:
                pass

    return StreamingResponse(
        body(),
        media_type="application/x-ndjson",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@songs_router.get("/library/status")
async def get_library_status_endpoint() -> Dict[str, Any]:
    return await asyncio.to_thread(library.get_scan_status)


@songs_router.get("/library/stats")
async def get_library_stats_endpoint() -> Dict[str, Any]:
    return await asyncio.to_thread(library.get_library_stats)


@songs_router.post("/library/rescan")
async def rescan_library_endpoint() -> Dict[str, Any]:
    total = await asyncio.to_thread(library.rescan_now)
    return {"total_songs": total}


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
        targets = [s.model_dump() for s in request.songs] if request.songs else None
        return await batch_tools.start_batch_lyrics(
            scope=request.scope,
            include_locked=request.include_locked,
            songs=targets,
            source_scope=request.source_scope,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@songs_router.post("/batch/metadata", status_code=202)
async def start_batch_metadata_endpoint(
    request: BatchMetadataRequest = Body(default=BatchMetadataRequest()),
) -> Dict[str, Any]:
    try:
        targets = [s.model_dump() for s in request.songs] if request.songs else None
        return await batch_tools.start_batch_metadata(
            fields=request.fields,
            conflict_policy=request.conflict_policy,
            dry_run=request.dry_run,
            songs=targets,
            source_scope=request.source_scope,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@songs_router.post("/batch/covers", status_code=202)
async def start_batch_covers_endpoint(
    request: BatchCoversRequest = Body(default=BatchCoversRequest()),
) -> Dict[str, Any]:
    try:
        targets = [s.model_dump() for s in request.songs] if request.songs else None
        return await batch_tools.start_batch_metadata(
            fields=["cover"],
            conflict_policy="overwrite" if request.overwrite else "missing_only",
            dry_run=request.dry_run,
            songs=targets,
            source_scope=request.source_scope,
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


def _update_sidecar_language(song_dir: Path, language: Optional[str]) -> None:
    sidecar_path = song_dir / ".kanta.json"
    try:
        loaded = json.loads(sidecar_path.read_text(encoding="utf-8"))
        data = loaded if isinstance(loaded, dict) else {}
    except (FileNotFoundError, OSError, ValueError):
        data = {}
    cleaned = (language or "").strip() or None
    if cleaned is None:
        data.pop("language", None)
    else:
        data["language"] = cleaned
    midi_meta = data.get("midi_karaoke")
    if isinstance(midi_meta, dict):
        midi_meta["language"] = cleaned
    atomic_write_json(sidecar_path, data, indent=None)


def _apply_metadata(
    old: tuple[str, str, str],
    old_song_dir: Path,
    root: Path,
    root_index: int,
    new: tuple[str, str, str],
    extended: Dict[str, Any],
    display: tuple[str, str, str] | None = None,
    *,
    has_language_update: bool = False,
    language_value: Optional[str] = None,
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
        if has_language_update:
            cleaned_lang = (language_value or "").strip() or None
            if cleaned_lang is None:
                data.pop("language", None)
            else:
                data["language"] = cleaned_lang
            midi_meta = data.get("midi_karaoke")
            if isinstance(midi_meta, dict):
                midi_meta["language"] = cleaned_lang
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

    def _tag_one(audio_file: Path) -> None:
        updates: Dict[str, Any] = dict(extended)
        updates["artist"], updates["album"] = display[0], display[1]
        existing_title = get_basic_tag(audio_file, "title")
        if existing_title and old_title and existing_title.startswith(old_title):
            updates["title"] = display[2] + existing_title[len(old_title):]
        else:
            updates["title"] = display[2]
        write_tags(audio_file, updates)

    with tempfile.TemporaryDirectory(prefix="kanta-tags-") as temp:
        backups = []
        for index, audio_file in enumerate(files):
            backup = Path(temp) / str(index)
            shutil.copy2(audio_file, backup)
            backups.append((audio_file, backup))
        try:
            if len(files) == 1:
                _tag_one(files[0])
            else:
                with ThreadPoolExecutor(max_workers=min(4, len(files))) as pool:
                    list(pool.map(_tag_one, files))
            _rename_song_dir(old_song_dir, new_song_dir, case_only)
        except Exception:
            for audio_file, backup in backups:
                shutil.copy2(backup, audio_file)
            raise
    if new_song_dir != old_song_dir:
        _remove_empty_song_parents(old_song_dir, root)
    if "musical_key" in extended or "bpm" in extended:
        library.update_sidecar_analysis_fields(new_song_dir, extended)
    if has_language_update:
        _update_sidecar_language(new_song_dir, language_value)
    return new_song_dir


def _extract_batch_extended(changes: SongMetadataRequest) -> tuple[Dict[str, Any], bool]:
    fields_set = changes.model_fields_set
    has_language_update = "language" in fields_set
    extended: Dict[str, Any] = {}
    for field in EXTENDED_FIELDS:
        if field not in fields_set:
            continue
        value = getattr(changes, field)
        if isinstance(value, str):
            value = value.strip() or None
        extended[field] = value
    return extended, has_language_update


async def _apply_batch_one(
    target: SongTargetModel,
    changes: SongMetadataRequest,
    extended_template: Dict[str, Any],
    has_language_update: bool,
    cover_bytes: Optional[bytes],
) -> tuple[Optional[Dict[str, str]], list[Path], Optional[Dict[str, str]]]:
    loc = find_song_directory(target.artist, target.album, target.title)
    if loc is None:
        return None, [], {"title": target.title, "error": "Song not found"}

    old_song_dir, root, root_index = loc
    fields_set = changes.model_fields_set
    new_artist = (
        sanitize_filename(changes.artist)
        if "artist" in fields_set and changes.artist is not None
        else target.artist
    )
    new_album = (
        sanitize_filename(changes.album)
        if "album" in fields_set and changes.album is not None
        else target.album
    )
    new_title = (
        sanitize_filename(changes.title)
        if "title" in fields_set and changes.title is not None
        else target.title
    )
    if not all((new_artist, new_album, new_title)):
        return None, [], {"title": target.title, "error": "Artist, album, and title cannot be empty"}

    existing_artist, existing_album, existing_title = await asyncio.to_thread(
        _resolve_existing_display_names, old_song_dir, target.artist, target.album, target.title
    )
    disp_artist = (
        changes.artist.strip()
        if "artist" in fields_set and changes.artist is not None
        else existing_artist
    )
    disp_album = (
        changes.album.strip()
        if "album" in fields_set and changes.album is not None
        else existing_album
    )
    disp_title = (
        changes.title.strip()
        if "title" in fields_set and changes.title is not None
        else existing_title
    )

    try:
        new_song_dir = await asyncio.to_thread(
            _apply_metadata,
            (target.artist, target.album, target.title),
            old_song_dir,
            root,
            root_index,
            (new_artist, new_album, new_title),
            dict(extended_template),
            (disp_artist, disp_album, disp_title),
            has_language_update=has_language_update,
            language_value=changes.language,
        )

        if cover_bytes:
            def _apply_cov(sdir: Path, data: bytes) -> None:
                cdir = sdir / "covers"
                cdir.mkdir(parents=True, exist_ok=True)
                for old in cdir.iterdir():
                    if old.is_file():
                        old.unlink(missing_ok=True)
                (cdir / "cover.jpg").write_bytes(data)
                for af in audio_files(sdir):
                    try:
                        embed_cover(af, data)
                    except Exception:
                        continue

            await asyncio.to_thread(_apply_cov, new_song_dir, cover_bytes)

        touched: list[Path] = []
        if new_song_dir != old_song_dir:
            touched.append(old_song_dir)
            await queue_manager.update_processed_song_metadata(
                target.artist,
                target.album,
                target.title,
                new_artist,
                new_album,
                new_title,
                old_song_dir,
                new_song_dir,
            )
            await asyncio.to_thread(
                playlists.rename_song,
                (target.artist, target.album, target.title),
                (new_artist, new_album, new_title),
            )
        touched.append(new_song_dir)
        return (
            {
                "old_artist": target.artist,
                "old_album": target.album,
                "old_title": target.title,
                "new_artist": new_artist,
                "new_album": new_album,
                "new_title": new_title,
            },
            touched,
            None,
        )
    except HTTPException as exc:
        return None, [], {"title": target.title, "error": str(exc.detail)}
    except Exception as exc:
        return None, [], {"title": target.title, "error": str(exc)}


@songs_router.patch("/songs/batch/metadata")
async def batch_update_song_metadata(
    request: Request,
    body: BatchSongMetadataEditRequest,
) -> Dict[str, Any]:
    """Apply shared tag (and optional cover) edits across multiple selected songs in one batched DB upsert."""
    extended_template, has_language_update = _extract_batch_extended(body.changes)
    cover_bytes: Optional[bytes] = None
    if body.cover_url and cover_art.is_trusted_cover_url(body.cover_url):
        cover_bytes = await asyncio.to_thread(cover_art.download_cover_jpeg, body.cover_url)

    updated_records: list[Dict[str, str]] = []
    failed_items: list[Dict[str, str]] = []
    touched_dirs: list[Path] = []
    base_url = str(request.base_url)

    for target in body.songs:
        rec, touched, err = await _apply_batch_one(
            target, body.changes, extended_template, has_language_update, cover_bytes
        )
        if rec:
            updated_records.append(rec)
            touched_dirs.extend(touched)
        elif err:
            failed_items.append(err)

    if touched_dirs:
        await asyncio.to_thread(library.upsert_song_dirs_batch, touched_dirs)

    def _load_updated() -> list[Dict[str, Any]]:
        out: list[Dict[str, Any]] = []
        for item in updated_records:
            rec = library.get_indexed_song(
                item["new_artist"],
                item["new_album"],
                item["new_title"],
                base_url,
            ) or library.get_song(
                item["new_artist"],
                item["new_album"],
                item["new_title"],
                base_url,
            )
            if rec is not None:
                out.append(rec)
        return out

    songs_out = await asyncio.to_thread(_load_updated)

    return {
        "updated": len(songs_out),
        "failed": len(failed_items),
        "errors": failed_items,
        "songs": songs_out,
    }


@songs_router.post("/songs/batch/metadata/stream")
async def batch_update_song_metadata_stream(
    request: Request,
    body: BatchSongMetadataEditRequest,
) -> StreamingResponse:
    """Stream per-song NDJSON progress while applying shared metadata edits across multiple songs."""
    base_url = str(request.base_url)
    extended_template, has_language_update = _extract_batch_extended(body.changes)

    async def event_stream():
        try:
            total = len(body.songs)
            cover_bytes: Optional[bytes] = None
            if body.cover_url and cover_art.is_trusted_cover_url(body.cover_url):
                yield json.dumps({
                    "type": "progress",
                    "processed": 0,
                    "total": total,
                    "updated": 0,
                    "failed": 0,
                    "progress": 0,
                    "current_title": "Downloading cover art…",
                }) + "\n"
                cover_bytes = await asyncio.to_thread(cover_art.download_cover_jpeg, body.cover_url)

            updated_records: list[Dict[str, str]] = []
            failed_items: list[Dict[str, str]] = []
            touched_dirs: list[Path] = []

            for idx, target in enumerate(body.songs, start=1):
                rec, touched, err = await _apply_batch_one(
                    target, body.changes, extended_template, has_language_update, cover_bytes
                )
                if rec:
                    updated_records.append(rec)
                    touched_dirs.extend(touched)
                elif err:
                    failed_items.append(err)

                pct = int(idx * 95 / max(1, total))
                yield json.dumps({
                    "type": "progress",
                    "processed": idx,
                    "total": total,
                    "updated": len(updated_records),
                    "failed": len(failed_items),
                    "progress": pct,
                    "current_title": target.title,
                }) + "\n"

            if touched_dirs:
                yield json.dumps({
                    "type": "progress",
                    "processed": total,
                    "total": total,
                    "updated": len(updated_records),
                    "failed": len(failed_items),
                    "progress": 97,
                    "current_title": "Updating catalog index…",
                }) + "\n"
                await asyncio.to_thread(library.upsert_song_dirs_batch, touched_dirs)

            def _load_updated() -> list[Dict[str, Any]]:
                out: list[Dict[str, Any]] = []
                for item in updated_records:
                    rec = library.get_indexed_song(
                        item["new_artist"],
                        item["new_album"],
                        item["new_title"],
                        base_url,
                    ) or library.get_song(
                        item["new_artist"],
                        item["new_album"],
                        item["new_title"],
                        base_url,
                    )
                    if rec is not None:
                        out.append(rec)
                return out

            songs_out = await asyncio.to_thread(_load_updated)

            yield json.dumps({
                "type": "done",
                "updated": len(songs_out),
                "failed": len(failed_items),
                "errors": failed_items,
                "songs": songs_out,
            }) + "\n"
        except Exception as exc:
            logger.exception("[BatchEdit] Stream failed")
            yield json.dumps({"type": "error", "detail": str(exc)}) + "\n"

    return StreamingResponse(
        event_stream(),
        media_type="application/x-ndjson",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# Mount sub-routers before parameterized song routes so static paths match first.
songs_router.include_router(song_analysis_router)
songs_router.include_router(song_assets_router)


@songs_router.post("/songs/{artist}/{album}/{title}/promote-midi")
async def promote_single_midi_endpoint(
    request: Request,
    artist: str,
    album: str,
    title: str,
    body: PromoteSingleMidiRequest,
) -> Dict[str, Any]:
    """Promote one standalone MIDI song into a user-confirmed matching studio song."""
    standalone_dir, _, _ = _locate(artist, album, title)
    studio_dir, _, _ = _locate(body.target_artist, body.target_album, body.target_title)
    result = await asyncio.to_thread(
        promote_specific_standalone_midi,
        standalone_dir,
        (artist, album, title),
        studio_dir,
        overwrite=body.overwrite,
    )
    if result is None:
        raise HTTPException(
            status_code=409,
            detail="Could not promote MIDI into the target song (it may already have MIDI attached).",
        )

    await queue_manager.update_processed_song_metadata(
        artist,
        album,
        title,
        body.target_artist,
        body.target_album,
        body.target_title,
        standalone_dir,
        studio_dir,
    )
    manifest = await asyncio.to_thread(
        library.get_song,
        body.target_artist,
        body.target_album,
        body.target_title,
        str(request.base_url),
    )
    return {**result, "song": manifest}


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

    existing_artist, existing_album, existing_title = await asyncio.to_thread(
        _resolve_existing_display_names, old_song_dir, artist, album, title
    )

    has_language_update = "language" in metadata.model_fields_set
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
                metadata.artist.strip() if metadata.artist is not None else existing_artist,
                metadata.album.strip() if metadata.album is not None else existing_album,
                metadata.title.strip() if metadata.title is not None else existing_title,
            ),
            has_language_update=has_language_update,
            language_value=metadata.language,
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
    if old_song_dir != new_song_dir:
        library.invalidate(old_song_dir)
    library.invalidate(new_song_dir)

    base_url = str(request.base_url)
    record = await asyncio.to_thread(
        lambda: library.get_indexed_song(new_artist, new_album, new_title, base_url)
        or library.get_song(new_artist, new_album, new_title, base_url)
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
    kind: str = Query(default="all"),
    source: str = Query(default="all"),
    word_sync: bool = Query(default=False),
    duets: bool = Query(default=False),
    natural_fit: bool = Query(default=False),
    language: str = Query(default=""),
    singer_min_hz: Optional[float] = Query(default=None, gt=0),
    singer_max_hz: Optional[float] = Query(default=None, gt=0),
    singer_tessitura_max_hz: Optional[float] = Query(default=None, gt=0),
) -> Dict[str, Any]:
    base_url = str(request.base_url)
    kind_norm = (kind or "all").strip().lower()
    source_norm = (source or "all").strip().lower()
    lang_clean = (language or "").strip()

    result = await asyncio.to_thread(
        library.search_library,
        q,
        limit,
        base_url,
        kind=kind_norm,
        source_filter=source_norm,
        word_sync_only=word_sync,
        duets_only=duets,
        natural_fit_only=natural_fit,
        language=lang_clean,
        singer_min_hz=singer_min_hz,
        singer_max_hz=singer_max_hz,
        singer_tessitura_max_hz=singer_tessitura_max_hz,
    )

    has_song_filters = (
        source_norm != "all"
        or word_sync
        or duets
        or natural_fit
        or (bool(lang_clean) and lang_clean.lower() != "all")
    )
    want_playlists = kind_norm == "playlists" or (kind_norm == "all" and not has_song_filters)

    result["playlists"] = []
    needle = library.normalize_text(q)
    if want_playlists and needle:
        matches = []
        for playlist in await asyncio.to_thread(playlists.list_playlists):
            name = library.normalize_text(playlist["name"])
            if needle in name:
                matches.append((0 if name.startswith(needle) else 1, name, playlist))
        matches.sort(key=lambda m: (m[0], m[1]))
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