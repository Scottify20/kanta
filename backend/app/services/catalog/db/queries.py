"""Read queries, revision-cached counts/ETags, single-query genre covers, and voice-fit SQL parity."""
from __future__ import annotations

import json
from pathlib import Path
import re
import threading
from typing import Any, Iterable, Optional, Sequence

from app.services.catalog.db.core import (
    _CODE_QUERY_RE,
    canonical_artist_key,
    compact_search_text,
    compute_album_group_key,
    get_catalog_revision,
    get_conn,
    hz_to_midi_opt,
    is_fts5_available,
    meta_value_key,
    norm_text,
    prefix_upper_bound,
    resolve_preferred_artist_names,
    root_filter_sql,
    search_fold_text,
    split_metadata_values,
)
from app.services.catalog.db.writes import rebuild_facets_if_delimiters_changed
from app.services.config.settings import get_artist_delimiters, get_protected_names
from app.services.media.artist_info import cached_artist_photo_url

_query_cache_lock = threading.Lock()
_query_cache_rev = -1
_etag_cache: dict[tuple[str, ...], str] = {}
_count_cache: dict[tuple[Any, ...], int] = {}
_COUNT_CACHE_MAX = 256
_TOKEN_RE = re.compile(r"[^\W_]+", re.UNICODE)


def _get_cached_count(key: tuple[Any, ...]) -> Optional[int]:
    rev = get_catalog_revision()
    with _query_cache_lock:
        if _query_cache_rev != rev:
            return None
        return _count_cache.get(key)


def _set_cached_count(key: tuple[Any, ...], value: int) -> None:
    global _query_cache_rev
    rev = get_catalog_revision()
    with _query_cache_lock:
        if _query_cache_rev != rev:
            _query_cache_rev = rev
            _etag_cache.clear()
            _count_cache.clear()
        if len(_count_cache) >= _COUNT_CACHE_MAX:
            _count_cache.clear()
        _count_cache[key] = value


def query_tokens(raw_q: str) -> list[str]:
    return [tok for tok in _TOKEN_RE.findall(search_fold_text(raw_q)) if tok][:8]


def fts_query_string(raw_q: str, *, operator: str = "AND") -> str:
    tokens = query_tokens(raw_q)
    if not tokens:
        return ""
    return f" {operator} ".join(f'"{tok}"*' for tok in tokens)


def natural_fit_where_sql(
    singer_min_hz: Optional[float],
    singer_max_hz: Optional[float],
    singer_tessitura_max_hz: Optional[float] = None,
) -> tuple[str, list[Any]]:
    """Exact SQL equivalent of `recommendSoloKey(song, singer).status === 'natural'` (checks upper & lower bounds)."""
    s_min = hz_to_midi_opt(singer_min_hz)
    s_max = hz_to_midi_opt(singer_max_hz)
    s_tess_max = hz_to_midi_opt(singer_tessitura_max_hz)

    if s_tess_max is None and s_min is not None and s_max is not None and s_max > s_min:
        s_tess_max = round(s_max - (s_max - s_min) * 0.2, 3)

    if s_tess_max is None:
        return "1=0", []

    raw_shift_expr = "CAST(ROUND((? - s.vocal_max_midi) + 1e-9) AS INTEGER)"
    parts = ["s.vocal_max_midi IS NOT NULL", f"{raw_shift_expr} = 0"]
    params: list[Any] = [s_tess_max]
    if s_max is not None:
        parts.append("s.vocal_max_midi <= (? + 0.09)")
        params.append(s_max)
    if s_min is not None:
        parts.append("(s.vocal_min_midi IS NULL OR s.vocal_min_midi >= (? - 0.09))")
        params.append(s_min)
    return f"({' AND '.join(parts)})", params


def voice_fit_order_sql(
    singer_min_hz: Optional[float],
    singer_max_hz: Optional[float],
    singer_tessitura_max_hz: Optional[float] = None,
) -> tuple[str, list[Any]]:
    s_min = hz_to_midi_opt(singer_min_hz)
    s_max = hz_to_midi_opt(singer_max_hz)
    s_tess_max = hz_to_midi_opt(singer_tessitura_max_hz)

    if s_tess_max is None and s_min is not None and s_max is not None and s_max > s_min:
        s_tess_max = round(s_max - (s_max - s_min) * 0.2, 3)

    if s_tess_max is None:
        return "s.title_norm ASC, s.artist_norm ASC", []

    raw_shift_expr = "CAST(ROUND((? - s.vocal_max_midi) + 1e-9) AS INTEGER)"
    clamped_shift_expr = f"MAX(-6, MIN(6, {raw_shift_expr}))"

    reach_parts = [f"ABS({raw_shift_expr}) > 3"]
    reach_params: list[Any] = [s_tess_max]
    if s_max is not None:
        reach_parts.append(f"(s.vocal_max_midi + {clamped_shift_expr}) > (? + 0.09)")
        reach_params.extend([s_tess_max, s_max])
    if s_min is not None:
        reach_parts.append(
            f"(s.vocal_min_midi IS NOT NULL AND (s.vocal_min_midi + {clamped_shift_expr}) < (? - 0.09))"
        )
        reach_params.extend([s_tess_max, s_min])

    reach_cond = " OR ".join(reach_parts)
    sql = f"""
        CASE
            WHEN s.vocal_max_midi IS NULL THEN 3
            WHEN {reach_cond} THEN 2
            WHEN {raw_shift_expr} = 0 THEN 0
            ELSE 1
        END ASC,
        ABS({clamped_shift_expr}) ASC,
        ABS({raw_shift_expr}) ASC,
        s.title_norm ASC,
        s.artist_norm ASC
    """
    return sql, [*reach_params, s_tess_max, s_tess_max, s_tess_max]


def append_song_filters(
    where_parts: list[str],
    params: list[Any],
    *,
    lyrics_filter: str = "all",
    source_filter: str = "all",
    word_sync_only: bool = False,
    duets_only: bool = False,
    natural_fit_only: bool = False,
    language: str = "",
    singer_min_hz: Optional[float] = None,
    singer_max_hz: Optional[float] = None,
    singer_tessitura_max_hz: Optional[float] = None,
) -> None:
    if lyrics_filter == "duet":
        where_parts.append("s.is_duet = 1")
    elif lyrics_filter in ("word", "line", "none"):
        where_parts.append("s.lyrics_level = ?")
        params.append(lyrics_filter)

    if word_sync_only:
        where_parts.append("s.lyrics_level = 'word'")
    if duets_only:
        where_parts.append("s.is_duet = 1")

    if source_filter == "audio":
        where_parts.append("s.has_audio_stems = 1")
    elif source_filter == "midi":
        where_parts.append("(s.has_midi_karaoke = 1 OR s.is_midi_only = 1)")
    elif source_filter == "hybrid":
        where_parts.append("(s.has_audio_stems = 1 AND s.has_midi_karaoke = 1)")
    elif source_filter == "melody":
        where_parts.append("s.has_melody_guide = 1")

    clean_lang = (language or "").strip()
    if clean_lang and clean_lang.lower() != "all":
        where_parts.append("LOWER(COALESCE(s.language, '')) = LOWER(?)")
        params.append(clean_lang)

    if natural_fit_only:
        nf_sql, nf_params = natural_fit_where_sql(
            singer_min_hz,
            singer_max_hz,
            singer_tessitura_max_hz,
        )
        where_parts.append(nf_sql)
        params.extend(nf_params)


def count_songs_for_root(root_path: Path) -> int:
    row = get_conn().execute(
        "SELECT COUNT(*) FROM songs WHERE root_path = ?",
        (str(root_path.resolve()),),
    ).fetchone()
    return int(row[0]) if row else 0


def count_all_songs() -> int:
    row = get_conn().execute("SELECT COUNT(*) FROM songs").fetchone()
    return int(row[0]) if row else 0


def count_songs_in_roots(available_roots: list[str]) -> int:
    if not available_roots:
        return 0
    cache_key = ("root_total", tuple(available_roots))
    cached = _get_cached_count(cache_key)
    if cached is not None:
        return cached
    w_roots, params = root_filter_sql(available_roots)
    row = get_conn().execute(f"SELECT COUNT(*) FROM songs s WHERE {w_roots}", params).fetchone()
    total = int(row[0]) if row else 0
    _set_cached_count(cache_key, total)
    return total


def load_signatures_for_root(root_path: Path) -> dict[str, tuple[tuple[int, ...], dict[str, Any]]]:
    rows = get_conn().execute(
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


def load_signature_index_for_root(
    root_path: Path,
) -> dict[str, tuple[tuple[int, ...], int, str, str, str]]:
    """Lightweight rescan index: loads only path, mtime signature, and routing keys without JSON records."""
    rows = get_conn().execute(
        "SELECT path, signature, root_index, artist, album, title FROM songs WHERE root_path = ?",
        (str(root_path.resolve()),),
    ).fetchall()
    out: dict[str, tuple[tuple[int, ...], int, str, str, str]] = {}
    for row in rows:
        try:
            sig = tuple(json.loads(row["signature"]))
        except (ValueError, TypeError):
            continue
        out[str(row["path"])] = (
            sig,
            int(row["root_index"]),
            str(row["artist"]),
            str(row["album"]),
            str(row["title"]),
        )
    return out


def fetch_records_by_paths(paths: Sequence[str]) -> dict[str, dict[str, Any]]:
    """Deserialize full song JSON records on demand for a small batch of paths."""
    if not paths:
        return {}
    conn = get_conn()
    unique = list(dict.fromkeys(paths))
    out: dict[str, dict[str, Any]] = {}
    for i in range(0, len(unique), 500):
        chunk = unique[i : i + 500]
        placeholders = ",".join("?" for _ in chunk)
        rows = conn.execute(
            f"SELECT path, record_json FROM songs WHERE path IN ({placeholders})",
            chunk,
        ).fetchall()
        for row in rows:
            try:
                rec = json.loads(row["record_json"])
                if isinstance(rec, dict):
                    out[str(row["path"])] = rec
            except (ValueError, TypeError):
                continue
    return out


def list_all_records(available_roots: list[str]) -> list[dict[str, Any]]:
    where_sql, params = root_filter_sql(available_roots)
    rows = get_conn().execute(
        f"SELECT s.record_json FROM songs s WHERE {where_sql} ORDER BY s.artist_ci, s.album_ci, s.title_ci",
        params,
    ).fetchall()
    return [json.loads(r[0]) for r in rows]


def list_index_rows(available_roots: list[str]) -> list[dict[str, Any]]:
    """Lightweight column-only catalog projection (no JSON deserialization) for fast matching & exports."""
    where_sql, params = root_filter_sql(available_roots)
    rows = get_conn().execute(
        f"""
        SELECT
            s.path, s.artist, s.album, s.title,
            s.display_artist, s.display_album, s.display_title,
            s.album_artist, s.album_group_key,
            s.lyrics_level, s.is_duet, s.has_audio_stems, s.has_midi_karaoke, s.is_midi_only,
            s.karaoke_code, s.karaoke_source, s.language, s.genre,
            s.musical_key, s.bpm, s.duration_seconds
        FROM songs s
        WHERE {where_sql}
        ORDER BY s.is_midi_only ASC, s.artist_ci, s.album_ci, s.title_ci
        """,
        params,
    ).fetchall()
    return [
        {
            "path": r["path"],
            "artist": r["artist"],
            "album": r["album"],
            "title": r["title"],
            "display_artist": r["display_artist"],
            "display_album": r["display_album"],
            "display_title": r["display_title"],
            "album_artist": r["album_artist"],
            "album_group_key": r["album_group_key"],
            "lyrics_level": r["lyrics_level"],
            "is_duet": bool(r["is_duet"]),
            "has_audio_stems": bool(r["has_audio_stems"]),
            "has_midi_karaoke": bool(r["has_midi_karaoke"]),
            "is_midi_only": bool(r["is_midi_only"]),
            "karaoke_code": r["karaoke_code"],
            "karaoke_source": r["karaoke_source"],
            "language": r["language"],
            "genre": r["genre"],
            "musical_key": r["musical_key"],
            "bpm": r["bpm"],
            "duration_seconds": r["duration_seconds"],
        }
        for r in rows
    ]


def list_analysis_rows(available_roots: list[str], source_scope: str = "all") -> list[dict[str, Any]]:
    """Lightweight column-only catalog projection (no JSON parsing) for batch analysis, lyrics & metadata scans."""
    where_sql, params = root_filter_sql(available_roots)
    if source_scope == "studio":
        where_sql = f"({where_sql}) AND s.is_midi_only = 0"
    elif source_scope == "midi":
        where_sql = f"({where_sql}) AND s.is_midi_only = 1"
    rows = get_conn().execute(
        f"""
        SELECT
            s.path, s.artist, s.album, s.title,
            s.display_artist, s.display_album, s.display_title,
            s.lyrics_level, s.has_audio_stems, s.has_complete_stems,
            s.has_midi_karaoke, s.is_midi_only,
            s.has_vocal_profile, s.vocal_min_hz, s.vocal_max_hz,
            s.musical_key, s.bpm, s.replaygain_track_gain,
            s.cover_url, s.genre, s.year, s.track_number, s.disc_number,
            s.album_artist, s.language,
            s.duration_seconds
        FROM songs s
        WHERE {where_sql}
        ORDER BY s.is_midi_only ASC, s.artist_ci, s.album_ci, s.title_ci
        """,
        params,
    ).fetchall()
    return [
        {
            "path": r["path"],
            "artist": r["artist"],
            "album": r["album"],
            "title": r["title"],
            "display_artist": r["display_artist"],
            "display_album": r["display_album"],
            "display_title": r["display_title"],
            "lyrics_level": r["lyrics_level"],
            "has_audio_stems": bool(r["has_audio_stems"]),
            "has_complete_stems": bool(r["has_complete_stems"]),
            "has_midi_karaoke": bool(r["has_midi_karaoke"]),
            "is_midi_only": bool(r["is_midi_only"]),
            "has_vocal_profile": bool(r["has_vocal_profile"]),
            "vocal_min_hz": r["vocal_min_hz"],
            "vocal_max_hz": r["vocal_max_hz"],
            "musical_key": r["musical_key"],
            "bpm": r["bpm"],
            "replaygain_track_gain": r["replaygain_track_gain"],
            "cover_url": r["cover_url"],
            "genre": r["genre"],
            "year": r["year"],
            "track_number": r["track_number"],
            "disc_number": r["disc_number"],
            "album_artist": r["album_artist"],
            "language": r["language"],
            "duration_seconds": r["duration_seconds"],
        }
        for r in rows
    ]


def list_languages(available_roots: list[str]) -> list[dict[str, Any]]:
    where_sql, params = root_filter_sql(available_roots)
    rows = get_conn().execute(
        f"""
        SELECT s.language AS language, COUNT(*) AS song_count
        FROM songs s
        WHERE {where_sql} AND s.language IS NOT NULL AND TRIM(s.language) != ''
        GROUP BY s.language
        ORDER BY song_count DESC, LOWER(s.language) ASC
        """,
        params,
    ).fetchall()
    return [{"language": str(r["language"]), "count": int(r["song_count"])} for r in rows]


def iter_records_chunked(available_roots: list[str], chunk_size: int = 200):
    where_sql, params = root_filter_sql(available_roots)
    offset = 0
    conn = get_conn()
    while True:
        rows = conn.execute(
            f"""
            SELECT s.record_json FROM songs s
            WHERE {where_sql}
            ORDER BY s.artist_ci, s.album_ci, s.title_ci, s.path
            LIMIT ? OFFSET ?
            """,
            [*params, chunk_size, offset],
        ).fetchall()
        if not rows:
            break
        yield [json.loads(r[0]) for r in rows]
        if len(rows) < chunk_size:
            break
        offset += len(rows)


def find_record_by_key(
    artist: str,
    album: str,
    title: str,
    available_roots: Optional[list[str]] = None,
) -> Optional[dict[str, Any]]:
    conn = get_conn()
    params: list[Any] = [artist.casefold(), album.casefold(), title.casefold()]
    extra = ""
    if available_roots is not None:
        w, wp = root_filter_sql(available_roots)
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
    row = get_conn().execute(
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
    w_roots, r_params = root_filter_sql(available_roots)
    t_placeholders = ",".join("?" for _ in titles)
    studio_clause = " AND s.is_midi_only = 0" if studio_only else ""
    rows = get_conn().execute(
        f"""
        SELECT s.record_json FROM songs s
        WHERE {w_roots} AND s.title_norm IN ({t_placeholders}){studio_clause}
        ORDER BY s.is_midi_only ASC
        """,
        [*r_params, *titles],
    ).fetchall()
    return [json.loads(r[0]) for r in rows]


def query_songs_page(
    available_roots: list[str],
    *,
    offset: int = 0,
    limit: int = 100,
    sort: str = "az",
    lyrics_filter: str = "all",
    source_filter: str = "all",
    language: str = "",
    query: str = "",
    singer_min_hz: Optional[float] = None,
    singer_max_hz: Optional[float] = None,
    singer_tessitura_max_hz: Optional[float] = None,
    natural_fit_only: bool = False,
) -> tuple[list[dict[str, Any]], int]:
    where_parts: list[str] = []
    params: list[Any] = []
    w_roots, r_params = root_filter_sql(available_roots)
    where_parts.append(w_roots)
    params.extend(r_params)

    append_song_filters(
        where_parts,
        params,
        lyrics_filter=lyrics_filter,
        source_filter=source_filter,
        language=language,
        natural_fit_only=natural_fit_only,
        singer_min_hz=singer_min_hz,
        singer_max_hz=singer_max_hz,
        singer_tessitura_max_hz=singer_tessitura_max_hz,
    )

    join_sql = ""
    folded_q = search_fold_text(query)
    if folded_q:
        if _CODE_QUERY_RE.match(folded_q):
            stripped_code = folded_q.lstrip("0") or "0"
            like = f"%{folded_q}%"
            where_parts.append(
                "(s.karaoke_code = ? OR LTRIM(COALESCE(s.karaoke_code, ''), '0') = ? "
                "OR s.title_norm LIKE ? OR s.artist_norm LIKE ? OR s.album_norm LIKE ?)"
            )
            params.extend([folded_q, stripped_code, like, like, like])
        else:
            fts_q = fts_query_string(folded_q)
            if is_fts5_available() and fts_q:
                join_sql = "JOIN songs_fts f ON f.path = s.path"
                where_parts.append("songs_fts MATCH ?")
                params.append(fts_q)
            else:
                like = f"%{folded_q}%"
                where_parts.append("(s.title_norm LIKE ? OR s.artist_norm LIKE ? OR s.album_norm LIKE ?)")
                params.extend([like, like, like])

    where_sql = " AND ".join(where_parts)
    order_params: list[Any] = []
    if sort == "best-fit":
        order_sql, order_params = voice_fit_order_sql(
            singer_min_hz,
            singer_max_hz,
            singer_tessitura_max_hz,
        )
    else:
        order_map = {
            "az": "s.title_norm ASC, s.artist_norm ASC",
            "za": "s.title_norm DESC, s.artist_norm ASC",
            "recent": "s.date_added DESC, s.title_norm ASC",
            "artist": "(s.artist_norm = 'unknown artist') ASC, s.artist_norm ASC, (s.album_norm IN ('unknown album', 'midi karaoke')) ASC, s.album_norm ASC, s.title_norm ASC",
            "album": "(s.album_norm IN ('unknown album', 'midi karaoke')) ASC, s.album_norm ASC, s.disc_number ASC, s.track_number ASC, s.title_norm ASC",
            "year-new": "(s.year IS NULL) ASC, s.year DESC, s.title_norm ASC",
            "year-old": "(s.year IS NULL) ASC, s.year ASC, s.title_norm ASC",
            "longest": "(s.duration_seconds <= 0) ASC, s.duration_seconds DESC, s.title_norm ASC",
            "shortest": "(s.duration_seconds <= 0) ASC, s.duration_seconds ASC, s.title_norm ASC",
        }
        order_sql = order_map.get(sort, "s.title_norm ASC")

    conn = get_conn()
    count_key = (
        "songs",
        tuple(available_roots),
        lyrics_filter,
        source_filter,
        (language or "").strip().lower(),
        folded_q,
        bool(natural_fit_only),
        singer_min_hz if natural_fit_only else None,
        singer_max_hz if natural_fit_only else None,
        singer_tessitura_max_hz if natural_fit_only else None,
    )
    cached_total = _get_cached_count(count_key)
    if cached_total is not None:
        total = cached_total
    else:
        total_row = conn.execute(
            f"SELECT COUNT(*) FROM songs s {join_sql} WHERE {where_sql}",
            params,
        ).fetchone()
        total = int(total_row[0]) if total_row else 0
        _set_cached_count(count_key, total)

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
    query: str = "",
) -> tuple[list[dict[str, Any]], int]:
    rebuild_facets_if_delimiters_changed()
    w_roots, params = root_filter_sql(available_roots)
    q_norm = norm_text(query)
    q_fold = search_fold_text(query)
    album_where = (
        f"{w_roots} AND s.album_norm != 'midi karaoke' "
        "AND NOT (s.is_midi_only = 1 AND s.album_norm IN ('unknown album', ''))"
    )
    join_sql = ""
    q_params: list[Any] = []
    if q_norm:
        q_tokens = query_tokens(q_fold or q_norm)
        if is_fts5_available() and q_tokens:
            join_sql = "JOIN songs_fts f ON f.path = s.path"
            alb_fts_q = " AND ".join(
                f'(album_norm:"{tok}"* OR artist_norm:"{tok}"*)' for tok in q_tokens
            )
            album_where += " AND songs_fts MATCH ?"
            q_params.append(alb_fts_q)
        else:
            like = f"%{q_norm}%"
            album_where += " AND (s.album_norm LIKE ? OR s.artist_norm LIKE ?)"
            q_params.extend([like, like])

    order_map = {
        "az": "is_unknown ASC, album_norm ASC, LOWER(display_artist) ASC",
        "za": "is_unknown ASC, album_norm DESC, LOWER(display_artist) ASC",
        "artist": "is_unknown_artist ASC, LOWER(display_artist) ASC, is_unknown ASC, album_norm ASC",
        "year-new": "is_unknown ASC, (max_year IS NULL) ASC, max_year DESC, album_norm ASC",
        "year-old": "is_unknown ASC, (max_year IS NULL) ASC, max_year ASC, album_norm ASC",
        "recent": "is_unknown ASC, max_added DESC, album_norm ASC",
        "most-songs": "is_unknown ASC, song_count DESC, album_norm ASC",
    }
    base_order_sql = order_map.get(sort, order_map["az"])
    order_params: list[Any] = []
    if q_norm:
        prefix_like = f"{q_norm}%"
        word_like = f"% {q_norm}%"
        order_sql = (
            "CASE "
            "WHEN album_norm = ? THEN 0 "
            "WHEN album_norm LIKE ? THEN 1 "
            "WHEN album_norm LIKE ? THEN 2 "
            "ELSE 3 END ASC, "
            f"{base_order_sql}"
        )
        order_params = [q_norm, prefix_like, word_like]
    else:
        order_sql = base_order_sql

    conn = get_conn()
    # MATCH predicates run cleanly alongside root filters in the FTS5 join
    where_params = [q_params[0], *params] if (join_sql and q_params) else [*params, *q_params]
    if join_sql and q_params:
        album_where_sql = (
            f"songs_fts MATCH ? AND {w_roots} AND s.album_norm != 'midi karaoke' "
            "AND NOT (s.is_midi_only = 1 AND s.album_norm IN ('unknown album', ''))"
        )
    else:
        album_where_sql = album_where

    count_key = ("albums", tuple(available_roots), q_fold or q_norm)
    cached_total = _get_cached_count(count_key)
    if cached_total is not None:
        total = cached_total
    else:
        total_row = conn.execute(
            f"SELECT COUNT(*) FROM (SELECT 1 FROM songs s {join_sql} WHERE {album_where_sql} GROUP BY s.album_group_key)",
            where_params,
        ).fetchone()
        total = int(total_row[0]) if total_row else 0
        _set_cached_count(count_key, total)

    if total == 0 or offset >= total:
        return [], total

    rows = conn.execute(
        f"""
        SELECT
            s.album_group_key AS group_key,
            MIN(s.artist) AS artist,
            MIN(s.album) AS album,
            COALESCE(
                MAX(CASE WHEN s.album_artist IS NOT NULL AND TRIM(s.album_artist) != '' THEN TRIM(s.album_artist) END),
                MIN(s.display_artist)
            ) AS display_artist,
            MIN(s.display_album) AS display_album,
            MIN(s.album_norm) AS album_norm,
            CASE WHEN MIN(s.album_norm) IN ('unknown album', '') THEN 1 ELSE 0 END AS is_unknown,
            CASE WHEN LOWER(COALESCE(
                MAX(CASE WHEN s.album_artist IS NOT NULL AND TRIM(s.album_artist) != '' THEN TRIM(s.album_artist) END),
                MIN(s.display_artist)
            )) = 'unknown artist' THEN 1 ELSE 0 END AS is_unknown_artist,
            MAX(s.cover_url) AS cover_url,
            COUNT(*) AS song_count,
            MAX(s.year) AS max_year,
            SUM(s.duration_seconds) AS total_duration,
            MAX(s.date_added) AS max_added
        FROM songs s {join_sql}
        WHERE {album_where_sql}
        GROUP BY s.album_group_key
        ORDER BY {order_sql}
        LIMIT ? OFFSET ?
        """,
        [*where_params, *order_params, limit, offset],
    ).fetchall()
    return [
        {
            "key": str(r["group_key"] or f"{r['artist']}\u0000{r['album']}"),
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
    query: str = "",
) -> tuple[list[dict[str, Any]], int]:
    rebuild_facets_if_delimiters_changed()
    w_roots, root_params = root_filter_sql(available_roots)
    q_fold = search_fold_text(query)
    canon_q = canonical_artist_key(query)
    conn = get_conn()

    fts_sql = ""
    where_parts: list[str] = [w_roots]
    where_params: list[Any] = list(root_params)

    if canon_q:
        q_tokens = query_tokens(canon_q)
        like = f"%{canon_q}%"
        if is_fts5_available() and q_tokens:
            fts_sql = "JOIN songs_fts f ON f.path = s.path"
            art_fts_q = " AND ".join(f'artist_norm:"{tok}"*' for tok in q_tokens)
            where_parts.insert(0, "songs_fts MATCH ?")
            where_params.insert(0, art_fts_q)
            if len(q_tokens) == 1:
                where_parts.append("sa.artist_key LIKE ?")
                where_params.append(like)
            else:
                token_clauses = " AND ".join("sa.artist_key LIKE ?" for _ in q_tokens)
                where_parts.append(f"(sa.artist_key LIKE ? OR ({token_clauses}))")
                where_params.extend([like, *(f"%{tok}%" for tok in q_tokens)])
        else:
            where_parts.append("(sa.artist_key LIKE ? OR LOWER(sa.display_artist) LIKE ?)")
            where_params.extend([like, like])

    where_sql = " AND ".join(where_parts)
    order_map = {
        "az": "is_unknown ASC, sa.artist_key ASC",
        "za": "is_unknown ASC, sa.artist_key DESC",
        "most-songs": "is_unknown ASC, song_count DESC, sa.artist_key ASC",
        "recent": "is_unknown ASC, max_added DESC, sa.artist_key ASC",
    }
    base_order_sql = order_map.get(sort, order_map["az"])
    order_params: list[Any] = []
    if canon_q:
        prefix_like = f"{canon_q}%"
        word_like = f"% {canon_q}%"
        order_sql = (
            "CASE "
            "WHEN sa.artist_key = ? THEN 0 "
            "WHEN sa.artist_key LIKE ? THEN 1 "
            "WHEN sa.artist_key LIKE ? THEN 2 "
            "ELSE 3 END ASC, "
            f"{base_order_sql}"
        )
        order_params = [canon_q, prefix_like, word_like]
    else:
        order_sql = base_order_sql

    count_key = ("artists", tuple(available_roots), q_fold or canon_q)
    cached_total = _get_cached_count(count_key)
    if cached_total is not None:
        total = cached_total
    else:
        total_row = conn.execute(
            f"""
            SELECT COUNT(DISTINCT sa.artist_key)
            FROM song_artists sa
            JOIN songs s ON s.path = sa.song_path
            {fts_sql}
            WHERE {where_sql}
            """,
            where_params,
        ).fetchone()
        total = int(total_row[0]) if total_row else 0
        _set_cached_count(count_key, total)

    if total == 0 or offset >= total:
        return [], total

    rows = conn.execute(
        f"""
        SELECT
            sa.artist_key,
            CASE WHEN sa.artist_key = 'unknown artist' THEN 1 ELSE 0 END AS is_unknown,
            MIN(sa.display_artist) AS display_artist,
            COALESCE(
                MIN(CASE WHEN LOWER(s.display_artist) = sa.artist_key OR LOWER(s.artist) = sa.artist_key THEN s.artist END),
                MIN(s.artist)
            ) AS artist_raw,
            COALESCE(
                MAX(CASE WHEN (LOWER(s.display_artist) = sa.artist_key OR LOWER(s.artist) = sa.artist_key) AND s.cover_url IS NOT NULL AND s.cover_url != '' THEN s.cover_url END),
                MAX(s.cover_url)
            ) AS cover_url,
            COUNT(*) AS song_count,
            COUNT(DISTINCT CASE WHEN s.album_norm != 'midi karaoke' THEN s.album_norm END) AS album_count,
            MAX(s.year) AS max_year,
            SUM(s.duration_seconds) AS total_duration,
            MAX(s.date_added) AS max_added
        FROM song_artists sa
        JOIN songs s ON s.path = sa.song_path
        {fts_sql}
        WHERE {where_sql}
        GROUP BY sa.artist_key
        ORDER BY {order_sql}
        LIMIT ? OFFSET ?
        """,
        [*where_params, *order_params, limit, offset],
    ).fetchall()

    preferred_names = resolve_preferred_artist_names(conn, [str(r["artist_key"]) for r in rows])
    items: list[dict[str, Any]] = []
    for r in rows:
        ak = str(r["artist_key"])
        disp = preferred_names.get(ak, r["display_artist"])
        items.append(
            {
                "key": ak,
                "artist": r["artist_raw"],
                "display_artist": disp,
                "artist_photo_url": cached_artist_photo_url(disp),
                "cover_url": r["cover_url"],
                "song_count": int(r["song_count"]),
                "album_count": int(r["album_count"]),
                "year": int(r["max_year"]) if r["max_year"] is not None else 0,
                "duration": round(float(r["total_duration"] or 0), 2),
                "added": float(r["max_added"] or 0),
            }
        )
    return items, total


def query_genres_page(
    available_roots: list[str],
    *,
    offset: int = 0,
    limit: int = 100,
    sort: str = "az",
    query: str = "",
) -> tuple[list[dict[str, Any]], int]:
    rebuild_facets_if_delimiters_changed()
    w_roots, params = root_filter_sql(available_roots)
    q_norm = meta_value_key(query)
    where_sql = w_roots
    if q_norm:
        like = f"%{q_norm}%"
        where_sql += " AND (LOWER(sg.display_genre) LIKE ? OR sg.genre_key LIKE ?)"
        params.extend([like, like])
    order_map = {
        "az": "is_unknown ASC, sg.genre_key ASC",
        "za": "is_unknown ASC, sg.genre_key DESC",
        "most-songs": "is_unknown ASC, song_count DESC, sg.genre_key ASC",
        "year-new": "is_unknown ASC, (max_year IS NULL) ASC, max_year DESC, sg.genre_key ASC",
        "year-old": "is_unknown ASC, (max_year IS NULL) ASC, max_year ASC, sg.genre_key ASC",
        "recent": "is_unknown ASC, max_added DESC, sg.genre_key ASC",
        "longest": "is_unknown ASC, total_duration DESC, sg.genre_key ASC",
        "shortest": "is_unknown ASC, total_duration ASC, sg.genre_key ASC",
    }
    base_order_sql = order_map.get(sort, order_map["az"])
    order_params: list[Any] = []
    if q_norm:
        order_sql = (
            "CASE "
            "WHEN sg.genre_key = ? THEN 0 "
            "WHEN sg.genre_key LIKE ? THEN 1 "
            "ELSE 2 END ASC, "
            f"{base_order_sql}"
        )
        order_params = [q_norm, f"{q_norm}%"]
    else:
        order_sql = base_order_sql
    conn = get_conn()

    count_key = ("genres", tuple(available_roots), q_norm)
    cached_total = _get_cached_count(count_key)
    if cached_total is not None:
        total = cached_total
    else:
        total_row = conn.execute(
            f"""
            SELECT COUNT(DISTINCT sg.genre_key)
            FROM song_genres sg
            JOIN songs s ON s.path = sg.song_path
            WHERE {where_sql}
            """,
            params,
        ).fetchone()
        total = int(total_row[0]) if total_row else 0
        _set_cached_count(count_key, total)

    if total == 0 or offset >= total:
        return [], total

    rows = conn.execute(
        f"""
        SELECT
            sg.genre_key,
            CASE WHEN sg.genre_key = 'unknown genre' THEN 1 ELSE 0 END AS is_unknown,
            MIN(sg.display_genre) AS display_genre,
            COUNT(*) AS song_count,
            MAX(s.year) AS max_year,
            SUM(s.duration_seconds) AS total_duration,
            MAX(s.date_added) AS max_added
        FROM song_genres sg
        JOIN songs s ON s.path = sg.song_path
        WHERE {where_sql}
        GROUP BY sg.genre_key
        ORDER BY {order_sql}
        LIMIT ? OFFSET ?
        """,
        [*params, *order_params, limit, offset],
    ).fetchall()

    genre_keys = [str(r["genre_key"]) for r in rows]
    covers_by_genre: dict[str, list[str]] = {}
    if genre_keys:
        g_placeholders = ",".join("?" for _ in genre_keys)
        cover_rows = conn.execute(
            f"""
            SELECT genre_key, cover_url FROM (
                SELECT
                    genre_key,
                    cover_url,
                    ROW_NUMBER() OVER (PARTITION BY genre_key ORDER BY latest DESC, cover_url ASC) AS rn
                FROM (
                    SELECT sg.genre_key AS genre_key, s.cover_url AS cover_url, MAX(s.date_added) AS latest
                    FROM song_genres sg
                    JOIN songs s ON s.path = sg.song_path
                    WHERE sg.genre_key IN ({g_placeholders})
                      AND s.cover_url IS NOT NULL
                      AND s.cover_url != ''
                      AND {w_roots}
                    GROUP BY sg.genre_key, s.cover_url
                )
            )
            WHERE rn <= 4
            """,
            [*genre_keys, *params],
        ).fetchall()
        for c_row in cover_rows:
            covers_by_genre.setdefault(str(c_row["genre_key"]), []).append(str(c_row["cover_url"]))

    items = [
        {
            "key": str(r["genre_key"]),
            "display_genre": r["display_genre"],
            "cover_urls": covers_by_genre.get(str(r["genre_key"]), []),
            "song_count": int(r["song_count"]),
            "year": int(r["max_year"]) if r["max_year"] is not None else 0,
            "duration": round(float(r["total_duration"] or 0), 2),
            "added": float(r["max_added"] or 0),
        }
        for r in rows
    ]
    return items, total


def query_group_songs(
    available_roots: list[str],
    kind: str,
    key: str,
) -> list[dict[str, Any]]:
    w_roots, r_params = root_filter_sql(available_roots)
    conn = get_conn()
    if kind == "album":
        rebuild_facets_if_delimiters_changed()
        rows = conn.execute(
            f"""
            SELECT s.record_json FROM songs s
            WHERE {w_roots} AND s.album_group_key = ?
            ORDER BY COALESCE(s.disc_number, 1) ASC, COALESCE(s.track_number, 0) ASC, s.title_norm ASC
            """,
            [*r_params, key],
        ).fetchall()
        if not rows and "\u0000" in key:
            parts = key.split("\u0000", 1)
            canonical_key = compute_album_group_key(parts[0], None, parts[1], get_artist_delimiters())
            rows = conn.execute(
                f"""
                SELECT s.record_json FROM songs s
                WHERE {w_roots} AND (s.album_group_key = ? OR (s.artist = ? AND s.album = ?))
                ORDER BY COALESCE(s.disc_number, 1) ASC, COALESCE(s.track_number, 0) ASC, s.title_norm ASC
                """,
                [*r_params, canonical_key, parts[0], parts[1]],
            ).fetchall()
        return [json.loads(r[0]) for r in rows]

    if kind == "artist":
        rebuild_facets_if_delimiters_changed()
        canon_key = canonical_artist_key(key)
        rows = conn.execute(
            f"""
            SELECT s.record_json FROM song_artists sa
            JOIN songs s ON s.path = sa.song_path
            WHERE {w_roots} AND (sa.artist_key = ? OR sa.artist_key = ?)
            ORDER BY
                CASE WHEN s.album_norm IN ('unknown album', 'midi karaoke') THEN 1 ELSE 0 END ASC,
                s.album_norm ASC,
                COALESCE(s.disc_number, 1) ASC,
                COALESCE(s.track_number, 0) ASC,
                s.title_norm ASC
            """,
            [*r_params, key, canon_key],
        ).fetchall()
        if not rows:
            split_parts = split_metadata_values(
                key,
                get_artist_delimiters(),
                mode="artist",
                extra_protected=get_protected_names(),
            )
            fallback_keys = [
                canonical_artist_key(p) for p in split_parts if canonical_artist_key(p)
            ]
            if fallback_keys:
                rows = conn.execute(
                    f"""
                    SELECT s.record_json FROM song_artists sa
                    JOIN songs s ON s.path = sa.song_path
                    WHERE {w_roots} AND sa.artist_key = ?
                    ORDER BY
                        CASE WHEN s.album_norm IN ('unknown album', 'midi karaoke') THEN 1 ELSE 0 END ASC,
                        s.album_norm ASC,
                        COALESCE(s.disc_number, 1) ASC,
                        COALESCE(s.track_number, 0) ASC,
                        s.title_norm ASC
                    """,
                    [*r_params, fallback_keys[0]],
                ).fetchall()
        return [json.loads(r[0]) for r in rows]

    if kind == "genre":
        rebuild_facets_if_delimiters_changed()
        norm_key = meta_value_key(key)
        rows = conn.execute(
            f"""
            SELECT s.record_json FROM song_genres sg
            JOIN songs s ON s.path = sg.song_path
            WHERE {w_roots} AND (sg.genre_key = ? OR sg.genre_key = ?)
            ORDER BY
                CASE WHEN s.album_norm IN ('unknown album', 'midi karaoke') THEN 1 ELSE 0 END ASC,
                s.album_norm ASC,
                COALESCE(s.disc_number, 1) ASC,
                COALESCE(s.track_number, 0) ASC,
                s.title_norm ASC
            """,
            [*r_params, key, norm_key],
        ).fetchall()
        return [json.loads(r[0]) for r in rows]

    return []


def compute_stats_sql(
    studio_roots: list[tuple[int, str, bool]],
    midi_root: tuple[int, str, bool],
) -> dict[str, Any]:
    available = [path for _idx, path, ok in (*studio_roots, midi_root) if ok]
    w_roots, params = root_filter_sql(available)
    conn = get_conn()

    agg = conn.execute(
        f"""
        SELECT
            COUNT(*) AS total_songs,
            COUNT(DISTINCT CASE WHEN s.album_norm != 'midi karaoke' THEN s.album_group_key END) AS total_albums,
            COALESCE(SUM(is_duet), 0) AS duet_songs,
            COALESCE(SUM(duration_seconds), 0) AS total_duration,
            COALESCE(SUM(dir_bytes), 0) AS total_bytes,
            COALESCE(SUM(CASE WHEN lyrics_level = 'word' THEN 1 ELSE 0 END), 0) AS lyr_word,
            COALESCE(SUM(CASE WHEN lyrics_level = 'line' THEN 1 ELSE 0 END), 0) AS lyr_line,
            COALESCE(SUM(CASE WHEN lyrics_level NOT IN ('word', 'line') THEN 1 ELSE 0 END), 0) AS lyr_none,
            COALESCE(SUM(CASE WHEN is_midi_only = 0 AND lyrics_level = 'word' THEN 1 ELSE 0 END), 0) AS s_lyr_word,
            COALESCE(SUM(CASE WHEN is_midi_only = 0 AND lyrics_level = 'line' THEN 1 ELSE 0 END), 0) AS s_lyr_line,
            COALESCE(SUM(CASE WHEN is_midi_only = 0 AND lyrics_level NOT IN ('word', 'line') THEN 1 ELSE 0 END), 0) AS s_lyr_none,
            COALESCE(SUM(CASE WHEN vocal_min_hz IS NOT NULL AND vocal_max_hz IS NOT NULL THEN 1 ELSE 0 END), 0) AS a_range,
            COALESCE(SUM(CASE WHEN is_midi_only = 0 AND vocal_min_hz IS NOT NULL AND vocal_max_hz IS NOT NULL THEN 1 ELSE 0 END), 0) AS s_range,
            COALESCE(SUM(has_vocal_profile), 0) AS a_profile,
            COALESCE(SUM(CASE WHEN is_midi_only = 0 AND has_vocal_profile = 1 THEN 1 ELSE 0 END), 0) AS s_profile,
            COALESCE(SUM(has_melody_guide), 0) AS a_melody,
            COALESCE(SUM(has_midi_karaoke), 0) AS a_midi,
            COALESCE(SUM(is_midi_only), 0) AS a_standalone,
            COALESCE(SUM(CASE WHEN musical_key IS NOT NULL AND musical_key != '' THEN 1 ELSE 0 END), 0) AS a_key,
            COALESCE(SUM(CASE WHEN is_midi_only = 0 AND musical_key IS NOT NULL AND musical_key != '' THEN 1 ELSE 0 END), 0) AS s_key,
            COALESCE(SUM(CASE WHEN bpm IS NOT NULL AND bpm > 0 THEN 1 ELSE 0 END), 0) AS a_bpm,
            COALESCE(SUM(CASE WHEN is_midi_only = 0 AND bpm IS NOT NULL AND bpm > 0 THEN 1 ELSE 0 END), 0) AS s_bpm,
            COALESCE(SUM(CASE WHEN replaygain_track_gain IS NOT NULL THEN 1 ELSE 0 END), 0) AS a_rg,
            COALESCE(SUM(CASE WHEN is_midi_only = 0 AND INSTR(LOWER(record_json), '(lead vocals).') > 0 THEN 1 ELSE 0 END), 0) AS s_kara3,
            COALESCE(SUM(CASE WHEN is_midi_only = 0 AND has_complete_stems = 0 THEN 1 ELSE 0 END), 0) AS missing_stems,
            COALESCE(SUM(CASE WHEN cover_url IS NULL OR cover_url = '' THEN 1 ELSE 0 END), 0) AS missing_covers,
            COALESCE(SUM(CASE WHEN is_midi_only = 0 AND (cover_url IS NULL OR cover_url = '') THEN 1 ELSE 0 END), 0) AS s_missing_covers
        FROM songs s
        WHERE {w_roots}
        """,
        params,
    ).fetchone()

    artist_count_row = conn.execute(
        f"""
        SELECT COUNT(DISTINCT sa.artist_key)
        FROM song_artists sa
        JOIN songs s ON s.path = sa.song_path
        WHERE {w_roots}
        """,
        params,
    ).fetchone()
    total_artists = int(artist_count_row[0]) if artist_count_row else 0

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
        "total_artists": total_artists,
        "total_albums": int(agg["total_albums"]) if agg else 0,
        "duet_songs": int(agg["duet_songs"]) if agg else 0,
        "total_duration_seconds": round(float(agg["total_duration"] or 0), 1) if agg else 0.0,
        "total_bytes": int(agg["total_bytes"]) if agg else 0,
        "lyrics": {
            "word": int(agg["lyr_word"]) if agg else 0,
            "line": int(agg["lyr_line"]) if agg else 0,
            "none": int(agg["lyr_none"]) if agg else 0,
        },
        "studio_lyrics": {
            "word": int(agg["s_lyr_word"]) if agg else 0,
            "line": int(agg["s_lyr_line"]) if agg else 0,
            "none": int(agg["s_lyr_none"]) if agg else 0,
        },
        "analysis": {
            "vocal_range": int(agg["a_range"]) if agg else 0,
            "studio_vocal_range": int(agg["s_range"]) if agg else 0,
            "vocal_profile": int(agg["a_profile"]) if agg else 0,
            "studio_vocal_profile": int(agg["s_profile"]) if agg else 0,
            "melody_guide": int(agg["a_melody"]) if agg else 0,
            "midi_karaoke": int(agg["a_midi"]) if agg else 0,
            "standalone_midi": int(agg["a_standalone"]) if agg else 0,
            "musical_key": int(agg["a_key"]) if agg else 0,
            "studio_musical_key": int(agg["s_key"]) if agg else 0,
            "bpm": int(agg["a_bpm"]) if agg else 0,
            "studio_bpm": int(agg["s_bpm"]) if agg else 0,
            "replaygain": int(agg["a_rg"]) if agg else 0,
            "studio_karaoke_3stem": int(agg["s_kara3"]) if agg else 0,
        },
        "formats": fmt_counts,
        "health": {
            "missing_stems": int(agg["missing_stems"]) if agg else 0,
            "missing_covers": int(agg["missing_covers"]) if agg else 0,
            "studio_missing_covers": int(agg["s_missing_covers"]) if agg else 0,
        },
        "roots": roots_summary,
        "midi_root": midi_summary,
    }


def compute_catalog_etag(available_roots: list[str]) -> str:
    global _query_cache_rev
    rev = get_catalog_revision()
    roots_key = tuple(available_roots)
    with _query_cache_lock:
        if _query_cache_rev == rev and roots_key in _etag_cache:
            return _etag_cache[roots_key]

    w_roots, params = root_filter_sql(available_roots)
    row = get_conn().execute(
        f"""
        SELECT
            COUNT(*) AS cnt,
            COALESCE(SUM(dir_bytes), 0) AS total_bytes,
            COALESCE(MAX(date_added), 0) AS max_added,
            COALESCE(SUM(has_midi_karaoke), 0) AS midi_cnt,
            COALESCE(SUM(has_melody_guide), 0) AS mel_cnt,
            COALESCE(SUM(CASE WHEN lyrics_level = 'word' THEN 1 ELSE 0 END), 0) AS word_cnt,
            COALESCE(SUM(CASE WHEN vocal_min_hz IS NOT NULL AND vocal_max_hz IS NOT NULL THEN 1 ELSE 0 END), 0) AS vr_cnt,
            COALESCE(SUM(has_vocal_profile), 0) AS vp_cnt,
            COALESCE(SUM(CASE WHEN musical_key IS NOT NULL AND musical_key != '' THEN 1 ELSE 0 END), 0) AS key_cnt,
            COALESCE(SUM(CASE WHEN bpm IS NOT NULL AND bpm > 0 THEN 1 ELSE 0 END), 0) AS bpm_cnt,
            COALESCE(SUM(CASE WHEN replaygain_track_gain IS NOT NULL THEN 1 ELSE 0 END), 0) AS rg_cnt,
            COALESCE(SUM(CASE WHEN cover_url IS NOT NULL AND cover_url != '' THEN 1 ELSE 0 END), 0) AS cov_cnt
        FROM songs s
        WHERE {w_roots}
        """,
        params,
    ).fetchone()
    etag = (
        f"v3-{row['cnt']}-{row['total_bytes']}-{int(float(row['max_added']) * 10)}"
        f"-{row['midi_cnt']}-{row['mel_cnt']}-{row['word_cnt']}"
        f"-{row['vr_cnt']}-{row['vp_cnt']}-{row['key_cnt']}-{row['bpm_cnt']}-{row['rg_cnt']}-{row['cov_cnt']}"
        if row
        else "empty"
    )
    with _query_cache_lock:
        if _query_cache_rev != rev:
            _query_cache_rev = rev
            _etag_cache.clear()
            _count_cache.clear()
        _etag_cache[roots_key] = etag
    return etag