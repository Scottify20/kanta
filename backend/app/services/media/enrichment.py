"""Playback-safe song enrichment, lyrics auto-fetch/refresh, and MIDI lyrics reconciliation."""
from __future__ import annotations

import logging
from pathlib import Path
import threading
import time
from typing import Any, Optional
import zlib

import httpx

from app.services.analysis.batch.metadata import ITUNES_HEADERS, lookup_itunes_track
from app.services.catalog import service as library
from app.services.core.fsutil import atomic_write_json
from app.services.lyrics.service import (
    fetch_and_save_lyrics,
    find_lyrics_candidate,
    lyrics_locked,
    save_lyrics_result,
    saved_lyrics_level,
)
from app.services.media import cover_art
from app.services.media.metadata import sanitize_filename
from app.services.media.tagging import read_display_names, read_duration
from app.services.midi.karaoke import find_song_midi_file, reconcile_song_midi_lyrics
from app.services.midi.metadata import read_sidecar, song_has_audio

logger = logging.getLogger("uvicorn")

MAX_LYRICS_BYTES = 5 * 1024 * 1024
MISS_CACHE_TTL_SECONDS = 7 * 24 * 3600

_LOCK_STRIPE_MASK = 63
_LYRICS_LOCK_STRIPES = tuple(threading.Lock() for _ in range(64))
_ENRICH_LOCK_STRIPES = tuple(threading.Lock() for _ in range(64))


def _lyrics_lock_for(key: str) -> threading.Lock:
    return _LYRICS_LOCK_STRIPES[zlib.crc32(key.encode("utf-8")) & _LOCK_STRIPE_MASK]


def _enrich_lock_for(key: str) -> threading.Lock:
    return _ENRICH_LOCK_STRIPES[zlib.crc32(key.encode("utf-8")) & _LOCK_STRIPE_MASK]


def reconcile_midi_if_present(song_dir: Path, title: str) -> None:
    """Keep MIDI-only & hybrid lyrics reflowed, upgraded (line->word), uncensored, and aligned."""
    if find_song_midi_file(song_dir) is None:
        return
    try:
        reconcile_song_midi_lyrics(song_dir, title_dir=sanitize_filename(title))
    except Exception as exc:
        logger.warning("[SongAssets] Could not reconcile MIDI lyrics for %s: %s", song_dir.name, exc)


def song_names_and_duration(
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


def auto_fetch_and_reconcile(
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

    with _lyrics_lock_for(key):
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

            names, duration = song_names_and_duration(song_dir, artist, album, title)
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

        names, duration = song_names_and_duration(song_dir, artist, album, title)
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
            reconcile_midi_if_present(song_dir, title)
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
    after, _ = auto_fetch_and_reconcile(
        song_dir, artist, album, title, reflow_midi=reflow_midi
    )
    return after


def reconcile_midi_manual(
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

    with _lyrics_lock_for(str(song_dir)):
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
            names, duration = song_names_and_duration(song_dir, artist, album, title)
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


def has_cover_file(song_dir: Path) -> bool:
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
    with _enrich_lock_for(key):
        now = time.time()
        sidecar = read_sidecar(song_dir)
        last_checked = float(sidecar.get("enrich_checked_at") or 0.0)
        if not force and (now - last_checked) < MISS_CACHE_TTL_SECONDS:
            return False

        is_midi_only = not song_has_audio(song_dir) and find_song_midi_file(song_dir) is not None
        indexed = library.lookup(artist, album, title) or {}
        names, duration = song_names_and_duration(song_dir, artist, album, title)
        disp_artist = (names.get("artist") or artist).strip()
        disp_album = (names.get("album") or album).strip()
        disp_title = (names.get("title") or title).strip()

        needs_cover = fetch_cover and not has_cover_file(song_dir)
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
                match = lookup_itunes_track(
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
