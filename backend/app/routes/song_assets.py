"""Per-song cover art, lyrics, playable MIDI/KAR, and symbolic melody guide management routes."""
import asyncio
import io
import json
import logging
import shutil
import threading
from pathlib import Path
from typing import Any, Dict, Literal, Optional

from fastapi import APIRouter, Body, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel, Field

from app.services import cover_art, library
from app.services.fsutil import atomic_write_json
from app.services.lyrics import (
    LOCK_FILE,
    classify_lyrics_file,
    convert_subtitles_to_lrc,
    fetch_and_save_lyrics,
    find_lyrics_candidate,
    lyrics_locked,
    max_offset_ms_for_duration,
    save_lyrics_offset_ms,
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
    find_song_midi_file,
    ingest_midi_karaoke_file,
    is_melody_disabled,
    is_midi_filename,
    midi_dir,
    midi_melody_path,
    parse_midi_karaoke,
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
_lyrics_locks: dict[str, threading.Lock] = {}


def _locate(artist: str, album: str, title: str) -> tuple[Path, Path, int]:
    location = find_song_directory(artist, album, title)
    if location is None:
        raise HTTPException(status_code=404, detail="Song not found")
    return location


def _read_symbolic_melody_guide(song_dir: Path) -> Optional[dict[str, Any]]:
    guide = read_melody_guide(song_dir)
    if guide is None:
        return None
    source = str(guide.get("source") or "")
    engine = str(guide.get("engine") or "").lower()
    if source == "extracted" or engine.startswith(("game", "swiftf0")):
        return None
    return guide


def _realign_attached_midi_if_present(song_dir: Path) -> None:
    """Keep hybrid MIDI melody & warped MIDI TTML synced after studio lyrics or offset edits."""
    if not song_has_audio(song_dir):
        return
    midi_file = find_song_midi_file(song_dir)
    if midi_file is None:
        return
    try:
        sidecar = read_sidecar(song_dir)
        midi_meta = sidecar.get("midi_karaoke")
        midi_meta = midi_meta if isinstance(midi_meta, dict) else {}
        melody_off = is_melody_disabled(midi_meta)
        pref_streams = extract_saved_melody_streams(midi_meta)
        ingest_midi_karaoke_file(
            midi_file.read_bytes(),
            midi_file.name,
            target_song_dir=song_dir,
            preferred_streams=pref_streams,
            disable_melody=melody_off,
            apply_aligned_melody=not melody_locked(song_dir),
            fill_missing_lyrics=False,
            prefer_studio_ttml=True,
        )
    except Exception as exc:
        logger.warning("[SongAssets] Could not re-align attached MIDI for %s: %s", song_dir.name, exc)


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
    disable_melody: bool = False
    apply_aligned_melody: bool = True


def refresh_song_lyrics(song_dir: Path, artist: str, album: str, title: str) -> str:
    lyrics_dir = song_dir / "lyrics"
    level = saved_lyrics_level(lyrics_dir)
    key = str(song_dir)
    if level == "word" or lyrics_locked(lyrics_dir):
        return level
    with _lyrics_locks.setdefault(key, threading.Lock()):
        level = saved_lyrics_level(lyrics_dir)
        if level == "word" or lyrics_locked(lyrics_dir):
            return level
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
    if after != level:
        _realign_attached_midi_if_present(song_dir)
    library.invalidate(song_dir)
    return after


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
    """List candidate vocal melody streams using exact saved (track, channel) pairs or backing-only state."""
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
        "candidates": parsed["candidates"],
    }


@router.post("/songs/{artist}/{album}/{title}/midi/select-track")
async def select_song_midi_track(
    artist: str,
    album: str,
    title: str,
    body: MidiTrackSelectRequest,
) -> Dict[str, Any]:
    """Override detected vocal stream(s), set 'None (Backing only)' via disable_melody, or auto-detect."""
    song_dir, _, _ = _locate(artist, album, title)
    midi_file = await asyncio.to_thread(find_song_midi_file, song_dir)
    if midi_file is None:
        raise HTTPException(status_code=404, detail="No MIDI/KAR file attached to this song")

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
            disable_melody=body.disable_melody,
            apply_aligned_melody=body.apply_aligned_melody,
            fill_missing_lyrics=False,
        )
        if not body.disable_melody and not res["applied_to_original"] and was_locked:
            (melody_dir(song_dir) / MELODY_LOCK_NAME).write_text("", encoding="utf-8")
        return res

    res = await asyncio.to_thread(_reingest)
    library.invalidate(song_dir)
    return res


@router.delete("/songs/{artist}/{album}/{title}/midi")
async def delete_song_midi_karaoke(artist: str, album: str, title: str) -> Dict[str, Any]:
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
    return {"has_midi_karaoke": False}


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
                "alignment": result["alignment"],
                "applied_to_original": result["applied_to_original"],
                "filled_lyrics": result["filled_lyrics"],
            }

        parsed = json.loads(raw.decode("utf-8-sig"))
        if not isinstance(parsed, dict) or not isinstance(parsed.get("notes"), list):
            raise ValueError("JSON melody guide must contain a 'notes' array.")
        await asyncio.to_thread(save_melody_guide, song_dir, parsed, lock=True)
        library.invalidate(song_dir)
        return {"has_melody_guide": True, "note_count": len(parsed.get("notes") or [])}
    except (UnicodeDecodeError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.delete("/songs/{artist}/{album}/{title}/melody")
async def delete_song_melody_guide(artist: str, album: str, title: str) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    await asyncio.to_thread(clear_melody_override, song_dir)
    library.invalidate(song_dir)
    return {"has_melody_guide": False}


@router.post("/songs/{artist}/{album}/{title}/lyrics/auto-fetch")
async def auto_fetch_song_lyrics(artist: str, album: str, title: str) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    before = saved_lyrics_level(song_dir / "lyrics")
    if not get_lyrics_auto_fetch():
        return {"lyrics_level": before, "changed": False}
    after = await asyncio.to_thread(refresh_song_lyrics, song_dir, artist, album, title)
    return {"lyrics_level": after, "changed": after != before}


@router.put("/songs/{artist}/{album}/{title}/lyrics-timing")
async def update_lyrics_timing(
    artist: str,
    album: str,
    title: str,
    timing: LyricsTimingRequest,
) -> Dict[str, int]:
    song_dir, _, _ = _locate(artist, album, title)
    _, duration = await asyncio.to_thread(_song_names_and_duration, song_dir, artist, album, title)
    limit = max_offset_ms_for_duration(duration)
    if abs(timing.offset_ms) > limit:
        raise HTTPException(
            status_code=422,
            detail=f"offset_ms must be between -{limit} and {limit} (half the song duration)",
        )
    offset_ms = save_lyrics_offset_ms(song_dir / "lyrics", timing.offset_ms)
    await asyncio.to_thread(_realign_attached_midi_if_present, song_dir)
    library.invalidate(song_dir)
    return {"offset_ms": offset_ms}


@router.post("/songs/{artist}/{album}/{title}/lyrics/auto-sync")
async def auto_sync_lyrics_timing(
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
        await asyncio.to_thread(_realign_attached_midi_if_present, song_dir)
        library.invalidate(song_dir)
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
    return {"cover_url": record["cover_url"] if record else None}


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
    return {"cover_url": record["cover_url"] if record else None}


@router.delete("/songs/{artist}/{album}/{title}/cover")
async def delete_song_cover(artist: str, album: str, title: str) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    await asyncio.to_thread(_clear_cover, song_dir)
    library.invalidate(song_dir)
    return {"cover_url": None}


@router.post("/songs/{artist}/{album}/{title}/lyrics")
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
    await asyncio.to_thread(_realign_attached_midi_if_present, song_dir)
    library.invalidate(song_dir)
    return {"name": target.name, "lyrics_level": saved_lyrics_level(lyrics_dir)}


@router.post("/songs/{artist}/{album}/{title}/lyrics/refetch")
async def refetch_song_lyrics(
    artist: str,
    album: str,
    title: str,
    options: RefetchLyricsRequest = Body(default=RefetchLyricsRequest()),
) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    names, duration = await asyncio.to_thread(_song_names_and_duration, song_dir, artist, album, title)
    candidate = await asyncio.to_thread(
        find_lyrics_candidate,
        names.get("artist") or artist,
        names.get("album") or album,
        names.get("title") or title,
        duration,
        options.mode,
    )
    return {"found": candidate is not None, **(candidate or {})}


@router.put("/songs/{artist}/{album}/{title}/lyrics/apply")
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
    await asyncio.to_thread(_realign_attached_midi_if_present, song_dir)
    library.invalidate(song_dir)
    return {"name": target.name, "lyrics_level": saved_lyrics_level(lyrics_dir)}


@router.delete("/songs/{artist}/{album}/{title}/lyrics")
async def delete_song_lyrics(artist: str, album: str, title: str) -> Dict[str, Any]:
    song_dir, _, _ = _locate(artist, album, title)
    lyrics_dir = song_dir / "lyrics"
    lyrics_dir.mkdir(parents=True, exist_ok=True)
    _clear_lyrics_files(lyrics_dir)
    (lyrics_dir / LOCK_FILE).write_text("", encoding="utf-8")
    library.invalidate(song_dir)
    return {"lyrics_level": "none"}