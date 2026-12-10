"""Song record construction, sidecar metadata I/O, MIDI bucketing, and media URL formatting."""
from __future__ import annotations

import json
import logging
import os
from pathlib import Path
import threading
import time
import unicodedata
from typing import Any, Optional
from urllib.parse import quote

from app.services.core.fsutil import atomic_write_json
from app.services.lyrics.service import (
    classify_lyrics_file,
    get_lyrics_offset_ms,
    max_offset_ms_for_duration,
    saved_lyrics_is_duet,
    saved_lyrics_level,
)
from app.services.midi.metadata import (
    find_song_midi_file,
    midi_lyrics_path,
    midi_melody_path,
)
from app.services.config.settings import MIDI_ROOT_INDEX, get_midi_library_dir, get_output_dirs
from app.services.media.tagging import (
    AUDIO_SUFFIXES,
    EXTENDED_FIELDS,
    read_audio_summary,
    strip_stem_suffix,
)

SIDECAR_NAME = ".kanta.json"
MEDIA_PREFIX = "/media-roots/"
MIDI_MEDIA_PREFIX = "/media-midi/"
VOCAL_RANGE_FIELDS = {
    "vocal_min_hz": "min_hz",
    "vocal_max_hz": "max_hz",
    "vocal_median_hz": "median_hz",
    "formant_base_hz": "formant_base_hz",
    "vocal_formant_hz": "vocal_formant_hz",
    "vocal_gender": "vocal_gender",
    "vocal_min_note": "min_note",
    "vocal_max_note": "max_note",
    "vocal_tessitura_min_hz": "tessitura_min_hz",
    "vocal_tessitura_max_hz": "tessitura_max_hz",
    "vocal_tessitura_min_note": "tessitura_min_note",
    "vocal_tessitura_max_note": "tessitura_max_note",
    "vocal_voice_type": "voice_type",
}
ANALYSIS_FIELDS = ("musical_key_mode", "camelot_key")

_REQUIRED_RECORD_KEYS = (
    "_root_index",
    "root_index",
    "artist",
    "album",
    "title",
    "stems",
    "lyrics",
    "covers",
    "master",
    "cover_url",
    "is_duet",
    "processing",
    "has_vocal_profile",
    "lyrics_sync",
    "has_melody_guide",
    "melody_url",
    "melody_source",
    "has_midi_karaoke",
    "midi_url",
    "midi_lyrics_url",
    "melody_midi_url",
    "midi_melody_channels",
    "midi_melody_tracks",
    "midi_melody_layers",
    "midi_muted_channels",
    "midi_melody_disabled",
    "karaoke_code",
    "karaoke_source",
    "language",
    "is_midi_only",
    "has_audio_stems",
    "has_complete_stems",
    "audio_format",
    "dir_bytes",
)

logger = logging.getLogger("uvicorn")


def _first_bucket_char(text: str) -> str:
    decomposed = unicodedata.normalize("NFKD", (text or "").strip())
    for ch in decomposed:
        if unicodedata.combining(ch):
            continue
        if "A" <= ch.upper() <= "Z":
            return ch.upper()
        if ch.isalnum():
            return "#"
    return "#"


def midi_bucket_name(artist: str, title: str = "") -> str:
    """
    Deterministic single-character bucket directory for standalone MIDI tracks:
      - Normal artists: 'A'..'Z' or '#'
      - 'Unknown Artist': '~A'..'~Z' or '~#' (bucketed by title so Unknown Artist never creates a 20k-file folder)
    """
    if (artist or "").strip().casefold() == "unknown artist":
        return f"~{_first_bucket_char(title)}"
    return _first_bucket_char(artist)


def is_midi_bucket_dir(name: str) -> bool:
    if len(name) == 1 and (name == "#" or ("A" <= name <= "Z")):
        return True
    if len(name) == 2 and name[0] == "~" and (name[1] == "#" or ("A" <= name[1] <= "Z")):
        return True
    return False


def all_indexed_roots() -> list[tuple[int, Path]]:
    """Return studio audio roots (0..N) followed by the standalone MIDI root (-1) if distinct."""
    studio_roots = get_output_dirs()
    result: list[tuple[int, Path]] = [(idx, root) for idx, root in enumerate(studio_roots)]
    midi_root = get_midi_library_dir()
    if midi_root not in studio_roots:
        result.append((MIDI_ROOT_INDEX, midi_root))
    return result


def mtime_ns(path: Path) -> int:
    try:
        return path.stat().st_mtime_ns
    except OSError:
        return 0


def dir_size_fast(directory: Path) -> int:
    total = 0
    stack = [str(directory)]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as it:
                for entry in it:
                    try:
                        if entry.is_symlink():
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(entry.path)
                        elif entry.is_file(follow_symlinks=False):
                            total += entry.stat(follow_symlinks=False).st_size
                    except OSError:
                        continue
        except OSError:
            continue
    return total


def files_in(directory: Path) -> list[Path]:
    try:
        if not directory.is_dir():
            return []
        return sorted((f for f in directory.iterdir() if f.is_file()), key=lambda f: f.name)
    except OSError:
        return []


def top_level_audio(song_dir: Path) -> list[Path]:
    return [f for f in files_in(song_dir) if f.suffix.lower() in AUDIO_SUFFIXES]


def reference_audio(song_dir: Path) -> Optional[Path]:
    """Return the best reference audio file (original master, else Instrumental/Vocals stem)."""
    masters = top_level_audio(song_dir)
    if masters:
        return masters[0]
    stems = [f for f in files_in(song_dir / "stems") if f.suffix.lower() in AUDIO_SUFFIXES]
    if not stems:
        return None
    for preferred in ("(instrumental)", "(vocals)", "(lead vocals)"):
        match = next((f for f in stems if f.stem.casefold().endswith(preferred)), None)
        if match is not None:
            return match
    return stems[0]


def read_sidecar_once(song_dir: Path) -> tuple[dict[str, Any], bool]:
    sidecar = song_dir / SIDECAR_NAME
    try:
        loaded = json.loads(sidecar.read_text(encoding="utf-8"))
        if not isinstance(loaded, dict):
            return {}, False
        return loaded, True
    except FileNotFoundError:
        return {}, True
    except (OSError, ValueError) as exc:
        logger.warning("Could not read song sidecar %s: %s", sidecar, exc)
        return {}, False


def get_song_vocal_profile(song_dir: Path) -> Optional[dict[str, Any]]:
    """Read the full time-based vocal FX segments on demand for Now Playing."""
    sidecar_data, _ = read_sidecar_once(song_dir)
    profile = sidecar_data.get("vocal_profile")
    return profile if isinstance(profile, dict) else None


def update_sidecar_analysis_fields(song_dir: Path, fields: dict[str, Any]) -> None:
    updates = {name: fields[name] for name in ("musical_key", "bpm") if name in fields}
    if not updates:
        return
    sidecar_path = song_dir / SIDECAR_NAME
    try:
        data = json.loads(sidecar_path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        data = {}
    except (OSError, ValueError) as exc:
        raise ValueError(f"Could not read song sidecar {sidecar_path}: {exc}") from exc
    if not isinstance(data, dict):
        raise ValueError(f"Song sidecar must contain a JSON object: {sidecar_path}")
    data.update(updates)
    if "musical_key" in updates:
        key = updates["musical_key"]
        data["musical_key_mode"] = (
            "Minor"
            if isinstance(key, str) and key.casefold().endswith("m")
            else "Major"
            if key
            else None
        )
        data["camelot_key"] = None
    atomic_write_json(sidecar_path, data, indent=None)


def media_path(root_index: int, root: Path, path: Path) -> str:
    rel = quote(path.relative_to(root).as_posix(), safe="/")
    if root_index == MIDI_ROOT_INDEX:
        return f"{MIDI_MEDIA_PREFIX}{rel}"
    return f"{MEDIA_PREFIX}{root_index}/{rel}"


def compute_signature(song_dir: Path, reference: Optional[Path]) -> tuple[int, ...]:
    return (
        mtime_ns(song_dir),
        mtime_ns(song_dir / "stems"),
        mtime_ns(song_dir / "lyrics"),
        mtime_ns(song_dir / "covers"),
        mtime_ns(song_dir / "lyrics" / "timing.json"),
        mtime_ns(song_dir / "covers" / "cover.jpg"),
        mtime_ns(reference) if reference else 0,
        mtime_ns(song_dir / SIDECAR_NAME),
        mtime_ns(song_dir / "melody" / "melody.json"),
        mtime_ns(song_dir / "midi"),
        mtime_ns(song_dir / "melody" / "melody_midi.json"),
    )


def _resolve_date_added(
    song_dir: Path, reference: Optional[Path], sidecar_data: dict[str, Any], writable: bool
) -> float:
    existing = sidecar_data.get("date_added")
    if isinstance(existing, (int, float)):
        return float(existing)
    try:
        value = round(min((reference or song_dir).stat().st_mtime, song_dir.stat().st_mtime), 3)
    except OSError:
        value = round(time.time(), 3)
    if writable:
        sidecar_data["date_added"] = value
        try:
            atomic_write_json(song_dir / SIDECAR_NAME, sidecar_data, indent=None)
        except OSError as exc:
            logger.warning("Could not update song sidecar %s: %s", song_dir / SIDECAR_NAME, exc)
    return value


def _vocal_range_from_sidecar(sidecar_data: dict[str, Any]) -> dict[str, Any]:
    vocal_range = sidecar_data.get("vocal_range")
    result: dict[str, Any] = (
        {field: vocal_range.get(source) for field, source in VOCAL_RANGE_FIELDS.items()}
        if isinstance(vocal_range, dict)
        else {field: None for field in VOCAL_RANGE_FIELDS}
    )
    if result.get("vocal_gender") is None:
        midi_meta = sidecar_data.get("midi_karaoke")
        if isinstance(midi_meta, dict):
            mg = midi_meta.get("vocal_gender")
            if mg in ("male", "female", "neutral"):
                result["vocal_gender"] = mg
    duet_ranges = sidecar_data.get("duet_vocal_ranges")
    result["duet_vocal_ranges"] = duet_ranges if isinstance(duet_ranges, dict) else None
    result["has_vocal_profile"] = isinstance(sidecar_data.get("vocal_profile"), dict)
    return result


def _analysis_from_sidecar(sidecar_data: dict[str, Any], tags: dict[str, Any]) -> dict[str, Any]:
    analysis_fields = {
        "musical_key_mode": sidecar_data.get("musical_key_mode"),
        "camelot_key": sidecar_data.get("camelot_key"),
    }
    for field in ("musical_key", "bpm"):
        if field in tags or sidecar_data.get(field) is not None:
            analysis_fields[field] = (
                sidecar_data[field]
                if sidecar_data.get(field) is not None
                else tags.get(field)
            )
    return analysis_fields


def is_valid_cached_record(record: Any) -> bool:
    return (
        isinstance(record, dict)
        and all(key in record for key in _REQUIRED_RECORD_KEYS)
        and all(field in record for field in EXTENDED_FIELDS)
        and all(field in record for field in VOCAL_RANGE_FIELDS)
        and all(field in record for field in ANALYSIS_FIELDS)
        and all(isinstance(record[key], list) for key in ("stems", "lyrics", "covers"))
    )


def build_song_record(
    song_dir: Path,
    root: Path,
    root_index: int,
    artist: str,
    album: str,
    title: str,
    *,
    cached_entry: Optional[tuple[tuple[int, ...], dict[str, Any]]] = None,
    song_cache: Optional[dict[Path, tuple[tuple[int, ...], dict[str, Any]]]] = None,
    lock: Optional[threading.RLock] = None,
) -> tuple[dict[str, Any], tuple[int, ...], bool]:
    """
    Build or reuse a song record. Returns (record, signature, was_rebuilt).
    Caches `dir_bytes` and format flags inside the record so stats require zero disk scans.
    """
    resolved_root = root.resolve()
    reference = reference_audio(song_dir)
    signature = compute_signature(song_dir, reference)

    candidate = cached_entry
    if candidate is None and song_cache is not None:
        if lock is not None:
            with lock:
                candidate = song_cache.get(song_dir)
        else:
            candidate = song_cache.get(song_dir)

    if candidate and candidate[0] == signature and is_valid_cached_record(candidate[1]):
        record = candidate[1]
        if (record["_root_index"], record["artist"], record["album"], record["title"]) == (
            root_index,
            artist,
            album,
            title,
        ):
            return record, signature, False

    sidecar_data, sidecar_writable = read_sidecar_once(song_dir)
    date_added = _resolve_date_added(song_dir, reference, sidecar_data, sidecar_writable)
    signature = compute_signature(song_dir, reference)

    media = lambda path: media_path(root_index, resolved_root, path)
    lyrics_dir = song_dir / "lyrics"
    covers = [{"name": f.name, "url": media(f)} for f in files_in(song_dir / "covers")]
    cover_file = song_dir / "covers" / "cover.jpg"
    cover_url = None
    if cover_file.is_file():
        cover_url = f"{media(cover_file)}?v={mtime_ns(cover_file) // 1_000_000_000}"
    elif covers:
        cover_url = covers[0]["url"]

    masters = top_level_audio(song_dir)
    stem_files = files_in(song_dir / "stems")
    # Include mtime cache-buster so Lead <-> Backing swaps and 3-stem re-splits reload cleanly.
    stem_entries = [
        {"name": f.name, "url": f"{media(f)}?v={mtime_ns(f) // 1_000_000}"}
        for f in stem_files
    ]
    stem_names_low = [f.name.casefold() for f in stem_files]
    has_v_stem = any("(vocals)." in n or "(lead vocals)." in n for n in stem_names_low)
    has_i_stem = any("(instrumental)." in n for n in stem_names_low)
    has_audio_stems = has_v_stem and has_i_stem
    has_complete_stems = any("(vocals)." in n for n in stem_names_low) and has_i_stem

    midi_file = find_song_midi_file(song_dir)
    has_midi_karaoke = midi_file is not None
    is_midi_only = has_midi_karaoke and not stem_entries and not masters
    midi_url = (
        f"{media(midi_file)}?v={mtime_ns(midi_file) // 1_000_000_000}"
        if midi_file is not None
        else None
    )
    midi_ttml = midi_lyrics_path(song_dir)
    midi_lyrics_url = (
        f"{media(midi_ttml)}?v={mtime_ns(midi_ttml) // 1_000_000_000}"
        if midi_ttml.is_file() and midi_ttml.stat().st_size > 2
        else None
    )
    midi_mel_file = midi_melody_path(song_dir)
    melody_midi_url = (
        f"{media(midi_mel_file)}?v={mtime_ns(midi_mel_file) // 1_000_000_000}"
        if midi_mel_file.is_file() and midi_mel_file.stat().st_size > 2
        else None
    )
    midi_meta = sidecar_data.get("midi_karaoke")
    midi_meta = midi_meta if isinstance(midi_meta, dict) else {}

    raw_karaoke_code = sidecar_data.get("karaoke_code") or midi_meta.get("karaoke_code")
    karaoke_code = str(raw_karaoke_code).strip() if raw_karaoke_code else None
    raw_karaoke_source = sidecar_data.get("karaoke_source") or midi_meta.get("karaoke_source")
    karaoke_source = str(raw_karaoke_source).strip() if raw_karaoke_source else None
    raw_language = sidecar_data.get("language") or midi_meta.get("language")
    language = str(raw_language).strip() if raw_language else None

    raw_mel_channels = midi_meta.get("melody_channels")
    if isinstance(raw_mel_channels, list) and all(isinstance(c, int) for c in raw_mel_channels):
        midi_melody_channels = raw_mel_channels
    elif isinstance(midi_meta.get("melody_channel"), int):
        midi_melody_channels = [midi_meta["melody_channel"]]
    else:
        midi_melody_channels = []

    raw_mel_tracks = midi_meta.get("melody_tracks")
    if isinstance(raw_mel_tracks, list) and all(isinstance(t, int) for t in raw_mel_tracks):
        midi_melody_tracks = raw_mel_tracks
    elif isinstance(midi_meta.get("melody_track"), int):
        midi_melody_tracks = [midi_meta["melody_track"]]
    else:
        midi_melody_tracks = []

    raw_mel_layers = midi_meta.get("melody_layers")
    midi_melody_layers = raw_mel_layers if isinstance(raw_mel_layers, list) else []

    raw_muted_channels = midi_meta.get("muted_channels")
    midi_muted_channels = (
        sorted({int(c) for c in raw_muted_channels if isinstance(c, int) and 0 <= int(c) <= 15})
        if isinstance(raw_muted_channels, list)
        else []
    )
    midi_melody_disabled = bool(midi_meta.get("melody_disabled"))

    melody_file = song_dir / "melody" / "melody.json"
    has_melody = melody_file.is_file() and melody_file.stat().st_size > 2
    melody_source: Optional[str] = None
    if has_melody:
        if has_midi_karaoke:
            melody_source = "midi_karaoke" if is_midi_only else "midi_karaoke_aligned"
        else:
            melody_source = "midi_upload"
    melody_url = (
        f"{media(melody_file)}?v={mtime_ns(melody_file) // 1_000_000_000}"
        if has_melody
        else None
    )

    audio_format = "midi" if is_midi_only else "other"
    if not is_midi_only:
        for n in stem_names_low:
            for fmt in ("opus", "mp3", "flac"):
                if n.endswith(f".{fmt}"):
                    audio_format = fmt
                    break
            if audio_format != "other":
                break

    if reference:
        tags, names, duration = read_audio_summary(reference)
    else:
        stored_tags = sidecar_data.get("tags")
        stored_tags = stored_tags if isinstance(stored_tags, dict) else {}
        tags = {field: stored_tags.get(field) for field in EXTENDED_FIELDS}
        names = {
            "title": sidecar_data.get("display_title"),
            "artist": sidecar_data.get("display_artist"),
            "album": sidecar_data.get("display_album"),
        }
        raw_dur = sidecar_data.get("duration_seconds") or midi_meta.get("duration_seconds")
        duration = float(raw_dur) if isinstance(raw_dur, (int, float)) and raw_dur > 0 else None

    duration_seconds = round(duration, 3) if duration else 0
    processing = sidecar_data.get("processing")
    lyrics_sync = sidecar_data.get("lyrics_sync")
    clean_display_title = strip_stem_suffix(names.get("title")) or strip_stem_suffix(title) or title
    record: dict[str, Any] = {
        "artist": artist,
        "album": album,
        "title": title,
        "display_title": clean_display_title,
        "display_artist": names.get("artist") or artist,
        "display_album": names.get("album") or album,
        "karaoke_code": karaoke_code,
        "karaoke_source": karaoke_source,
        "language": language,
        "stems": stem_entries,
        "lyrics": [
            {
                "name": f.name,
                "url": f"{media(f)}?v={mtime_ns(f) // 1_000_000_000}",
                "level": classify_lyrics_file(f),
            }
            for f in files_in(lyrics_dir)
            if f.suffix.lower() in {".ttml", ".lrc"}
        ],
        "lyrics_level": saved_lyrics_level(lyrics_dir),
        "is_duet": saved_lyrics_is_duet(lyrics_dir),
        "lyrics_offset_ms": get_lyrics_offset_ms(lyrics_dir),
        "lyrics_sync": lyrics_sync if isinstance(lyrics_sync, dict) else None,
        "has_melody_guide": has_melody,
        "melody_url": melody_url,
        "melody_source": melody_source,
        "has_midi_karaoke": has_midi_karaoke,
        "is_midi_only": is_midi_only,
        "has_audio_stems": has_audio_stems,
        "has_complete_stems": has_complete_stems,
        "audio_format": audio_format,
        "dir_bytes": dir_size_fast(song_dir),
        "midi_url": midi_url,
        "midi_lyrics_url": midi_lyrics_url,
        "melody_midi_url": melody_midi_url,
        "midi_melody_channel": midi_meta.get("melody_channel"),
        "midi_melody_track": midi_meta.get("melody_track"),
        "midi_melody_channels": midi_melody_channels,
        "midi_melody_tracks": midi_melody_tracks,
        "midi_melody_layers": midi_melody_layers,
        "midi_muted_channels": midi_muted_channels,
        "midi_melody_disabled": midi_melody_disabled,
        "midi_duration_seconds": midi_meta.get("duration_seconds"),
        "midi_alignment": midi_meta.get("alignment"),
        "covers": covers,
        "master": media(masters[0]) if masters else None,
        "cover_url": cover_url,
        "duration_seconds": duration_seconds,
        "date_added": date_added,
        "max_offset_ms": max_offset_ms_for_duration(duration_seconds),
        "processing": processing if isinstance(processing, dict) else None,
        "path": str(song_dir),
        "root_index": root_index,
        "_root_index": root_index,
        **tags,
        **_analysis_from_sidecar(sidecar_data, tags),
        **_vocal_range_from_sidecar(sidecar_data),
    }
    if song_cache is not None:
        if lock is not None:
            with lock:
                song_cache[song_dir] = (signature, record)
        else:
            song_cache[song_dir] = (signature, record)
    return record, signature, True


def absolutize(record: dict[str, Any], base_url: str) -> dict[str, Any]:
    base = base_url.rstrip("/")
    out = {k: v for k, v in record.items() if not k.startswith("_")}
    for key in ("stems", "lyrics", "covers"):
        out[key] = [{**e, "url": base + e["url"]} for e in record[key]]
    out["master"] = base + record["master"] if record["master"] else None
    out["cover_url"] = base + record["cover_url"] if record["cover_url"] else None
    out["melody_url"] = base + record["melody_url"] if record.get("melody_url") else None
    out["midi_url"] = base + record["midi_url"] if record.get("midi_url") else None
    out["midi_lyrics_url"] = base + record["midi_lyrics_url"] if record.get("midi_lyrics_url") else None
    out["melody_midi_url"] = base + record["melody_midi_url"] if record.get("melody_midi_url") else None
    return out


def absolutize_slim(record: dict[str, Any], base_url: str) -> dict[str, Any]:
    """List-page DTO: drops heavy time_map anchor arrays while preserving full SongManifest compatibility."""
    out = absolutize(record, base_url)
    align = out.get("midi_alignment")
    if isinstance(align, dict) and "time_map" in align:
        out["midi_alignment"] = {k: v for k, v in align.items() if k != "time_map"}
    return out