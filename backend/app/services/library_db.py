"""Normalized SQLite (WAL + FTS5) catalog database for 100,000+ songs + persistent MIDI parse cache."""
from __future__ import annotations

import json
import logging
import math
from pathlib import Path
import re
import sqlite3
import threading
import time
import unicodedata
from typing import Any, Iterable, Optional, Sequence

from app.services.paths import DATA_DIR
from app.services.settings import get_artist_delimiters, get_genre_delimiters

logger = logging.getLogger("uvicorn")

DB_PATH = DATA_DIR / "kanta.db"
SCHEMA_VERSION = 2
MIDI_PARSE_CACHE_VERSION = 2

_write_lock = threading.RLock()
_tls = threading.local()
_schema_initialized = False
_fts5_available: Optional[bool] = None


def _norm_text(value: str) -> str:
    decomposed = unicodedata.normalize("NFKD", value or "")
    stripped = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return re.sub(r"\s+", " ", stripped.casefold()).strip()


def _meta_value_key(value: str) -> str:
    return unicodedata.normalize("NFKC", value or "").casefold().strip()


def _hz_to_midi_opt(hz: Any) -> Optional[float]:
    if not isinstance(hz, (int, float)) or not math.isfinite(hz) or hz <= 0:
        return None
    return round(69.0 + 12.0 * math.log2(float(hz) / 440.0), 3)


def split_metadata_values(raw: Optional[str], delimiters: Iterable[str]) -> list[str]:
    """Split combined artist/genre tags matching the frontend's splitMetadataValues() logic."""
    text = (raw or "").strip()
    if not text:
        return []
    cleaned_delims = [d for d in delimiters if isinstance(d, str) and d.strip()]
    if not cleaned_delims:
        return [text]

    parts: list[str] = []
    for d in sorted(cleaned_delims, key=len, reverse=True):
        esc = re.escape(d.strip())
        if re.match(r"^[A-Za-z]", d.strip()):
            parts.append(rf"(?:\s+{esc}\s+|\s+{esc}$)")
        else:
            parts.append(rf"\s*{esc}\s*")
    pattern = re.compile("|".join(parts), re.IGNORECASE)

    out: list[str] = []
    seen: set[str] = set()
    for token in pattern.split(text):
        val = token.strip()
        if not val:
            continue
        k = _meta_value_key(val)
        if k not in seen:
            seen.add(k)
            out.append(val)
    return out or [text]


def _get_conn() -> sqlite3.Connection:
    global _schema_initialized, _fts5_available
    conn: Optional[sqlite3.Connection] = getattr(_tls, "conn", None)
    if conn is not None:
        return conn

    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_PATH), timeout=15.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA busy_timeout=15000")
    conn.execute("PRAGMA cache_size=-32000")
    conn.execute("PRAGMA temp_store=MEMORY")
    conn.execute("PRAGMA foreign_keys=ON")

    if not _schema_initialized:
        with _write_lock:
            if not _schema_initialized:
                _init_schema(conn)
                _schema_initialized = True

    _tls.conn = conn
    return conn


def _init_schema(conn: sqlite3.Connection) -> None:
    global _fts5_available
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS catalog_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS songs (
            path TEXT PRIMARY KEY,
            root_index INTEGER NOT NULL,
            root_path TEXT NOT NULL,
            artist TEXT NOT NULL,
            album TEXT NOT NULL,
            title TEXT NOT NULL,
            artist_ci TEXT NOT NULL,
            album_ci TEXT NOT NULL,
            title_ci TEXT NOT NULL,
            display_title TEXT NOT NULL,
            display_artist TEXT NOT NULL,
            display_album TEXT NOT NULL,
            title_norm TEXT NOT NULL,
            artist_norm TEXT NOT NULL,
            album_norm TEXT NOT NULL,
            genre TEXT,
            year INTEGER,
            track_number INTEGER,
            disc_number INTEGER,
            duration_seconds REAL NOT NULL DEFAULT 0,
            date_added REAL NOT NULL DEFAULT 0,
            lyrics_level TEXT NOT NULL DEFAULT 'none',
            is_duet INTEGER NOT NULL DEFAULT 0,
            has_audio_stems INTEGER NOT NULL DEFAULT 0,
            has_complete_stems INTEGER NOT NULL DEFAULT 0,
            has_midi_karaoke INTEGER NOT NULL DEFAULT 0,
            is_midi_only INTEGER NOT NULL DEFAULT 0,
            has_melody_guide INTEGER NOT NULL DEFAULT 0,
            has_vocal_profile INTEGER NOT NULL DEFAULT 0,
            vocal_min_hz REAL,
            vocal_max_hz REAL,
            vocal_min_midi REAL,
            vocal_max_midi REAL,
            vocal_tess_min_midi REAL,
            vocal_tess_max_midi REAL,
            vocal_voice_type TEXT,
            musical_key TEXT,
            bpm REAL,
            replaygain_track_gain REAL,
            cover_url TEXT,
            audio_format TEXT NOT NULL DEFAULT 'other',
            dir_bytes INTEGER NOT NULL DEFAULT 0,
            signature TEXT NOT NULL,
            record_json TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_songs_root_path ON songs(root_path);
        CREATE INDEX IF NOT EXISTS idx_songs_key_ci ON songs(artist_ci, album_ci, title_ci);
        CREATE INDEX IF NOT EXISTS idx_songs_title_norm ON songs(title_norm);
        CREATE INDEX IF NOT EXISTS idx_songs_artist_album ON songs(artist, album);
        CREATE INDEX IF NOT EXISTS idx_songs_date_added ON songs(date_added DESC);
        CREATE INDEX IF NOT EXISTS idx_songs_year ON songs(year DESC);
        CREATE INDEX IF NOT EXISTS idx_songs_duration ON songs(duration_seconds);
        CREATE INDEX IF NOT EXISTS idx_songs_filters ON songs(
            lyrics_level, is_duet, has_audio_stems, has_midi_karaoke, is_midi_only, has_melody_guide
        );

        CREATE TABLE IF NOT EXISTS song_artists (
            song_path TEXT NOT NULL REFERENCES songs(path) ON DELETE CASCADE,
            artist_key TEXT NOT NULL,
            display_artist TEXT NOT NULL,
            PRIMARY KEY (song_path, artist_key)
        );
        CREATE INDEX IF NOT EXISTS idx_song_artists_key ON song_artists(artist_key);

        CREATE TABLE IF NOT EXISTS song_genres (
            song_path TEXT NOT NULL REFERENCES songs(path) ON DELETE CASCADE,
            genre_key TEXT NOT NULL,
            display_genre TEXT NOT NULL,
            PRIMARY KEY (song_path, genre_key)
        );
        CREATE INDEX IF NOT EXISTS idx_song_genres_key ON song_genres(genre_key);

        CREATE TABLE IF NOT EXISTS midi_parse_cache (
            digest BLOB PRIMARY KEY,
            cache_version INTEGER NOT NULL,
            summary_json TEXT NOT NULL,
            updated_at REAL NOT NULL
        );
        """
    )
    try:
        conn.execute(
            """
            CREATE VIRTUAL TABLE IF NOT EXISTS songs_fts USING fts5(
                path UNINDEXED,
                title_norm,
                artist_norm,
                album_norm,
                tokenize='unicode61'
            )
            """
        )
        _fts5_available = True
    except sqlite3.OperationalError as exc:
        logger.warning("[LibraryDB] SQLite FTS5 unavailable (%s); falling back to LIKE search.", exc)
        _fts5_available = False

    conn.execute(
        "INSERT OR REPLACE INTO catalog_meta(key, value) VALUES ('schema_version', ?)",
        (str(SCHEMA_VERSION),),
    )
    conn.commit()


def get_midi_parse_cache_batch(digests: Sequence[bytes]) -> dict[bytes, dict[str, Any]]:
    """Fetch cached parsed MIDI/KAR summaries by 16-byte blake2b digest in chunks."""
    if not digests:
        return {}
    conn = _get_conn()
    unique = list(dict.fromkeys(digests))
    out: dict[bytes, dict[str, Any]] = {}
    for i in range(0, len(unique), 500):
        chunk = unique[i : i + 500]
        placeholders = ",".join("?" for _ in chunk)
        rows = conn.execute(
            f"""
            SELECT digest, summary_json FROM midi_parse_cache
            WHERE cache_version = ? AND digest IN ({placeholders})
            """,
            [MIDI_PARSE_CACHE_VERSION, *chunk],
        ).fetchall()
        for row in rows:
            try:
                parsed = json.loads(row["summary_json"])
                if isinstance(parsed, dict):
                    out[bytes(row["digest"])] = parsed
            except (ValueError, TypeError):
                continue
    return out


def upsert_midi_parse_cache_batch(items: Sequence[tuple[bytes, dict[str, Any]]]) -> None:
    """Persist parsed MIDI/KAR summaries in one WAL transaction."""
    if not items:
        return
    now = round(time.time(), 3)
    rows = [
        (digest, MIDI_PARSE_CACHE_VERSION, json.dumps(summary, ensure_ascii=False), now)
        for digest, summary in items
    ]
    with _write_lock:
        conn = _get_conn()
        with conn:
            conn.executemany(
                """
                INSERT OR REPLACE INTO midi_parse_cache (digest, cache_version, summary_json, updated_at)
                VALUES (?, ?, ?, ?)
                """,
                rows,
            )


def get_meta(key: str) -> Optional[str]:
    row = _get_conn().execute("SELECT value FROM catalog_meta WHERE key = ?", (key,)).fetchone()
    return str(row[0]) if row else None


def set_meta(key: str, value: str) -> None:
    with _write_lock:
        conn = _get_conn()
        conn.execute("INSERT OR REPLACE INTO catalog_meta(key, value) VALUES (?, ?)", (key, value))
        conn.commit()


def count_songs_for_root(root_path: Path) -> int:
    row = _get_conn().execute(
        "SELECT COUNT(*) FROM songs WHERE root_path = ?",
        (str(root_path.resolve()),),
    ).fetchone()
    return int(row[0]) if row else 0


def count_all_songs() -> int:
    row = _get_conn().execute("SELECT COUNT(*) FROM songs").fetchone()
    return int(row[0]) if row else 0


def load_signatures_for_root(root_path: Path) -> dict[str, tuple[tuple[int, ...], dict[str, Any]]]:
    rows = _get_conn().execute(
        "SELECT path, signature, record_json FROM songs WHERE root_path = ?",
        (str(root_path.resolve()),),
    ).fetchall()
    out: dict[str, tuple[tuple[int, ...], dict[str, Any]]] = {}
    for row in rows:
        try:
            sig = tuple(json.loads(row["signature"]))
            rec = json.loads(row["record_json"])
            if isinstance(rec, dict):
                out[row["path"]] = (sig, rec)
        except (ValueError, TypeError):
            continue
    return out


def _record_to_row(record: dict[str, Any], signature: tuple[int, ...], root_path: str) -> tuple[Any, ...]:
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
        _norm_text(display_title),
        _norm_text(display_artist),
        _norm_text(display_album),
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
        _hz_to_midi_opt(v_min),
        _hz_to_midi_opt(v_max),
        _hz_to_midi_opt(t_min),
        _hz_to_midi_opt(t_max),
        str(record["vocal_voice_type"]) if record.get("vocal_voice_type") else None,
        str(record["musical_key"]) if record.get("musical_key") else None,
        bpm_val,
        rg_val,
        str(record["cover_url"]) if record.get("cover_url") else None,
        str(record.get("audio_format") or "other"),
        int(record.get("dir_bytes") or 0),
        json.dumps(list(signature)),
        json.dumps(record, ensure_ascii=False),
    )


def _upsert_one_unlocked(
    conn: sqlite3.Connection,
    record: dict[str, Any],
    signature: tuple[int, ...],
    root_path: str,
    artist_delims: list[str],
    genre_delims: list[str],
) -> None:
    row = _record_to_row(record, signature, root_path)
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
            cover_url, audio_format, dir_bytes, signature, record_json
        ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )
        """,
        row,
    )

    if _fts5_available:
        conn.execute("DELETE FROM songs_fts WHERE path = ?", (song_path,))
        conn.execute(
            "INSERT INTO songs_fts(path, title_norm, artist_norm, album_norm) VALUES (?, ?, ?, ?)",
            (song_path, row[12], row[13], row[14]),
        )

    conn.execute("DELETE FROM song_artists WHERE song_path = ?", (song_path,))
    artists = split_metadata_values(row[10], artist_delims) or [row[10]]
    conn.executemany(
        "INSERT OR IGNORE INTO song_artists(song_path, artist_key, display_artist) VALUES (?, ?, ?)",
        [(song_path, _meta_value_key(a), a) for a in artists],
    )

    conn.execute("DELETE FROM song_genres WHERE song_path = ?", (song_path,))
    genres = split_metadata_values(row[15], genre_delims) or ["Unknown genre"]
    conn.executemany(
        "INSERT OR IGNORE INTO song_genres(song_path, genre_key, display_genre) VALUES (?, ?, ?)",
        [(song_path, _meta_value_key(g), g) for g in genres],
    )


def upsert_record(record: dict[str, Any], signature: tuple[int, ...], root_path: Path) -> None:
    artist_delims = get_artist_delimiters()
    genre_delims = get_genre_delimiters()
    root_str = str(root_path.resolve())
    with _write_lock:
        conn = _get_conn()
        with conn:
            _upsert_one_unlocked(conn, record, signature, root_str, artist_delims, genre_delims)


def upsert_records_batch(
    items: list[tuple[dict[str, Any], tuple[int, ...], str]],
) -> None:
    if not items:
        return
    artist_delims = get_artist_delimiters()
    genre_delims = get_genre_delimiters()
    with _write_lock:
        conn = _get_conn()
        with conn:
            for record, signature, root_str in items:
                _upsert_one_unlocked(conn, record, signature, root_str, artist_delims, genre_delims)


def delete_song_path(song_dir: Path) -> None:
    path_str = str(song_dir.resolve())
    with _write_lock:
        conn = _get_conn()
        with conn:
            conn.execute("DELETE FROM songs WHERE path = ?", (path_str,))
            if _fts5_available:
                conn.execute("DELETE FROM songs_fts WHERE path = ?", (path_str,))


def prune_root_missing(root_path: Path, live_paths: set[str]) -> int:
    root_str = str(root_path.resolve())
    with _write_lock:
        conn = _get_conn()
        existing = [
            row[0]
            for row in conn.execute(
                "SELECT path FROM songs WHERE root_path = ?", (root_str,)
            ).fetchall()
        ]
        stale = [p for p in existing if p not in live_paths]
        if not stale:
            return 0
        with conn:
            for i in range(0, len(stale), 500):
                chunk = stale[i : i + 500]
                placeholders = ",".join("?" for _ in chunk)
                conn.execute(f"DELETE FROM songs WHERE path IN ({placeholders})", chunk)
                if _fts5_available:
                    conn.execute(f"DELETE FROM songs_fts WHERE path IN ({placeholders})", chunk)
        return len(stale)


def rebuild_facets_if_delimiters_changed() -> bool:
    artist_delims = get_artist_delimiters()
    genre_delims = get_genre_delimiters()
    sig = json.dumps({"a": artist_delims, "g": genre_delims}, sort_keys=True)
    if get_meta("delimiters_sig") == sig:
        return False

    with _write_lock:
        conn = _get_conn()
        rows = conn.execute("SELECT path, display_artist, genre FROM songs").fetchall()
        with conn:
            conn.execute("DELETE FROM song_artists")
            conn.execute("DELETE FROM song_genres")
            a_rows: list[tuple[str, str, str]] = []
            g_rows: list[tuple[str, str, str]] = []
            for row in rows:
                sp = row["path"]
                for a in split_metadata_values(row["display_artist"], artist_delims) or [row["display_artist"]]:
                    a_rows.append((sp, _meta_value_key(a), a))
                for g in split_metadata_values(row["genre"], genre_delims) or ["Unknown genre"]:
                    g_rows.append((sp, _meta_value_key(g), g))
            conn.executemany(
                "INSERT OR IGNORE INTO song_artists(song_path, artist_key, display_artist) VALUES (?, ?, ?)",
                a_rows,
            )
            conn.executemany(
                "INSERT OR IGNORE INTO song_genres(song_path, genre_key, display_genre) VALUES (?, ?, ?)",
                g_rows,
            )
            conn.execute(
                "INSERT OR REPLACE INTO catalog_meta(key, value) VALUES ('delimiters_sig', ?)",
                (sig,),
            )
    return True


def _root_filter_sql(available_roots: Optional[list[str]]) -> tuple[str, list[Any]]:
    if not available_roots:
        return "1=0", []
    placeholders = ",".join("?" for _ in available_roots)
    return f"s.root_path IN ({placeholders})", list(available_roots)


def list_all_records(available_roots: list[str]) -> list[dict[str, Any]]:
    where_sql, params = _root_filter_sql(available_roots)
    rows = _get_conn().execute(
        f"SELECT s.record_json FROM songs s WHERE {where_sql} ORDER BY s.artist_ci, s.album_ci, s.title_ci",
        params,
    ).fetchall()
    return [json.loads(r[0]) for r in rows]


def iter_records_chunked(available_roots: list[str], chunk_size: int = 200):
    where_sql, params = _root_filter_sql(available_roots)
    cur = _get_conn().execute(
        f"SELECT s.record_json FROM songs s WHERE {where_sql} ORDER BY s.artist_ci, s.album_ci, s.title_ci",
        params,
    )
    while True:
        batch = cur.fetchmany(chunk_size)
        if not batch:
            break
        yield [json.loads(r[0]) for r in batch]


def find_record_by_key(
    artist: str,
    album: str,
    title: str,
    available_roots: Optional[list[str]] = None,
) -> Optional[dict[str, Any]]:
    conn = _get_conn()
    params: list[Any] = [artist.casefold(), album.casefold(), title.casefold()]
    extra = ""
    if available_roots is not None:
        w, wp = _root_filter_sql(available_roots)
        extra = f" AND {w}"
        params.extend(wp)
    row = conn.execute(
        f"""
        SELECT s.record_json FROM songs s
        WHERE s.artist_ci = ? AND s.album_ci = ? AND s.title_ci = ?{extra}
        ORDER BY s.is_midi_only ASC, s.root_index ASC
        LIMIT 1
        """,
        params,
    ).fetchone()
    return json.loads(row[0]) if row else None


def find_path_by_key(artist: str, album: str, title: str) -> Optional[tuple[Path, Path, int]]:
    row = _get_conn().execute(
        """
        SELECT path, root_path, root_index FROM songs
        WHERE artist_ci = ? AND album_ci = ? AND title_ci = ?
        ORDER BY is_midi_only ASC, root_index ASC
        LIMIT 1
        """,
        (artist.casefold(), album.casefold(), title.casefold()),
    ).fetchone()
    if not row:
        return None
    song_path = Path(row["path"])
    if not song_path.is_dir():
        return None
    return song_path, Path(row["root_path"]), int(row["root_index"])


def find_candidates_by_norm_titles(
    norm_titles: Iterable[str],
    available_roots: list[str],
    *,
    studio_only: bool = False,
) -> list[dict[str, Any]]:
    titles = sorted({t for t in norm_titles if t})
    if not titles or not available_roots:
        return []
    w_roots, r_params = _root_filter_sql(available_roots)
    t_placeholders = ",".join("?" for _ in titles)
    studio_clause = " AND s.is_midi_only = 0" if studio_only else ""
    rows = _get_conn().execute(
        f"""
        SELECT s.record_json FROM songs s
        WHERE {w_roots} AND s.title_norm IN ({t_placeholders}){studio_clause}
        ORDER BY s.is_midi_only ASC
        """,
        [*r_params, *titles],
    ).fetchall()
    return [json.loads(r[0]) for r in rows]


def _fts_query_string(raw_q: str) -> str:
    tokens = [tok for tok in re.findall(r"[a-z0-9]+", _norm_text(raw_q)) if tok]
    if not tokens:
        return ""
    return " AND ".join(f'"{tok}"*' for tok in tokens[:8])


def _voice_fit_order_sql(singer_min_hz: Optional[float], singer_max_hz: Optional[float]) -> tuple[str, list[Any]]:
    s_min = _hz_to_midi_opt(singer_min_hz)
    s_max = _hz_to_midi_opt(singer_max_hz)
    if s_min is None or s_max is None or s_max <= s_min:
        return "s.title_norm ASC", []

    s_mid = 0.5 * (s_min + s_max)
    s_span = s_max - s_min
    sql = """
        CASE
            WHEN s.vocal_min_midi IS NULL OR s.vocal_max_midi IS NULL THEN 3
            WHEN s.vocal_min_midi >= ? AND s.vocal_max_midi <= ? THEN 0
            WHEN (s.vocal_max_midi - s.vocal_min_midi) <= ?
                 AND ABS(? - 0.5 * (COALESCE(s.vocal_tess_min_midi, s.vocal_min_midi) + COALESCE(s.vocal_tess_max_midi, s.vocal_max_midi))) <= 6.0 THEN 1
            ELSE 2
        END ASC,
        ABS(? - 0.5 * (COALESCE(s.vocal_tess_min_midi, s.vocal_min_midi) + COALESCE(s.vocal_tess_max_midi, s.vocal_max_midi))) ASC,
        s.title_norm ASC
    """
    return sql, [s_min, s_max, s_span + 1.5, s_mid, s_mid]


def query_songs_page(
    available_roots: list[str],
    *,
    offset: int = 0,
    limit: int = 100,
    sort: str = "az",
    lyrics_filter: str = "all",
    source_filter: str = "all",
    query: str = "",
    singer_min_hz: Optional[float] = None,
    singer_max_hz: Optional[float] = None,
) -> tuple[list[dict[str, Any]], int]:
    where_parts: list[str] = []
    params: list[Any] = []
    w_roots, r_params = _root_filter_sql(available_roots)
    where_parts.append(w_roots)
    params.extend(r_params)

    if lyrics_filter == "duet":
        where_parts.append("s.is_duet = 1")
    elif lyrics_filter in ("word", "line", "none"):
        where_parts.append("s.lyrics_level = ?")
        params.append(lyrics_filter)

    if source_filter == "audio":
        where_parts.append("s.has_audio_stems = 1")
    elif source_filter == "midi":
        where_parts.append("(s.has_midi_karaoke = 1 OR s.is_midi_only = 1)")
    elif source_filter == "hybrid":
        where_parts.append("(s.has_audio_stems = 1 AND s.has_midi_karaoke = 1)")
    elif source_filter == "melody":
        where_parts.append("s.has_melody_guide = 1")

    join_sql = ""
    norm_q = _norm_text(query)
    if norm_q:
        fts_q = _fts_query_string(norm_q)
        if _fts5_available and fts_q:
            join_sql = "JOIN songs_fts f ON f.path = s.path"
            where_parts.append("songs_fts MATCH ?")
            params.append(fts_q)
        else:
            like = f"%{norm_q}%"
            where_parts.append("(s.title_norm LIKE ? OR s.artist_norm LIKE ? OR s.album_norm LIKE ?)")
            params.extend([like, like, like])

    where_sql = " AND ".join(where_parts)
    order_params: list[Any] = []
    if sort == "best-fit":
        order_sql, order_params = _voice_fit_order_sql(singer_min_hz, singer_max_hz)
    else:
        order_map = {
            "az": "s.title_norm ASC, s.artist_norm ASC",
            "za": "s.title_norm DESC, s.artist_norm ASC",
            "recent": "s.date_added DESC, s.title_norm ASC",
            "artist": "s.artist_norm ASC, s.album_norm ASC, s.title_norm ASC",
            "album": "s.album_norm ASC, s.disc_number ASC, s.track_number ASC, s.title_norm ASC",
            "year-new": "(s.year IS NULL) ASC, s.year DESC, s.title_norm ASC",
            "year-old": "(s.year IS NULL) ASC, s.year ASC, s.title_norm ASC",
            "longest": "(s.duration_seconds <= 0) ASC, s.duration_seconds DESC, s.title_norm ASC",
            "shortest": "(s.duration_seconds <= 0) ASC, s.duration_seconds ASC, s.title_norm ASC",
        }
        order_sql = order_map.get(sort, "s.title_norm ASC")

    conn = _get_conn()
    total_row = conn.execute(
        f"SELECT COUNT(*) FROM songs s {join_sql} WHERE {where_sql}",
        params,
    ).fetchone()
    total = int(total_row[0]) if total_row else 0
    if total == 0 or offset >= total:
        return [], total

    rows = conn.execute(
        f"""
        SELECT s.record_json FROM songs s {join_sql}
        WHERE {where_sql}
        ORDER BY {order_sql}
        LIMIT ? OFFSET ?
        """,
        [*params, *order_params, limit, offset],
    ).fetchall()
    return [json.loads(r[0]) for r in rows], total


def query_albums_page(
    available_roots: list[str],
    *,
    offset: int = 0,
    limit: int = 100,
    sort: str = "az",
) -> tuple[list[dict[str, Any]], int]:
    w_roots, params = _root_filter_sql(available_roots)
    order_map = {
        "az": "LOWER(display_album) ASC, LOWER(display_artist) ASC",
        "za": "LOWER(display_album) DESC, LOWER(display_artist) ASC",
        "artist": "LOWER(display_artist) ASC, LOWER(display_album) ASC",
        "year-new": "(max_year IS NULL) ASC, max_year DESC, LOWER(display_album) ASC",
        "year-old": "(max_year IS NULL) ASC, max_year ASC, LOWER(display_album) ASC",
        "recent": "max_added DESC, LOWER(display_album) ASC",
        "most-songs": "song_count DESC, LOWER(display_album) ASC",
    }
    order_sql = order_map.get(sort, order_map["az"])
    conn = _get_conn()

    total_row = conn.execute(
        f"SELECT COUNT(*) FROM (SELECT 1 FROM songs s WHERE {w_roots} GROUP BY s.artist, s.album)",
        params,
    ).fetchone()
    total = int(total_row[0]) if total_row else 0
    if total == 0 or offset >= total:
        return [], total

    rows = conn.execute(
        f"""
        SELECT
            s.artist,
            s.album,
            MIN(s.display_artist) AS display_artist,
            MIN(s.display_album) AS display_album,
            MAX(s.cover_url) AS cover_url,
            COUNT(*) AS song_count,
            MAX(s.year) AS max_year,
            SUM(s.duration_seconds) AS total_duration,
            MAX(s.date_added) AS max_added
        FROM songs s
        WHERE {w_roots}
        GROUP BY s.artist, s.album
        ORDER BY {order_sql}
        LIMIT ? OFFSET ?
        """,
        [*params, limit, offset],
    ).fetchall()
    return [
        {
            "key": f"{r['artist']}\u0000{r['album']}",
            "artist": r["artist"],
            "album": r["album"],
            "display_artist": r["display_artist"],
            "display_album": r["display_album"],
            "cover_url": r["cover_url"],
            "song_count": int(r["song_count"]),
            "year": int(r["max_year"]) if r["max_year"] is not None else 0,
            "duration": round(float(r["total_duration"] or 0), 2),
            "added": float(r["max_added"] or 0),
        }
        for r in rows
    ], total


def query_artists_page(
    available_roots: list[str],
    *,
    offset: int = 0,
    limit: int = 100,
    sort: str = "az",
) -> tuple[list[dict[str, Any]], int]:
    rebuild_facets_if_delimiters_changed()
    w_roots, params = _root_filter_sql(available_roots)
    order_map = {
        "az": "sa.artist_key ASC",
        "za": "sa.artist_key DESC",
        "most-songs": "song_count DESC, sa.artist_key ASC",
        "recent": "max_added DESC, sa.artist_key ASC",
    }
    order_sql = order_map.get(sort, order_map["az"])
    conn = _get_conn()

    total_row = conn.execute(
        f"""
        SELECT COUNT(DISTINCT sa.artist_key)
        FROM song_artists sa
        JOIN songs s ON s.path = sa.song_path
        WHERE {w_roots}
        """,
        params,
    ).fetchone()
    total = int(total_row[0]) if total_row else 0
    if total == 0 or offset >= total:
        return [], total

    rows = conn.execute(
        f"""
        SELECT
            sa.artist_key,
            MIN(sa.display_artist) AS display_artist,
            MIN(s.artist) AS artist_raw,
            MAX(s.cover_url) AS cover_url,
            COUNT(*) AS song_count,
            COUNT(DISTINCT s.album) AS album_count,
            MAX(s.year) AS max_year,
            SUM(s.duration_seconds) AS total_duration,
            MAX(s.date_added) AS max_added
        FROM song_artists sa
        JOIN songs s ON s.path = sa.song_path
        WHERE {w_roots}
        GROUP BY sa.artist_key
        ORDER BY {order_sql}
        LIMIT ? OFFSET ?
        """,
        [*params, limit, offset],
    ).fetchall()
    return [
        {
            "key": r["artist_key"],
            "artist": r["artist_raw"],
            "display_artist": r["display_artist"],
            "cover_url": r["cover_url"],
            "song_count": int(r["song_count"]),
            "album_count": int(r["album_count"]),
            "year": int(r["max_year"]) if r["max_year"] is not None else 0,
            "duration": round(float(r["total_duration"] or 0), 2),
            "added": float(r["max_added"] or 0),
        }
        for r in rows
    ], total


def query_genres_page(
    available_roots: list[str],
    *,
    offset: int = 0,
    limit: int = 100,
    sort: str = "az",
) -> tuple[list[dict[str, Any]], int]:
    rebuild_facets_if_delimiters_changed()
    w_roots, params = _root_filter_sql(available_roots)
    order_map = {
        "az": "sg.genre_key ASC",
        "za": "sg.genre_key DESC",
        "most-songs": "song_count DESC, sg.genre_key ASC",
        "year-new": "(max_year IS NULL) ASC, max_year DESC, sg.genre_key ASC",
        "year-old": "(max_year IS NULL) ASC, max_year ASC, sg.genre_key ASC",
        "recent": "max_added DESC, sg.genre_key ASC",
        "longest": "total_duration DESC, sg.genre_key ASC",
        "shortest": "total_duration ASC, sg.genre_key ASC",
    }
    order_sql = order_map.get(sort, order_map["az"])
    conn = _get_conn()

    total_row = conn.execute(
        f"""
        SELECT COUNT(DISTINCT sg.genre_key)
        FROM song_genres sg
        JOIN songs s ON s.path = sg.song_path
        WHERE {w_roots}
        """,
        params,
    ).fetchone()
    total = int(total_row[0]) if total_row else 0
    if total == 0 or offset >= total:
        return [], total

    rows = conn.execute(
        f"""
        SELECT
            sg.genre_key,
            MIN(sg.display_genre) AS display_genre,
            COUNT(*) AS song_count,
            MAX(s.year) AS max_year,
            SUM(s.duration_seconds) AS total_duration,
            MAX(s.date_added) AS max_added
        FROM song_genres sg
        JOIN songs s ON s.path = sg.song_path
        WHERE {w_roots}
        GROUP BY sg.genre_key
        ORDER BY {order_sql}
        LIMIT ? OFFSET ?
        """,
        [*params, limit, offset],
    ).fetchall()

    items: list[dict[str, Any]] = []
    for r in rows:
        gkey = r["genre_key"]
        covers = [
            c[0]
            for c in conn.execute(
                f"""
                SELECT DISTINCT s.cover_url
                FROM song_genres sg
                JOIN songs s ON s.path = sg.song_path
                WHERE sg.genre_key = ? AND s.cover_url IS NOT NULL AND {w_roots}
                LIMIT 4
                """,
                [gkey, *params],
            ).fetchall()
        ]
        items.append({
            "key": gkey,
            "display_genre": r["display_genre"],
            "cover_urls": covers,
            "song_count": int(r["song_count"]),
            "year": int(r["max_year"]) if r["max_year"] is not None else 0,
            "duration": round(float(r["total_duration"] or 0), 2),
            "added": float(r["max_added"] or 0),
        })
    return items, total


def query_group_songs(
    available_roots: list[str],
    kind: str,
    key: str,
) -> list[dict[str, Any]]:
    w_roots, r_params = _root_filter_sql(available_roots)
    conn = _get_conn()
    if kind == "album":
        parts = key.split("\u0000", 1)
        if len(parts) != 2:
            return []
        rows = conn.execute(
            f"""
            SELECT s.record_json FROM songs s
            WHERE {w_roots} AND s.artist = ? AND s.album = ?
            ORDER BY COALESCE(s.disc_number, 1) ASC, COALESCE(s.track_number, 0) ASC, s.title_norm ASC
            """,
            [*r_params, parts[0], parts[1]],
        ).fetchall()
        return [json.loads(r[0]) for r in rows]

    if kind == "artist":
        rebuild_facets_if_delimiters_changed()
        rows = conn.execute(
            f"""
            SELECT s.record_json FROM song_artists sa
            JOIN songs s ON s.path = sa.song_path
            WHERE {w_roots} AND sa.artist_key = ?
            ORDER BY s.album_norm ASC, COALESCE(s.disc_number, 1) ASC, COALESCE(s.track_number, 0) ASC, s.title_norm ASC
            """,
            [*r_params, key],
        ).fetchall()
        return [json.loads(r[0]) for r in rows]

    if kind == "genre":
        rebuild_facets_if_delimiters_changed()
        rows = conn.execute(
            f"""
            SELECT s.record_json FROM song_genres sg
            JOIN songs s ON s.path = sg.song_path
            WHERE {w_roots} AND sg.genre_key = ?
            ORDER BY s.album_norm ASC, COALESCE(s.disc_number, 1) ASC, COALESCE(s.track_number, 0) ASC, s.title_norm ASC
            """,
            [*r_params, key],
        ).fetchall()
        return [json.loads(r[0]) for r in rows]

    return []


def search_fts(
    available_roots: list[str],
    query: str,
    limit: int = 20,
) -> dict[str, list[dict[str, Any]]]:
    norm_q = _norm_text(query)
    if not norm_q or not available_roots:
        return {"songs": [], "albums": [], "artists": []}

    w_roots, r_params = _root_filter_sql(available_roots)
    conn = _get_conn()
    fts_q = _fts_query_string(norm_q)
    prefix_like = f"{norm_q}%"
    any_like = f"%{norm_q}%"

    if _fts5_available and fts_q:
        song_rows = conn.execute(
            f"""
            SELECT s.record_json FROM songs_fts f
            JOIN songs s ON s.path = f.path
            WHERE songs_fts MATCH ? AND {w_roots}
            ORDER BY
                CASE
                    WHEN s.title_norm LIKE ? THEN 0
                    WHEN s.artist_norm LIKE ? THEN 1
                    WHEN s.title_norm LIKE ? THEN 2
                    ELSE 3
                END ASC,
                bm25(songs_fts, 10.0, 4.0, 2.0) ASC,
                s.title_norm ASC
            LIMIT ?
            """,
            [fts_q, *r_params, prefix_like, prefix_like, any_like, limit],
        ).fetchall()
    else:
        song_rows = conn.execute(
            f"""
            SELECT s.record_json FROM songs s
            WHERE {w_roots} AND (s.title_norm LIKE ? OR s.artist_norm LIKE ? OR s.album_norm LIKE ?)
            ORDER BY
                CASE WHEN s.title_norm LIKE ? THEN 0 WHEN s.artist_norm LIKE ? THEN 1 ELSE 2 END ASC,
                s.title_norm ASC
            LIMIT ?
            """,
            [*r_params, any_like, any_like, any_like, prefix_like, prefix_like, limit],
        ).fetchall()

    album_rows = conn.execute(
        f"""
        SELECT
            s.artist,
            s.album,
            MIN(s.display_artist) AS display_artist,
            MIN(s.display_album) AS display_album,
            MAX(s.cover_url) AS cover_url,
            COUNT(*) AS song_count
        FROM songs s
        WHERE {w_roots} AND (s.album_norm LIKE ? OR s.artist_norm LIKE ?)
        GROUP BY s.artist, s.album
        ORDER BY
            CASE WHEN MIN(s.album_norm) LIKE ? THEN 0 WHEN MIN(s.artist_norm) LIKE ? THEN 1 ELSE 2 END ASC,
            MIN(s.album_norm) ASC
        LIMIT ?
        """,
        [*r_params, any_like, any_like, prefix_like, prefix_like, limit],
    ).fetchall()

    rebuild_facets_if_delimiters_changed()
    artist_rows = conn.execute(
        f"""
        SELECT
            sa.artist_key,
            MIN(sa.display_artist) AS display_artist,
            MIN(s.artist) AS artist_raw,
            MAX(s.cover_url) AS cover_url,
            COUNT(*) AS song_count,
            COUNT(DISTINCT s.album) AS album_count
        FROM song_artists sa
        JOIN songs s ON s.path = sa.song_path
        WHERE {w_roots} AND sa.artist_key LIKE ?
        GROUP BY sa.artist_key
        ORDER BY
            CASE WHEN sa.artist_key LIKE ? THEN 0 ELSE 1 END ASC,
            song_count DESC,
            sa.artist_key ASC
        LIMIT ?
        """,
        [*r_params, any_like, prefix_like, limit],
    ).fetchall()

    return {
        "songs": [json.loads(r[0]) for r in song_rows],
        "albums": [
            {
                "artist": r["artist"],
                "album": r["album"],
                "display_artist": r["display_artist"],
                "display_album": r["display_album"],
                "cover_url": r["cover_url"],
                "song_count": int(r["song_count"]),
            }
            for r in album_rows
        ],
        "artists": [
            {
                "key": r["artist_key"],
                "artist": r["artist_raw"],
                "display_artist": r["display_artist"],
                "cover_url": r["cover_url"],
                "song_count": int(r["song_count"]),
                "album_count": int(r["album_count"]),
            }
            for r in artist_rows
        ],
    }


def compute_stats_sql(
    studio_roots: list[tuple[int, str, bool]],
    midi_root: tuple[int, str, bool],
) -> dict[str, Any]:
    available = [path for _idx, path, ok in (*studio_roots, midi_root) if ok]
    w_roots, params = _root_filter_sql(available)
    conn = _get_conn()

    agg = conn.execute(
        f"""
        SELECT
            COUNT(*) AS total_songs,
            COUNT(DISTINCT display_artist) AS total_artists,
            COUNT(DISTINCT artist || char(0) || album) AS total_albums,
            COALESCE(SUM(is_duet), 0) AS duet_songs,
            COALESCE(SUM(duration_seconds), 0) AS total_duration,
            COALESCE(SUM(dir_bytes), 0) AS total_bytes,
            COALESCE(SUM(CASE WHEN lyrics_level = 'word' THEN 1 ELSE 0 END), 0) AS lyr_word,
            COALESCE(SUM(CASE WHEN lyrics_level = 'line' THEN 1 ELSE 0 END), 0) AS lyr_line,
            COALESCE(SUM(CASE WHEN lyrics_level NOT IN ('word', 'line') THEN 1 ELSE 0 END), 0) AS lyr_none,
            COALESCE(SUM(CASE WHEN vocal_min_hz IS NOT NULL AND vocal_max_hz IS NOT NULL THEN 1 ELSE 0 END), 0) AS a_range,
            COALESCE(SUM(has_vocal_profile), 0) AS a_profile,
            COALESCE(SUM(has_melody_guide), 0) AS a_melody,
            COALESCE(SUM(has_midi_karaoke), 0) AS a_midi,
            COALESCE(SUM(is_midi_only), 0) AS a_standalone,
            COALESCE(SUM(CASE WHEN musical_key IS NOT NULL AND musical_key != '' THEN 1 ELSE 0 END), 0) AS a_key,
            COALESCE(SUM(CASE WHEN bpm IS NOT NULL AND bpm > 0 THEN 1 ELSE 0 END), 0) AS a_bpm,
            COALESCE(SUM(CASE WHEN replaygain_track_gain IS NOT NULL THEN 1 ELSE 0 END), 0) AS a_rg,
            COALESCE(SUM(CASE WHEN is_midi_only = 0 AND has_complete_stems = 0 THEN 1 ELSE 0 END), 0) AS missing_stems,
            COALESCE(SUM(CASE WHEN cover_url IS NULL OR cover_url = '' THEN 1 ELSE 0 END), 0) AS missing_covers
        FROM songs s
        WHERE {w_roots}
        """,
        params,
    ).fetchone()

    fmt_counts = {"opus": 0, "mp3": 0, "flac": 0, "midi": 0, "other": 0}
    for f_row in conn.execute(
        f"SELECT audio_format, COUNT(*) AS cnt FROM songs s WHERE {w_roots} GROUP BY audio_format",
        params,
    ).fetchall():
        key = str(f_row["audio_format"] or "other")
        fmt_counts[key if key in fmt_counts else "other"] += int(f_row["cnt"])

    root_agg: dict[str, tuple[int, int]] = {}
    for r_row in conn.execute(
        f"SELECT root_path, COUNT(*) AS cnt, COALESCE(SUM(dir_bytes), 0) AS sz FROM songs s WHERE {w_roots} GROUP BY root_path",
        params,
    ).fetchall():
        root_agg[str(r_row["root_path"])] = (int(r_row["cnt"]), int(r_row["sz"]))

    roots_summary = [
        {
            "path": path,
            "available": ok,
            "song_count": root_agg.get(path, (0, 0))[0],
            "used_bytes": root_agg.get(path, (0, 0))[1],
        }
        for _idx, path, ok in studio_roots
    ]
    midi_path = midi_root[1]
    midi_summary = {
        "path": midi_path,
        "available": midi_root[2],
        "song_count": root_agg.get(midi_path, (0, 0))[0],
        "used_bytes": root_agg.get(midi_path, (0, 0))[1],
    }

    return {
        "total_songs": int(agg["total_songs"]) if agg else 0,
        "total_artists": int(agg["total_artists"]) if agg else 0,
        "total_albums": int(agg["total_albums"]) if agg else 0,
        "duet_songs": int(agg["duet_songs"]) if agg else 0,
        "total_duration_seconds": round(float(agg["total_duration"] or 0), 1) if agg else 0.0,
        "total_bytes": int(agg["total_bytes"]) if agg else 0,
        "lyrics": {
            "word": int(agg["lyr_word"]) if agg else 0,
            "line": int(agg["lyr_line"]) if agg else 0,
            "none": int(agg["lyr_none"]) if agg else 0,
        },
        "analysis": {
            "vocal_range": int(agg["a_range"]) if agg else 0,
            "vocal_profile": int(agg["a_profile"]) if agg else 0,
            "melody_guide": int(agg["a_melody"]) if agg else 0,
            "midi_karaoke": int(agg["a_midi"]) if agg else 0,
            "standalone_midi": int(agg["a_standalone"]) if agg else 0,
            "musical_key": int(agg["a_key"]) if agg else 0,
            "bpm": int(agg["a_bpm"]) if agg else 0,
            "replaygain": int(agg["a_rg"]) if agg else 0,
        },
        "formats": fmt_counts,
        "health": {
            "missing_stems": int(agg["missing_stems"]) if agg else 0,
            "missing_covers": int(agg["missing_covers"]) if agg else 0,
        },
        "roots": roots_summary,
        "midi_root": midi_summary,
    }


def compute_catalog_etag(available_roots: list[str]) -> str:
    w_roots, params = _root_filter_sql(available_roots)
    row = _get_conn().execute(
        f"""
        SELECT
            COUNT(*) AS cnt,
            COALESCE(SUM(dir_bytes), 0) AS total_bytes,
            COALESCE(MAX(date_added), 0) AS max_added,
            COALESCE(SUM(has_midi_karaoke), 0) AS midi_cnt,
            COALESCE(SUM(has_melody_guide), 0) AS mel_cnt,
            COALESCE(SUM(CASE WHEN lyrics_level = 'word' THEN 1 ELSE 0 END), 0) AS word_cnt
        FROM songs s
        WHERE {w_roots}
        """,
        params,
    ).fetchone()
    if not row:
        return "empty"
    return (
        f"v1-{row['cnt']}-{row['total_bytes']}-{int(float(row['max_added']) * 10)}"
        f"-{row['midi_cnt']}-{row['mel_cnt']}-{row['word_cnt']}"
    )