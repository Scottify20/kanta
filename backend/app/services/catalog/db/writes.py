"""SQLite write operations: song row serialization, punctuation-folded FTS5 indexing, pruning, and facet rebuilds."""
from __future__ import annotations

import json
from pathlib import Path
import sqlite3
from typing import Any, Optional

from app.services.catalog.db.core import (
    DELIMITERS_LOGIC_VERSION,
    _write_lock,
    build_fts_text,
    bump_catalog_revision,
    canonical_artist_key,
    compute_album_group_key,
    get_conn,
    get_meta,
    hz_to_midi_opt,
    is_fts5_available,
    meta_value_key,
    norm_text,
    split_metadata_values,
)
from app.services.config.settings import (
    get_artist_delimiters,
    get_genre_delimiters,
    get_protected_names,
)

_cached_delimiters_sig: Optional[str] = None


def _record_to_row(
    record: dict[str, Any],
    signature: tuple[int, ...],
    root_path: str,
    artist_delims: list[str],
    protected_names: list[str],
) -> tuple[Any, ...]:
    display_title = str(record.get("display_title") or record["title"])
    display_artist = str(record.get("display_artist") or record["artist"])
    display_album = str(record.get("display_album") or record["album"])

    year_val = record.get("year")
    try:
        year_int = int(year_val) if year_val not in (None, "") else None
    except (TypeError, ValueError):
        year_int = None

    rg_raw = record.get("replaygain_track_gain")
    try:
        rg_val = float(str(rg_raw).replace("dB", "").strip()) if rg_raw not in (None, "") else None
    except (TypeError, ValueError):
        rg_val = None

    bpm_raw = record.get("bpm")
    bpm_val = float(bpm_raw) if isinstance(bpm_raw, (int, float)) and bpm_raw > 0 else None

    v_min = record.get("vocal_min_hz")
    v_max = record.get("vocal_max_hz")
    t_min = record.get("vocal_tessitura_min_hz")
    t_max = record.get("vocal_tessitura_max_hz")

    raw_code = record.get("karaoke_code")
    karaoke_code = str(raw_code).strip() if raw_code else None
    raw_source = record.get("karaoke_source")
    karaoke_source = str(raw_source).strip() if raw_source else None
    raw_lang = record.get("language")
    language = str(raw_lang).strip() if raw_lang else None
    raw_album_artist = record.get("album_artist")
    album_artist = str(raw_album_artist).strip() if raw_album_artist else None
    album_group_key = compute_album_group_key(
        display_artist,
        album_artist,
        display_album,
        artist_delims,
        extra_protected=protected_names,
    )

    return (
        str(record["path"]),
        int(record.get("root_index", 0)),
        root_path,
        str(record["artist"]),
        str(record["album"]),
        str(record["title"]),
        str(record["artist"]).casefold(),
        str(record["album"]).casefold(),
        str(record["title"]).casefold(),
        display_title,
        display_artist,
        display_album,
        norm_text(display_title),
        norm_text(display_artist),
        norm_text(display_album),
        str(record["genre"]) if record.get("genre") else None,
        year_int,
        int(record["track_number"]) if isinstance(record.get("track_number"), int) else None,
        int(record["disc_number"]) if isinstance(record.get("disc_number"), int) else None,
        float(record.get("duration_seconds") or 0),
        float(record.get("date_added") or 0),
        str(record.get("lyrics_level") or "none"),
        1 if record.get("is_duet") else 0,
        1 if record.get("has_audio_stems") else 0,
        1 if record.get("has_complete_stems") else 0,
        1 if record.get("has_midi_karaoke") else 0,
        1 if record.get("is_midi_only") else 0,
        1 if record.get("has_melody_guide") else 0,
        1 if record.get("has_vocal_profile") else 0,
        float(v_min) if isinstance(v_min, (int, float)) else None,
        float(v_max) if isinstance(v_max, (int, float)) else None,
        hz_to_midi_opt(v_min),
        hz_to_midi_opt(v_max),
        hz_to_midi_opt(t_min),
        hz_to_midi_opt(t_max),
        str(record["vocal_voice_type"]) if record.get("vocal_voice_type") else None,
        str(record["musical_key"]) if record.get("musical_key") else None,
        bpm_val,
        rg_val,
        str(record["cover_url"]) if record.get("cover_url") else None,
        str(record.get("audio_format") or "other"),
        int(record.get("dir_bytes") or 0),
        json.dumps(list(signature)),
        json.dumps(record, ensure_ascii=False),
        karaoke_code,
        karaoke_source,
        language,
        album_artist,
        album_group_key,
    )


def _upsert_one_unlocked(
    conn: sqlite3.Connection,
    record: dict[str, Any],
    signature: tuple[int, ...],
    root_path: str,
    artist_delims: list[str],
    genre_delims: list[str],
    protected_names: list[str],
) -> None:
    row = _record_to_row(record, signature, root_path, artist_delims, protected_names)
    song_path = row[0]
    conn.execute(
        """
        INSERT OR REPLACE INTO songs (
            path, root_index, root_path,
            artist, album, title, artist_ci, album_ci, title_ci,
            display_title, display_artist, display_album,
            title_norm, artist_norm, album_norm,
            genre, year, track_number, disc_number,
            duration_seconds, date_added,
            lyrics_level, is_duet,
            has_audio_stems, has_complete_stems,
            has_midi_karaoke, is_midi_only,
            has_melody_guide, has_vocal_profile,
            vocal_min_hz, vocal_max_hz,
            vocal_min_midi, vocal_max_midi, vocal_tess_min_midi, vocal_tess_max_midi,
            vocal_voice_type, musical_key, bpm, replaygain_track_gain,
            cover_url, audio_format, dir_bytes, signature, record_json,
            karaoke_code, karaoke_source, language, album_artist, album_group_key
        ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )
        """,
        row,
    )

    if is_fts5_available():
        conn.execute("DELETE FROM songs_fts WHERE path = ?", (song_path,))
        conn.execute(
            "INSERT INTO songs_fts(path, title_norm, artist_norm, album_norm) VALUES (?, ?, ?, ?)",
            (
                song_path,
                build_fts_text(str(row[9] or ""), include_joined=True),
                build_fts_text(str(row[10] or ""), include_joined=True),
                build_fts_text(str(row[11] or "")),
            ),
        )

    conn.execute("DELETE FROM song_artists WHERE song_path = ?", (song_path,))
    artists = (
        split_metadata_values(
            row[10],
            artist_delims,
            mode="artist",
            extra_protected=protected_names,
        )
        or [row[10]]
    )
    conn.executemany(
        "INSERT OR IGNORE INTO song_artists(song_path, artist_key, display_artist) VALUES (?, ?, ?)",
        [(song_path, canonical_artist_key(a), a) for a in artists],
    )

    conn.execute("DELETE FROM song_genres WHERE song_path = ?", (song_path,))
    genres = (
        split_metadata_values(
            row[15],
            genre_delims,
            mode="genre",
            extra_protected=protected_names,
        )
        or ["Unknown genre"]
    )
    conn.executemany(
        "INSERT OR IGNORE INTO song_genres(song_path, genre_key, display_genre) VALUES (?, ?, ?)",
        [(song_path, meta_value_key(g), g) for g in genres],
    )


def upsert_record(record: dict[str, Any], signature: tuple[int, ...], root_path: Path) -> None:
    artist_delims = get_artist_delimiters()
    genre_delims = get_genre_delimiters()
    protected_names = get_protected_names()
    root_str = str(root_path.resolve())
    with _write_lock:
        conn = get_conn()
        with conn:
            _upsert_one_unlocked(
                conn, record, signature, root_str, artist_delims, genre_delims, protected_names
            )
        bump_catalog_revision()


def upsert_records_batch(
    items: list[tuple[dict[str, Any], tuple[int, ...], str]],
) -> None:
    if not items:
        return
    artist_delims = get_artist_delimiters()
    genre_delims = get_genre_delimiters()
    protected_names = get_protected_names()
    with _write_lock:
        conn = get_conn()
        with conn:
            for record, signature, root_str in items:
                _upsert_one_unlocked(
                    conn, record, signature, root_str, artist_delims, genre_delims, protected_names
                )
        bump_catalog_revision()


def delete_song_path(song_dir: Path) -> None:
    path_str = str(song_dir.resolve())
    with _write_lock:
        conn = get_conn()
        with conn:
            conn.execute("DELETE FROM songs WHERE path = ?", (path_str,))
            if is_fts5_available():
                conn.execute("DELETE FROM songs_fts WHERE path = ?", (path_str,))
        bump_catalog_revision()


def prune_root_missing(root_path: Path, live_paths: set[str]) -> int:
    root_str = str(root_path.resolve())
    with _write_lock:
        conn = get_conn()
        existing = [
            row[0]
            for row in conn.execute(
                "SELECT path FROM songs WHERE root_path = ?", (root_str,)
            ).fetchall()
        ]
        stale = [p for p in existing if p not in live_paths]
        if not stale:
            return 0
        fts_ok = is_fts5_available()
        with conn:
            for i in range(0, len(stale), 500):
                chunk = stale[i : i + 500]
                placeholders = ",".join("?" for _ in chunk)
                conn.execute(f"DELETE FROM songs WHERE path IN ({placeholders})", chunk)
                if fts_ok:
                    conn.execute(f"DELETE FROM songs_fts WHERE path IN ({placeholders})", chunk)
        bump_catalog_revision()
        return len(stale)


def rebuild_facets_if_delimiters_changed() -> bool:
    global _cached_delimiters_sig
    artist_delims = get_artist_delimiters()
    genre_delims = get_genre_delimiters()
    protected_names = get_protected_names()
    sig = json.dumps(
        {
            "v": DELIMITERS_LOGIC_VERSION,
            "a": artist_delims,
            "g": genre_delims,
            "p": protected_names,
        },
        sort_keys=True,
    )
    if _cached_delimiters_sig == sig:
        return False
    if get_meta("delimiters_sig") == sig:
        _cached_delimiters_sig = sig
        return False

    with _write_lock:
        conn = get_conn()
        rows = conn.execute(
            "SELECT path, display_artist, display_album, album_artist, genre FROM songs"
        ).fetchall()
        with conn:
            conn.execute("DELETE FROM song_artists")
            conn.execute("DELETE FROM song_genres")
            a_rows: list[tuple[str, str, str]] = []
            g_rows: list[tuple[str, str, str]] = []
            alb_updates: list[tuple[str, str]] = []
            for row in rows:
                sp = row["path"]
                d_artist = str(row["display_artist"] or "")
                d_album = str(row["display_album"] or "")
                a_artist = row["album_artist"]
                for a in (
                    split_metadata_values(
                        d_artist,
                        artist_delims,
                        mode="artist",
                        extra_protected=protected_names,
                    )
                    or [d_artist]
                ):
                    a_rows.append((sp, canonical_artist_key(a), a))
                for g in (
                    split_metadata_values(
                        row["genre"],
                        genre_delims,
                        mode="genre",
                        extra_protected=protected_names,
                    )
                    or ["Unknown genre"]
                ):
                    g_rows.append((sp, meta_value_key(g), g))
                alb_updates.append((
                    compute_album_group_key(
                        d_artist,
                        a_artist,
                        d_album,
                        artist_delims,
                        extra_protected=protected_names,
                    ),
                    sp,
                ))
            conn.executemany(
                "INSERT OR IGNORE INTO song_artists(song_path, artist_key, display_artist) VALUES (?, ?, ?)",
                a_rows,
            )
            conn.executemany(
                "INSERT OR IGNORE INTO song_genres(song_path, genre_key, display_genre) VALUES (?, ?, ?)",
                g_rows,
            )
            conn.executemany(
                "UPDATE songs SET album_group_key = ? WHERE path = ?",
                alb_updates,
            )
            conn.execute(
                "INSERT OR REPLACE INTO catalog_meta(key, value) VALUES ('delimiters_sig', ?)",
                (sig,),
            )
            conn.execute("PRAGMA optimize")
        _cached_delimiters_sig = sig
        bump_catalog_revision()
    return True