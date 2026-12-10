"""Per-song cover art, lyrics (with live streaming & MIDI/hybrid fusion), playback-safe enrichment, and melody guide routes."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
import io
import json
import logging
import shutil
import threading
import time
from pathlib import Path
from typing import Any, Dict, Literal, Optional

from fastapi import APIRouter, Body, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import Response, StreamingResponse
import httpx
from pydantic import BaseModel, Field

from app.services import cover_art, library
from app.services.batch_metadata import ITUNES_HEADERS, _lookup_itunes_track
from app.services.fsutil import atomic_write_json
from app.services.lyrics import (
    LOCK_FILE,
    classify_lyrics_file,
    convert_subtitles_to_lrc,
    fetch_and_save_lyrics,
    find_all_lyrics_candidates,
    find_lyrics_candidate,
    iter_all_lyrics_candidates,
    lyrics_locked,
    max_offset_ms_for_duration,
    save_lyrics_offset_ms,
    save_lyrics_result,
    saved_lyrics_level,
)
from app.services.lyrics_sync import auto_sync_song_lyrics
from app.services.melody_guide import (
    MELODY_LOCK_NAME,
    clear_melody_override,
    export_melody_guide_to_midi,
    melody_dir,
    melody_locked,
    read_melody_guide,
    save_melody_guide,
)
from app.services.metadata import sanitize_filename
from app.services.midi_karaoke import (
    MAX_MIDI_BYTES,
    extract_saved_melody_streams,
    extract_saved_muted_channels,
    find_song_midi_file,
    ingest_midi_karaoke_file,
    is_melody_disabled,
    is_midi_filename,
    midi_dir,
    midi_lyrics_path,
    midi_melody_path,
    parse_midi_karaoke,
    reconcile_song_midi_lyrics,
    update_song_midi_muted_channels,
)
from app.services.midi_metadata import read_sidecar, song_has_audio
from app.services.settings import find_song_directory, get_lyrics_auto_fetch
from app.services.tagging import (
    audio_files,
    embed_cover,
    read_display_names,
    read_duration,
    remove_cover,
)

logger = logging.getLogger("uvicorn")
router = APIRouter()

MAX_IMAGE_BYTES = 20 * 1024 * 1024
MAX_LYRICS_BYTES = 5 * 1024 * 1024
MAX_MELODY_BYTES = MAX_MIDI_BYTES
MISS_CACHE_TTL_SECONDS = 7 * 24 * 3600

_lyrics_locks: dict[str, threading.Lock] = {}
_enrich_locks: dict[str, threading.Lock] = {}


def _locate(artist: str, album: str, title: str) -> tuple[Path, Path, int]:
    location = find_song_directory(artist, album, title)
    if location is None:
        raise HTTPException(status_code=404, detail="Song not found")
    return location


def _resolve_melody_program(parsed: dict[str, Any]) -> Optional[int]:
    track = parsed.get("melody_track")
    channel = parsed.get("melody_channel")
    candidates = parsed.get("candidates") or []
    for cand in candidates:
        if not isinstance(cand, dict):
            continue
        if cand.get("track") == track and cand.get("channel") == channel:
            prog = cand.get("program")
            if isinstance(prog, int) and 0 <= prog <= 127:
                return prog
    for cand in candidates:
        if isinstance(cand, dict) and cand.get("channel") == channel:
            prog = cand.get("program")
            if isinstance(prog, int) and 0 <= prog <= 127:
                return prog
    return None


def _read_symbolic_melody_guide(song_dir: Path) -> Optional[dict[str, Any]]:
    guide = read_melody_guide(song_dir)
    if guide is None:
        return None
    source = str(guide.get("source") or "")
    engine = str(guide.get("engine") or "").lower()
    if source == "extracted" or engine.startswith(("game", "swiftf0")):
        return None

    existing_prog = guide.get("midi_program")
    if isinstance(existing_prog, int) and 0 <= existing_prog <= 127:
        return guide

    sidecar = read_sidecar(song_dir)
    midi_meta = sidecar.get("midi_karaoke")
    midi_meta = midi_meta if isinstance(midi_meta, dict) else {}

    prog: Optional[int] = None
    saved_prog = midi_meta.get("melody_program")
    if isinstance(saved_prog, int) and 0 <= saved_prog <= 127:
        prog = saved_prog
    else:
        midi_file = find_song_midi_file(song_dir)
        if midi_file is not None:
            try:
                parsed = parse_midi_karaoke(
                    midi_file.read_bytes(),
                    filename=midi_file.name,
                    preferred_streams=extract_saved_melody_streams(midi_meta),
                    disable_melody=is_melody_disabled(midi_meta),
                )
                prog = _resolve_melody_program(parsed)
            except Exception as exc:
                logger.debug("[SongAssets] Could not resolve MIDI melody program for %s: %s", song_dir.name, exc)

    if prog is not None:
        guide = {**guide, "midi_program": prog}
        try:
            atomic_write_json(melody_dir(song_dir) / "melody.json", guide, indent=None)
        except OSError:
            pass
    return guide


def _reconcile_midi_if_present(song_dir: Path, title: str) -> None:
    """Keep MIDI-only & hybrid lyrics reflowed, upgraded (line->word), uncensored, and aligned."""
    if find_song_midi_file(song_dir) is None:
        return
    try:
        reconcile_song_midi_lyrics(song_dir, title_dir=sanitize_filename(title))
    except Exception as exc:
        logger.warning("[SongAssets] Could not reconcile MIDI lyrics for %s: %s", song_dir.name, exc)


def _song_names_and_duration(
    song_dir: Path, artist: str, album: str, title: str
) -> tuple[dict[str, Optional[str]], Optional[float]]:
    reference = library.reference_audio(song_dir)
    if reference is not None:
        return read_display_names(reference), read_duration(reference)
    indexed = library.lookup(artist, album, title) or {}
    names = {
        "artist": indexed.get("display_artist") or artist,
        "album": indexed.get("display_album") or album,
        "title": indexed.get("display_title") or title,
    }
    raw_dur = indexed.get("duration_seconds")
    duration = float(raw_dur) if isinstance(raw_dur, (int, float)) and raw_dur > 0 else None
    return names, duration


class CoverSearchRequest(BaseModel):
    artist: Optional[str] = Field(default=None, max_length=256)
    album: Optional[str] = Field(default=None, max_length=256)
    title: Optional[str] = Field(default=None, max_length=256)
    limit: int = Field(default=8, ge=1, le=20)


class CoverApplyRequest(BaseModel):
    url: str = Field(..., max_length=2048)


class LyricsTimingRequest(BaseModel):
    offset_ms: int


class AutoSyncLyricsRequest(BaseModel):
    apply: bool = True
    force: bool = False
    max_search_ms: int = Field(default=10000, ge=500, le=60000)


class AutoFetchLyricsRequest(BaseModel):
    reflow_midi: bool = False


class ReconcileMidiLyricsRequest(BaseModel):
    fetch_if_missing: bool = True


class EnrichSongRequest(BaseModel):
    fetch_cover: bool = True
    fetch_metadata: bool = True
    force: bool = False


class RefetchLyricsRequest(BaseModel):
    mode: Literal["auto", "ttml", "lrc"] = "auto"


class ApplyLyricsRequest(BaseModel):
    format: Literal["ttml", "lrc"]
    content: str


class MidiStreamRef(BaseModel):
    track: int = Field(..., ge=0)
    channel: int = Field(..., ge=0, le=15)


class MidiTrackSelectRequest(BaseModel):
    track: Optional[int] = None
    channel: Optional[int] = Field(default=None, ge=0, le=15)
    streams: Optional[list[MidiStreamRef]] = None
    channels: Optional[list[int]] = None
    muted_channels: Optional[list[int]] = None
    update_melody: bool = True
    disable_melody: bool = False
    apply_aligned_melody: bool = True


def _auto_fetch_and_reconcile(
    song_dir: Path,
    artist: str,
    album: str,
    title: str,
    *,
    reflow_midi: bool = False,
) -> tuple[str, bool]:
    lyrics_dir = song_dir / "lyrics"
    level = saved_lyrics_level(lyrics_dir)
    if lyrics_locked(lyrics_dir):
        return level, False

    key = str(song_dir)
    is_midi_only = not song_has_audio(song_dir) and find_song_midi_file(song_dir) is not None

    with _lyrics_locks.setdefault(key, threading.Lock()):
        level = saved_lyrics_level(lyrics_dir)
        if lyrics_locked(lyrics_dir):
            return level, False

        if is_midi_only:
            sidecar = read_sidecar(song_dir)
            midi_meta = sidecar.get("midi_karaoke")
            midi_meta = dict(midi_meta) if isinstance(midi_meta, dict) else {}
            midi_source = str(midi_meta.get("midi_lyrics_source") or "")
            now = time.time()
            last_checked = float(sidecar.get("midi_reflow_checked_at") or 0.0)

            needs_missing = level == "none"
            needs_reflow = (
                reflow_midi
                and midi_source in ("", "midi_kar")
                and (now - last_checked) >= MISS_CACHE_TTL_SECONDS
            )
            if not needs_missing and not needs_reflow:
                return level, False
            if needs_missing and (now - last_checked) < MISS_CACHE_TTL_SECONDS:
                return level, False

            names, duration = _song_names_and_duration(song_dir, artist, album, title)
            cand = find_lyrics_candidate(
                names.get("artist") or artist,
                names.get("album") or album,
                names.get("title") or title,
                duration,
                "auto",
            )

            changed = False
            if cand and cand.get("content"):
                lyrics_dir.mkdir(parents=True, exist_ok=True)
                safe_title = sanitize_filename(title)
                is_ttml = cand.get("format") == "ttml"
                saved = save_lyrics_result(
                    lyrics_dir,
                    safe_title,
                    cand["content"] if is_ttml else None,
                    None if is_ttml else cand["content"],
                )
                if saved:
                    fusion = reconcile_song_midi_lyrics(song_dir, title_dir=safe_title)
                    changed = bool(fusion.get("updated") or needs_missing)

            fresh_sidecar = read_sidecar(song_dir)
            fresh_sidecar["midi_reflow_checked_at"] = round(now, 1)
            atomic_write_json(song_dir / ".kanta.json", fresh_sidecar, indent=None)
            if changed:
                library.invalidate(song_dir)
            return saved_lyrics_level(lyrics_dir), changed

        if level == "word":
            return level, False

        names, duration = _song_names_and_duration(song_dir, artist, album, title)
        fetch_and_save_lyrics(
            song_dir,
            names.get("artist") or artist,
            names.get("album") or album,
            names.get("title") or title,
            sanitize_filename(title),
            duration,
        )
        after = saved_lyrics_level(lyrics_dir)
        changed = after != level
        if changed:
            _reconcile_midi_if_present(song_dir, title)
        library.invalidate(song_dir)
        return saved_lyrics_level(lyrics_dir), changed


def refresh_song_lyrics(
    song_dir: Path,
    artist: str,
    album: str,
    title: str,
    *,
    reflow_midi: bool = False,
) -> str:
    after, _ = _auto_fetch_and_reconcile(
        song_dir, artist, album, title, reflow_midi=reflow_midi
    )
    return after


def _reconcile_midi_manual(
    song_dir: Path,
    artist: str,
    album: str,
    title: str,
    *,
    fetch_if_missing: bool = True,
) -> dict[str, Any]:
    """Manually align/reflow MIDI lyrics with saved TTML/LRC, fetching a reference if needed."""
    lyrics_dir = song_dir / "lyrics"
    safe_title = sanitize_filename(title)
    is_midi_only = not song_has_audio(song_dir)
    fetched_reference = False

    with _lyrics_locks.setdefault(str(song_dir), threading.Lock()):
        level = saved_lyrics_level(lyrics_dir)
        sidecar = read_sidecar(song_dir)
        midi_meta = sidecar.get("midi_karaoke")
        midi_source = (
            str(midi_meta.get("midi_lyrics_source") or "")
            if isinstance(midi_meta, dict)
            else ""
        )

        needs_reference = (
            fetch_if_missing
            and not lyrics_locked(lyrics_dir)
            and (level == "none" or (is_midi_only and midi_source in ("", "midi_kar")))
        )
        if needs_reference:
            names, duration = _song_names_and_duration(song_dir, artist, album, title)
            cand = find_lyrics_candidate(
                names.get("artist") or artist,
                names.get("album") or album,
                names.get("title") or title,
                duration,
                "auto",
            )
            if cand and cand.get("content"):
                lyrics_dir.mkdir(parents=True, exist_ok=True)
                is_ttml = cand.get("format") == "ttml"
                saved = save_lyrics_result(
                    lyrics_dir,
                    safe_title,
                    cand["content"] if is_ttml else None,
                    None if is_ttml else cand["content"],
                )
                fetched_reference = bool(saved)

        result = reconcile_song_midi_lyrics(song_dir, title_dir=safe_title) or {}
        if is_midi_only:
            fresh_sidecar = read_sidecar(song_dir)
            fresh_sidecar["midi_reflow_checked_at"] = round(time.time(), 1)
            atomic_write_json(song_dir / ".kanta.json", fresh_sidecar, indent=None)

    return {**result, "fetched_reference": fetched_reference}


def _has_cover_file(song_dir: Path) -> bool:
    covers_dir = song_dir / "covers"
    if not covers_dir.is_dir():
        return False
    return any(p.is_file() and p.stat().st_size > 0 for p in covers_dir.iterdir())


def enrich_song_passive(
    song_dir: Path,
    artist: str,
    album: str,
    title: str,
    *,
    fetch_cover: bool = True,
    fetch_metadata: bool = True,
    force: bool = False,
) -> bool:
    """Playback-safe silent background enrichment."""
    key = str(song_dir)
    with _enrich_locks.setdefault(key, threading.Lock()):
        now = time.time()
        sidecar = read_sidecar(song_dir)
        last_checked = float(sidecar.get("enrich_checked_at") or 0.0)
        if not force and (now - last_checked) < MISS_CACHE_TTL_SECONDS:
            return False

        is_midi_only = not song_has_audio(song_dir) and find_song_midi_file(song_dir) is not None
        indexed = library.lookup(artist, album, title) or {}
        names, duration = _song_names_and_duration(song_dir, artist, album, title)
        disp_artist = (names.get("artist") or artist).strip()
        disp_album = (names.get("album") or album).strip()
        disp_title = (names.get("title") or title).strip()

        needs_cover = fetch_cover and not _has_cover_file(song_dir)
        needs_album = fetch_metadata and disp_album.casefold() in ("", "unknown album", "midi karaoke")
        needs_genre = fetch_metadata and not indexed.get("genre")
        needs_year = fetch_metadata and not indexed.get("year")

        if not (needs_cover or needs_album or needs_genre or needs_year):
            sidecar["enrich_checked_at"] = round(now, 1)
            atomic_write_json(song_dir / ".kanta.json", sidecar, indent=None)
            return False

        if disp_artist.casefold() == "unknown artist" and not disp_title:
            return False

        changed = False
        match: Optional[dict[str, Any]] = None
        cover_url: Optional[str] = None

        with httpx.Client(headers=ITUNES_HEADERS, follow_redirects=False, timeout=8.0) as client:
            if needs_album or needs_genre or needs_year or needs_cover:
                match = _lookup_itunes_track(
                    client,
                    "" if disp_artist.casefold() == "unknown artist" else disp_artist,
                    disp_title,
                    "" if needs_album else disp_album,
                    duration,
                )
                if match and isinstance(match.get("cover_url"), str):
                    cover_url = match["cover_url"]

            if needs_cover and not cover_url:
                cover_hit = cover_art.find_best_cover_candidate(
                    "" if disp_artist.casefold() == "unknown artist" else disp_artist,
                    "" if needs_album else disp_album,
                    disp_title,
                    min_confidence=0.58,
                )
                if cover_hit and isinstance(cover_hit.get("url"), str):
                    cover_url = cover_hit["url"]

            if needs_cover and cover_url and cover_art.is_trusted_cover_url(cover_url):
                jpeg = cover_art.download_cover_jpeg(cover_url, client=client)
                if jpeg:
                    covers_dir = song_dir / "covers"
                    covers_dir.mkdir(parents=True, exist_ok=True)
                    for old in covers_dir.iterdir():
                        if old.is_file():
                            old.unlink(missing_ok=True)
                    (covers_dir / "cover.jpg").write_bytes(jpeg)
                    changed = True

        fresh_sidecar = read_sidecar(song_dir)
        if match and is_midi_only:
            if needs_album and match.get("album"):
                fresh_sidecar["display_album"] = str(match["album"]).strip()
                changed = True
            existing_tags = fresh_sidecar.get("tags")
            tags = dict(existing_tags) if isinstance(existing_tags, dict) else {}
            if needs_genre and match.get("genre"):
                tags["genre"] = str(match["genre"]).strip()
                changed = True
            if needs_year and match.get("year"):
                tags["year"] = int(match["year"])
                changed = True
            if match.get("album_artist") and not tags.get("album_artist"):
                tags["album_artist"] = str(match["album_artist"]).strip()
                changed = True
            if match.get("track_number") and not tags.get("track_number"):
                tags["track_number"] = int(match["track_number"])
                changed = True
            if tags:
                fresh_sidecar["tags"] = tags

        fresh_sidecar["enrich_checked_at"] = round(now, 1)
        atomic_write_json(song_dir / ".kanta.json", fresh_sidecar, indent=None)
        if changed:
            library.invalidate(song_dir)
        return changed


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

    files = audio_files(song_dir)
    if not files:
        return
    if len(files) == 1:
        try:
            embed_cover(files[0], data)
        except Exception:
            pass
        return

    def _embed_one(path: Path) -> None:
        try:
            embed_cover(path, data)
        except Exception:
            pass

    with ThreadPoolExecutor(max_workers=min(4, len(files))) as pool:
        list(pool.map(_embed_one, files))


def _clear_cover(song_dir: Path) -> None:
    covers_dir = song_dir / "covers"
    if covers_dir.is_dir():
        for old in covers_dir.iterdir():
            if old.is_file():
                old.unlink()

    files = audio_files(song_dir)
    if not files:
        return
    if len(files) == 1:
        try:
            remove_cover(files[0])
        except Exception:
            pass
        return

    def _remove_one(path: Path) -> None:
        try:
            remove_cover(path)
        except Exception:
            pass

    with ThreadPoolExecutor(max_workers=min(4, len(files))) as pool:
        list(pool.map(_remove_one, files))


def _clear_lyrics_files(lyrics_dir: Path, keep: Path | None = None) -> None:
    for pattern in ("*.ttml", "*.lrc"):
        for file in lyrics_dir.glob(pattern):
            if file != keep:
                file.unlink()


@router.get("/songs/{artist}/{album}/{title}/melody")
async def get_song_melody_guide(artist: str, album: str, title: str) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    guide = await asyncio.to_thread(_read_symbolic_melody_guide, song_dir)
    if guide is None:
        raise HTTPException(status_code=404, detail="No MIDI/KAR melody guide attached to this song")
    return guide


@router.get("/songs/{artist}/{album}/{title}/melody/midi")
async def get_song_midi_melody_guide(artist: str, album: str, title: str) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    path = midi_melody_path(song_dir)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="MIDI melody guide not available for this song")
    try:
        return json.loads(await asyncio.to_thread(path.read_text, "utf-8"))
    except (OSError, ValueError) as exc:
        raise HTTPException(status_code=500, detail=f"Could not read MIDI melody guide: {exc}") from exc


@router.get("/songs/{artist}/{album}/{title}/midi/tracks")
async def list_song_midi_tracks(artist: str, album: str, title: str) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    midi_file = await asyncio.to_thread(find_song_midi_file, song_dir)
    if midi_file is None:
        raise HTTPException(status_code=404, detail="No MIDI/KAR file attached to this song")
    raw = await asyncio.to_thread(midi_file.read_bytes)
    sidecar = await asyncio.to_thread(read_sidecar, song_dir)
    midi_meta = sidecar.get("midi_karaoke")
    midi_meta = midi_meta if isinstance(midi_meta, dict) else {}

    melody_off = is_melody_disabled(midi_meta)
    pref_streams = extract_saved_melody_streams(midi_meta)
    muted_channels = extract_saved_muted_channels(midi_meta)

    parsed = await asyncio.to_thread(
        parse_midi_karaoke,
        raw,
        filename=midi_file.name,
        preferred_streams=pref_streams,
        disable_melody=melody_off,
    )
    return {
        "file": midi_file.name,
        "verdict": parsed["verdict"],
        "melody_disabled": melody_off,
        "selected_track": parsed["melody_track"],
        "selected_channel": parsed["melody_channel"],
        "selected_tracks": parsed["melody_tracks"],
        "selected_channels": parsed["melody_channels"],
        "selected_layers": parsed["melody_layers"],
        "muted_channels": muted_channels,
        "candidates": parsed["candidates"],
    }


@router.post("/songs/{artist}/{album}/{title}/midi/select-track")
async def select_song_midi_track(
    request: Request,
    artist: str,
    album: str,
    title: str,
    body: MidiTrackSelectRequest,
) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    midi_file = await asyncio.to_thread(find_song_midi_file, song_dir)
    if midi_file is None:
        raise HTTPException(status_code=404, detail="No MIDI/KAR file attached to this song")

    # Fast-path: updating only playback muted channels without re-aligning melody tracks.
    if not body.update_melody and body.muted_channels is not None:
        saved_muted = await asyncio.to_thread(
            update_song_midi_muted_channels, song_dir, body.muted_channels
        )
        library.invalidate(song_dir)
        record = await asyncio.to_thread(
            library.get_song, artist, album, title, str(request.base_url)
        )
        return {"muted_channels": saved_muted, "song": record}

    clean_streams: Optional[list[tuple[int, int]]] = None
    if not body.disable_melody and body.streams:
        clean_streams = [
            (int(s.track), int(s.channel))
            for s in body.streams
            if 0 <= int(s.channel) <= 15 and int(s.channel) != 9
        ] or None

    clean_channels: Optional[list[int]] = None
    if not body.disable_melody and clean_streams is None and body.channels is not None:
        clean_channels = [
            int(c) for c in body.channels if isinstance(c, int) and 0 <= c <= 15 and c != 9
        ] or None

    raw = await asyncio.to_thread(midi_file.read_bytes)

    def _reingest() -> dict[str, Any]:
        was_locked = melody_locked(song_dir)
        (melody_dir(song_dir) / MELODY_LOCK_NAME).unlink(missing_ok=True)
        res = ingest_midi_karaoke_file(
            raw,
            midi_file.name,
            target_song_dir=song_dir,
            preferred_track=(
                body.track if (not body.disable_melody and clean_streams is None and clean_channels is None) else None
            ),
            preferred_channel=(
                body.channel if (not body.disable_melody and clean_streams is None and clean_channels is None) else None
            ),
            preferred_streams=clean_streams,
            preferred_channels=clean_channels,
            muted_channels=body.muted_channels,
            disable_melody=body.disable_melody,
            apply_aligned_melody=body.apply_aligned_melody,
            fill_missing_lyrics=False,
        )
        if not body.disable_melody and not res["applied_to_original"] and was_locked:
            (melody_dir(song_dir) / MELODY_LOCK_NAME).write_text("", encoding="utf-8")
        return res

    res = await asyncio.to_thread(_reingest)
    library.invalidate(song_dir)
    record = await asyncio.to_thread(library.get_song, artist, album, title, str(request.base_url))
    return {**res, "song": record}


@router.delete("/songs/{artist}/{album}/{title}/midi")
async def delete_song_midi_karaoke(
    request: Request, artist: str, album: str, title: str
) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    reference = await asyncio.to_thread(library.reference_audio, song_dir)
    if reference is None:
        raise HTTPException(
            status_code=409,
            detail="This is a MIDI-only song. Delete the song from the library instead.",
        )

    def _detach() -> None:
        mdir = midi_dir(song_dir)
        if mdir.is_dir():
            shutil.rmtree(mdir, ignore_errors=True)
        midi_melody_path(song_dir).unlink(missing_ok=True)
        sidecar_path = song_dir / ".kanta.json"
        if sidecar_path.is_file():
            try:
                data = json.loads(sidecar_path.read_text(encoding="utf-8"))
                if isinstance(data, dict) and "midi_karaoke" in data:
                    data.pop("midi_karaoke", None)
                    atomic_write_json(sidecar_path, data, indent=None)
            except (OSError, ValueError):
                pass

    await asyncio.to_thread(_detach)
    library.invalidate(song_dir)
    record = await asyncio.to_thread(library.get_song, artist, album, title, str(request.base_url))
    return {"has_midi_karaoke": False, "song": record}


@router.get("/songs/{artist}/{album}/{title}/melody.mid")
async def download_song_melody_midi(artist: str, album: str, title: str) -> Response:
    song_dir, _, _ = _locate(artist, album, title)
    guide = await asyncio.to_thread(_read_symbolic_melody_guide, song_dir)
    if guide is None:
        raise HTTPException(status_code=404, detail="No MIDI/KAR melody guide available for this song")
    midi_data = await asyncio.to_thread(export_melody_guide_to_midi, guide, title)
    safe_name = sanitize_filename(title) or "melody"
    return Response(
        content=midi_data,
        media_type="audio/midi",
        headers={"Content-Disposition": f'attachment; filename="{safe_name} (Melody).mid"'},
    )


@router.post("/songs/{artist}/{album}/{title}/melody")
async def upload_song_melody_guide(
    request: Request,
    artist: str,
    album: str,
    title: str,
    file: UploadFile = File(...),
    preferred_track: Optional[int] = Form(default=None),
    preferred_channel: Optional[int] = Form(default=None),
) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    filename = file.filename or "uploaded.mid"
    suffix = Path(filename).suffix.lower()
    if not is_midi_filename(filename) and suffix != ".json":
        raise HTTPException(
            status_code=415, detail="Melody guide must be a .mid, .midi, .kar, or .json file"
        )
    raw = await file.read(MAX_MELODY_BYTES + 1)
    if len(raw) > MAX_MELODY_BYTES:
        raise HTTPException(status_code=413, detail="Melody guide file too large")

    try:
        if is_midi_filename(filename):
            def _ingest() -> dict[str, Any]:
                was_locked = melody_locked(song_dir)
                (melody_dir(song_dir) / MELODY_LOCK_NAME).unlink(missing_ok=True)
                res = ingest_midi_karaoke_file(
                    raw,
                    filename,
                    target_song_dir=song_dir,
                    preferred_track=preferred_track,
                    preferred_channel=preferred_channel,
                    apply_aligned_melody=True,
                    fill_missing_lyrics=True,
                )
                if not res["applied_to_original"] and was_locked:
                    (melody_dir(song_dir) / MELODY_LOCK_NAME).write_text("", encoding="utf-8")
                return res

            result = await asyncio.to_thread(_ingest)
            library.invalidate(song_dir)
            record = await asyncio.to_thread(library.get_song, artist, album, title, str(request.base_url))
            has_symbolic = bool(
                result["applied_to_original"] or _read_symbolic_melody_guide(song_dir)
            )
            return {
                "has_melody_guide": has_symbolic,
                "has_midi_karaoke": True,
                "note_count": result["note_count"],
                "verdict": result["verdict"],
                "melody_disabled": result.get("melody_disabled", False),
                "melody_channel": result["melody_channel"],
                "melody_track": result["melody_track"],
                "melody_channels": result.get("melody_channels", []),
                "melody_tracks": result.get("melody_tracks", []),
                "melody_layers": result.get("melody_layers", []),
                "muted_channels": result.get("muted_channels", []),
                "alignment": result["alignment"],
                "applied_to_original": result["applied_to_original"],
                "filled_lyrics": result["filled_lyrics"],
                "song": record,
            }

        parsed = json.loads(raw.decode("utf-8-sig"))
        if not isinstance(parsed, dict) or not isinstance(parsed.get("notes"), list):
            raise ValueError("JSON melody guide must contain a 'notes' array.")
        await asyncio.to_thread(save_melody_guide, song_dir, parsed, lock=True)
        library.invalidate(song_dir)
        record = await asyncio.to_thread(library.get_song, artist, album, title, str(request.base_url))
        return {"has_melody_guide": True, "note_count": len(parsed.get("notes") or []), "song": record}
    except (UnicodeDecodeError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.delete("/songs/{artist}/{album}/{title}/melody")
async def delete_song_melody_guide(
    request: Request, artist: str, album: str, title: str
) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    await asyncio.to_thread(clear_melody_override, song_dir)
    library.invalidate(song_dir)
    record = await asyncio.to_thread(library.get_song, artist, album, title, str(request.base_url))
    return {"has_melody_guide": False, "song": record}


@router.post("/songs/{artist}/{album}/{title}/lyrics/auto-fetch")
async def auto_fetch_song_lyrics(
    request: Request,
    artist: str,
    album: str,
    title: str,
    body: AutoFetchLyricsRequest = Body(default=AutoFetchLyricsRequest()),
) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    before = saved_lyrics_level(song_dir / "lyrics")
    if not get_lyrics_auto_fetch() and not body.reflow_midi:
        record = await asyncio.to_thread(library.get_song, artist, album, title, str(request.base_url))
        return {"lyrics_level": before, "changed": False, "song": record}
    after, changed = await asyncio.to_thread(
        _auto_fetch_and_reconcile,
        song_dir,
        artist,
        album,
        title,
        reflow_midi=body.reflow_midi,
    )
    record = await asyncio.to_thread(library.get_song, artist, album, title, str(request.base_url))
    return {"lyrics_level": after, "changed": changed, "song": record}


@router.post("/songs/{artist}/{album}/{title}/lyrics/reconcile-midi")
async def reconcile_song_midi_lyrics_endpoint(
    request: Request,
    artist: str,
    album: str,
    title: str,
    body: ReconcileMidiLyricsRequest = Body(default=ReconcileMidiLyricsRequest()),
) -> Dict[str, Any]:
    """Re-run MIDI <-> TTML/LRC lyrics reflow, uncensoring, and timeline alignment on demand."""
    song_dir, _, _ = _locate(artist, album, title)
    midi_file = await asyncio.to_thread(find_song_midi_file, song_dir)
    if midi_file is None:
        raise HTTPException(status_code=409, detail="No MIDI/KAR file attached to this song.")

    result = await asyncio.to_thread(
        _reconcile_midi_manual,
        song_dir,
        artist,
        album,
        title,
        fetch_if_missing=body.fetch_if_missing,
    )
    library.invalidate(song_dir)
    record = await asyncio.to_thread(library.get_song, artist, album, title, str(request.base_url))
    return {**result, "song": record}


@router.post("/songs/{artist}/{album}/{title}/enrich")
async def enrich_song_endpoint(
    request: Request,
    artist: str,
    album: str,
    title: str,
    body: EnrichSongRequest = Body(default=EnrichSongRequest()),
) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    changed = await asyncio.to_thread(
        enrich_song_passive,
        song_dir,
        artist,
        album,
        title,
        fetch_cover=body.fetch_cover,
        fetch_metadata=body.fetch_metadata,
        force=body.force,
    )
    record = await asyncio.to_thread(library.get_song, artist, album, title, str(request.base_url))
    return {"changed": changed, "song": record}


@router.put("/songs/{artist}/{album}/{title}/lyrics-timing")
async def update_lyrics_timing(
    request: Request,
    artist: str,
    album: str,
    title: str,
    timing: LyricsTimingRequest,
) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    _, duration = await asyncio.to_thread(_song_names_and_duration, song_dir, artist, album, title)
    limit = max_offset_ms_for_duration(duration)
    if abs(timing.offset_ms) > limit:
        raise HTTPException(
            status_code=422,
            detail=f"offset_ms must be between -{limit} and {limit} (half the song duration)",
        )
    offset_ms = save_lyrics_offset_ms(song_dir / "lyrics", timing.offset_ms)
    await asyncio.to_thread(_reconcile_midi_if_present, song_dir, title)
    library.invalidate(song_dir)
    record = await asyncio.to_thread(library.get_song, artist, album, title, str(request.base_url))
    return {"offset_ms": offset_ms, "song": record}


@router.post("/songs/{artist}/{album}/{title}/lyrics/auto-sync")
async def auto_sync_lyrics_timing(
    request: Request,
    artist: str,
    album: str,
    title: str,
    body: AutoSyncLyricsRequest = Body(default=AutoSyncLyricsRequest()),
) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    result = await asyncio.to_thread(
        auto_sync_song_lyrics,
        song_dir,
        apply=body.apply,
        force=body.force,
        max_search_ms=body.max_search_ms,
    )
    if result is None:
        raise HTTPException(
            status_code=409,
            detail="Song needs both timed lyrics (.ttml/.lrc) and a vocal stem for auto-sync.",
        )
    if result.get("applied"):
        await asyncio.to_thread(_reconcile_midi_if_present, song_dir, title)
        library.invalidate(song_dir)
        record = await asyncio.to_thread(library.get_song, artist, album, title, str(request.base_url))
        result["song"] = record
    return result


@router.put("/songs/{artist}/{album}/{title}/cover")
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
    return {"cover_url": record["cover_url"] if record else None, "song": record}


@router.post("/songs/{artist}/{album}/{title}/cover/search")
async def search_song_cover(
    artist: str,
    album: str,
    title: str,
    query: CoverSearchRequest = Body(default=CoverSearchRequest()),
) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    names, _ = await asyncio.to_thread(_song_names_and_duration, song_dir, artist, album, title)

    q_artist = (query.artist if query.artist is not None else (names.get("artist") or artist)).strip()
    q_album = (query.album if query.album is not None else (names.get("album") or album)).strip()
    q_title = (query.title if query.title is not None else (names.get("title") or title)).strip()

    candidates = await asyncio.to_thread(
        cover_art.search_cover_candidates,
        q_artist,
        q_album,
        q_title,
        limit=query.limit,
        include_musicbrainz=True,
    )
    return {"candidates": candidates}


@router.put("/songs/{artist}/{album}/{title}/cover/apply")
async def apply_song_cover(
    request: Request,
    artist: str,
    album: str,
    title: str,
    body: CoverApplyRequest,
) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    if not cover_art.is_trusted_cover_url(body.url):
        raise HTTPException(
            status_code=400, detail="Cover URL is not from a supported artwork provider"
        )
    jpeg = await asyncio.to_thread(cover_art.download_cover_jpeg, body.url)
    if not jpeg:
        raise HTTPException(
            status_code=502, detail="Could not download or decode the selected cover image"
        )
    await asyncio.to_thread(_set_cover, song_dir, jpeg)
    library.invalidate(song_dir)
    record = await asyncio.to_thread(library.get_song, artist, album, title, str(request.base_url))
    return {"cover_url": record["cover_url"] if record else None, "song": record}


@router.delete("/songs/{artist}/{album}/{title}/cover")
async def delete_song_cover(
    request: Request, artist: str, album: str, title: str
) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    await asyncio.to_thread(_clear_cover, song_dir)
    library.invalidate(song_dir)
    record = await asyncio.to_thread(library.get_song, artist, album, title, str(request.base_url))
    return {"cover_url": None, "song": record}


@router.post("/songs/{artist}/{album}/{title}/lyrics")
async def upload_song_lyrics(
    request: Request, artist: str, album: str, title: str, file: UploadFile = File(...)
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
    await asyncio.to_thread(_reconcile_midi_if_present, song_dir, title)
    library.invalidate(song_dir)
    record = await asyncio.to_thread(library.get_song, artist, album, title, str(request.base_url))
    return {
        "name": target.name,
        "lyrics_level": saved_lyrics_level(lyrics_dir),
        "song": record,
    }


@router.post("/songs/{artist}/{album}/{title}/lyrics/refetch")
async def refetch_song_lyrics(
    artist: str,
    album: str,
    title: str,
    options: RefetchLyricsRequest = Body(default=RefetchLyricsRequest()),
) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    names, duration = await asyncio.to_thread(_song_names_and_duration, song_dir, artist, album, title)
    candidates = await asyncio.to_thread(
        find_all_lyrics_candidates,
        names.get("artist") or artist,
        names.get("album") or album,
        names.get("title") or title,
        duration,
        options.mode,
    )
    best = candidates[0] if candidates else {}
    return {"found": bool(candidates), "candidates": candidates, **best}


@router.post("/songs/{artist}/{album}/{title}/lyrics/refetch/stream")
async def stream_refetch_song_lyrics(
    request: Request,
    artist: str,
    album: str,
    title: str,
    options: RefetchLyricsRequest = Body(default=RefetchLyricsRequest()),
) -> StreamingResponse:
    """Stream each provider's lyrics match as NDJSON the instant it finishes."""
    song_dir, _, _ = _locate(artist, album, title)
    names, duration = await asyncio.to_thread(_song_names_and_duration, song_dir, artist, album, title)
    q_artist = names.get("artist") or artist
    q_album = names.get("album") or album
    q_title = names.get("title") or title
    loop = asyncio.get_running_loop()
    out_queue: asyncio.Queue[Optional[dict[str, Any]]] = asyncio.Queue()
    cancel_event = threading.Event()

    def _producer() -> None:
        try:
            for event in iter_all_lyrics_candidates(
                q_artist,
                q_album,
                q_title,
                duration,
                options.mode,
                cancel_event=cancel_event,
            ):
                if cancel_event.is_set():
                    break
                loop.call_soon_threadsafe(out_queue.put_nowait, event)
        except Exception as exc:
            loop.call_soon_threadsafe(
                out_queue.put_nowait, {"type": "error", "detail": str(exc)}
            )
        finally:
            loop.call_soon_threadsafe(out_queue.put_nowait, None)

    threading.Thread(target=_producer, name="kanta-lyrics-stream", daemon=True).start()

    async def event_stream():
        try:
            while True:
                if await request.is_disconnected():
                    cancel_event.set()
                    break
                try:
                    item = await asyncio.wait_for(out_queue.get(), timeout=0.5)
                except asyncio.TimeoutError:
                    continue
                if item is None:
                    break
                yield json.dumps(item) + "\n"
        finally:
            cancel_event.set()

    return StreamingResponse(
        event_stream(),
        media_type="application/x-ndjson",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.put("/songs/{artist}/{album}/{title}/lyrics/apply")
async def apply_song_lyrics(
    request: Request, artist: str, album: str, title: str, lyrics: ApplyLyricsRequest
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
    await asyncio.to_thread(_reconcile_midi_if_present, song_dir, title)
    library.invalidate(song_dir)
    record = await asyncio.to_thread(library.get_song, artist, album, title, str(request.base_url))
    return {
        "name": target.name,
        "lyrics_level": saved_lyrics_level(lyrics_dir),
        "song": record,
    }


@router.delete("/songs/{artist}/{album}/{title}/lyrics")
async def delete_song_lyrics(
    request: Request, artist: str, album: str, title: str
) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    lyrics_dir = song_dir / "lyrics"
    lyrics_dir.mkdir(parents=True, exist_ok=True)
    _clear_lyrics_files(lyrics_dir)
    if not song_has_audio(song_dir):
        midi_lyrics_path(song_dir).unlink(missing_ok=True)
    (lyrics_dir / LOCK_FILE).write_text("", encoding="utf-8")
    library.invalidate(song_dir)
    record = await asyncio.to_thread(library.get_song, artist, album, title, str(request.base_url))
    return {"lyrics_level": "none", "song": record}