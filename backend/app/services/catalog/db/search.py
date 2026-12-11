"""Fast index-backed B-tree prefix + punctuation-insensitive FTS5 search for Songs, Albums, and Artists."""
from __future__ import annotations

import json
import sqlite3
from typing import Any, Optional, Sequence

from app.services.catalog.db.core import (
    _CODE_QUERY_RE,
    canonical_artist_key,
    compact_search_text,
    get_conn,
    is_fts5_available,
    norm_text,
    prefix_upper_bound,
    resolve_preferred_artist_names,
    root_filter_sql,
    search_fold_text,
)
from app.services.catalog.db.queries import (
    append_song_filters,
    fts_query_string,
    query_tokens,
)
from app.services.catalog.db.writes import rebuild_facets_if_delimiters_changed
from app.services.media.artist_info import cached_artist_photo_url


def _fts_relaxed_query_string(raw_q: str) -> str:
    tokens = query_tokens(raw_q)
    if not tokens:
        return ""
    if len(tokens) >= 2:
        terms = [f'"{tok}"*' for tok in tokens if len(tok) >= 3]
        return " OR ".join(terms) if len(terms) >= 2 else ""
    tok = tokens[0]
    if len(tok) >= 5:
        stem = tok[: max(3, len(tok) - 2)]
        return f'"{stem}"*'
    return ""


def _fetch_records_in_order(
    conn: sqlite3.Connection, ordered_paths: Sequence[str]
) -> list[dict[str, Any]]:
    if not ordered_paths:
        return []
    placeholders = ",".join("?" for _ in ordered_paths)
    rows = conn.execute(
        f"SELECT path, record_json FROM songs WHERE path IN ({placeholders})",
        list(ordered_paths),
    ).fetchall()
    by_path = {str(r["path"]): json.loads(r["record_json"]) for r in rows}
    return [by_path[p] for p in ordered_paths if p in by_path]


def _song_match_tier(
    title_norm: str,
    artist_norm: str,
    folded_q: str,
    compact_q: str,
) -> int:
    t_fold = search_fold_text(title_norm)
    a_fold = search_fold_text(artist_norm)
    t_comp = t_fold.replace(" ", "")
    a_comp = a_fold.replace(" ", "")

    if t_fold == folded_q or (len(compact_q) >= 3 and t_comp == compact_q):
        return 0
    if a_fold == folded_q or (len(compact_q) >= 3 and a_comp == compact_q):
        return 1
    if t_fold.startswith(folded_q) or (len(compact_q) >= 3 and t_comp.startswith(compact_q)):
        return 2
    if f" {folded_q}" in f" {t_fold}":
        return 3
    if a_fold.startswith(folded_q) or (len(compact_q) >= 3 and a_comp.startswith(compact_q)):
        return 4
    if folded_q in t_fold or (len(compact_q) >= 3 and compact_q in t_comp):
        return 5
    return 6


def _lyrics_level_rank(level: str) -> int:
    if level == "word":
        return 0
    if level == "line":
        return 1
    return 2


def _artist_key_matches_query(
    artist_key: str,
    folded_q: str,
    compact_q: str,
    q_tokens: Sequence[str],
) -> bool:
    ak_fold = search_fold_text(artist_key)
    ak_comp = ak_fold.replace(" ", "")
    if not ak_fold:
        return False
    if folded_q in ak_fold or (len(compact_q) >= 2 and compact_q in ak_comp):
        return True
    if ak_fold.startswith("the ") and folded_q in ak_fold[4:]:
        return True
    if q_tokens:
        ak_tokens = ak_fold.split()
        if all(
            any(tok in at or at.startswith(tok) for at in ak_tokens) or tok in ak_comp
            for tok in q_tokens
        ):
            return True
    return False


def search_fts(
    available_roots: list[str],
    query: str,
    limit: int = 20,
    *,
    kind: str = "all",
    source_filter: str = "all",
    word_sync_only: bool = False,
    duets_only: bool = False,
    natural_fit_only: bool = False,
    language: str = "",
    singer_min_hz: Optional[float] = None,
    singer_max_hz: Optional[float] = None,
    singer_tessitura_max_hz: Optional[float] = None,
) -> dict[str, list[dict[str, Any]]]:
    """Index-backed FTS5 + B-tree prefix search with punctuation/contraction folding."""
    norm_q = norm_text(query)
    folded_q = search_fold_text(query)
    if not folded_q or not available_roots:
        return {"songs": [], "albums": [], "artists": []}

    kind_norm = (kind or "all").strip().lower()
    if kind_norm == "playlists":
        return {"songs": [], "albums": [], "artists": []}

    want_songs = kind_norm in ("all", "songs")
    want_albums = kind_norm in ("all", "albums")
    want_artists = kind_norm in ("all", "artists")

    w_roots, r_params = root_filter_sql(available_roots)
    filter_parts: list[str] = [w_roots]
    filter_params: list[Any] = list(r_params)
    append_song_filters(
        filter_parts,
        filter_params,
        source_filter=source_filter,
        word_sync_only=word_sync_only,
        duets_only=duets_only,
        natural_fit_only=natural_fit_only,
        language=language,
        singer_min_hz=singer_min_hz,
        singer_max_hz=singer_max_hz,
        singer_tessitura_max_hz=singer_tessitura_max_hz,
    )
    song_where = " AND ".join(filter_parts)

    conn = get_conn()
    fts_ok = is_fts5_available()
    q_tokens = query_tokens(folded_q)
    fts_q = fts_query_string(folded_q)
    compact_q = compact_search_text(folded_q)
    norm_upper = prefix_upper_bound(norm_q)
    canon_artist_q = canonical_artist_key(norm_q)
    canon_artist_upper = prefix_upper_bound(canon_artist_q)
    any_like = f"%{norm_q}%"
    artist_any_like = f"%{canon_artist_q}%"

    if want_albums or want_artists:
        rebuild_facets_if_delimiters_changed()

    matched_songs: list[dict[str, Any]] = []
    if want_songs:
        priority_paths: list[str] = []
        priority_seen: set[str] = set()

        if _CODE_QUERY_RE.match(folded_q):
            stripped_code = folded_q.lstrip("0") or "0"
            code_rows = conn.execute(
                f"""
                SELECT s.path FROM songs s
                WHERE {song_where}
                  AND (s.karaoke_code = ? OR LTRIM(COALESCE(s.karaoke_code, ''), '0') = ?)
                ORDER BY (s.karaoke_code = ?) DESC, s.is_midi_only ASC, s.title_norm ASC
                LIMIT ?
                """,
                [*filter_params, folded_q, stripped_code, folded_q, limit],
            ).fetchall()
            for r in code_rows:
                p = str(r["path"])
                if p not in priority_seen:
                    priority_seen.add(p)
                    priority_paths.append(p)

        remaining = max(0, limit - len(priority_paths))
        ranked_extra_paths: list[str] = []

        if remaining > 0:
            candidate_paths: list[str] = []
            candidate_seen: set[str] = set(priority_seen)
            fts_rank_pos: dict[str, int] = {}

            def _add_candidate(path_str: str, rank_idx: Optional[int] = None) -> None:
                if rank_idx is not None and path_str not in fts_rank_pos:
                    fts_rank_pos[path_str] = rank_idx
                if path_str not in candidate_seen:
                    candidate_seen.add(path_str)
                    candidate_paths.append(path_str)

            if norm_upper is not None:
                prefix_cap = max(limit * 2, 48)
                for col in ("title_norm", "artist_norm"):
                    p_rows = conn.execute(
                        f"""
                        SELECT s.path FROM songs s
                        WHERE {song_where} AND s.{col} >= ? AND s.{col} < ?
                        ORDER BY s.{col} ASC
                        LIMIT ?
                        """,
                        [*filter_params, norm_q, norm_upper, prefix_cap],
                    ).fetchall()
                    for r in p_rows:
                        _add_candidate(str(r["path"]))

            if fts_ok and fts_q:
                fts_cap = max(limit * 8, 180)
                fts_rows = conn.execute(
                    f"""
                    SELECT s.path FROM songs_fts f
                    JOIN songs s ON s.path = f.path
                    WHERE songs_fts MATCH ? AND {song_where}
                    ORDER BY bm25(songs_fts, 0.0, 10.0, 5.0, 2.0) ASC
                    LIMIT ?
                    """,
                    [fts_q, *filter_params, fts_cap],
                ).fetchall()
                for idx, r in enumerate(fts_rows):
                    _add_candidate(str(r["path"]), idx)

                # Also match compound single-token form (e.g. "cup of joe" -> "cupofjoe" or "ne yo" -> "neyo")
                if len(q_tokens) >= 2 and len(candidate_paths) < remaining and 4 <= len(compact_q) <= 28:
                    comp_rows = conn.execute(
                        f"""
                        SELECT s.path FROM songs_fts f
                        JOIN songs s ON s.path = f.path
                        WHERE songs_fts MATCH ? AND {song_where}
                        ORDER BY bm25(songs_fts, 0.0, 10.0, 5.0, 2.0) ASC
                        LIMIT ?
                        """,
                        [f'"{compact_q}"*', *filter_params, max(limit * 3, 60)],
                    ).fetchall()
                    base_rank = len(fts_rows) + 40
                    for idx, r in enumerate(comp_rows):
                        _add_candidate(str(r["path"]), base_rank + idx)

                if len(candidate_paths) < min(4, remaining) and len(folded_q) >= 4:
                    relaxed_q = _fts_relaxed_query_string(folded_q)
                    if relaxed_q and relaxed_q != fts_q:
                        rel_rows = conn.execute(
                            f"""
                            SELECT s.path FROM songs_fts f
                            JOIN songs s ON s.path = f.path
                            WHERE songs_fts MATCH ? AND {song_where}
                            ORDER BY bm25(songs_fts, 0.0, 10.0, 5.0, 2.0) ASC
                            LIMIT ?
                            """,
                            [relaxed_q, *filter_params, max(limit * 4, 80)],
                        ).fetchall()
                        base_rank = len(fts_rows) + 100
                        for idx, r in enumerate(rel_rows):
                            _add_candidate(str(r["path"]), base_rank + idx)
            elif len(candidate_paths) < remaining:
                like_rows = conn.execute(
                    f"""
                    SELECT s.path FROM songs s
                    WHERE {song_where}
                      AND (s.title_norm LIKE ? OR s.artist_norm LIKE ? OR s.album_norm LIKE ?)
                    LIMIT ?
                    """,
                    [*filter_params, any_like, any_like, any_like, max(limit * 6, 120)],
                ).fetchall()
                for r in like_rows:
                    _add_candidate(str(r["path"]))

            if candidate_paths:
                placeholders = ",".join("?" for _ in candidate_paths)
                meta_rows = conn.execute(
                    f"""
                    SELECT path, title_norm, artist_norm, is_midi_only, lyrics_level
                    FROM songs
                    WHERE path IN ({placeholders})
                    """,
                    candidate_paths,
                ).fetchall()
                default_rank = len(fts_rank_pos) + 1000
                scored_rows = sorted(
                    meta_rows,
                    key=lambda r: (
                        _song_match_tier(
                            str(r["title_norm"]),
                            str(r["artist_norm"]),
                            folded_q,
                            compact_q,
                        ),
                        fts_rank_pos.get(str(r["path"]), default_rank),
                        int(r["is_midi_only"]),
                        _lyrics_level_rank(str(r["lyrics_level"])),
                        str(r["title_norm"]),
                    ),
                )
                ranked_extra_paths = [str(r["path"]) for r in scored_rows[:remaining]]

        final_song_paths = [*priority_paths, *ranked_extra_paths][:limit]
        matched_songs = _fetch_records_in_order(conn, final_song_paths)

    albums_out: list[dict[str, Any]] = []
    if want_albums:
        album_base_where = (
            f"{song_where} "
            "AND s.album_norm != 'midi karaoke' "
            "AND NOT (s.is_midi_only = 1 AND s.album_norm IN ('unknown album', ''))"
        )
        album_key_cap = max(limit * 3, 60)
        album_keys: list[str] = []
        album_key_seen: set[str] = set()

        def _add_album_key(k: Any) -> None:
            if not k:
                return
            ks = str(k)
            if ks not in album_key_seen:
                album_key_seen.add(ks)
                album_keys.append(ks)

        if norm_upper is not None:
            p_alb_rows = conn.execute(
                f"""
                SELECT DISTINCT s.album_group_key FROM songs s
                WHERE {album_base_where} AND s.album_norm >= ? AND s.album_norm < ?
                LIMIT ?
                """,
                [*filter_params, norm_q, norm_upper, album_key_cap],
            ).fetchall()
            for r in p_alb_rows:
                _add_album_key(r["album_group_key"])

        if fts_ok and q_tokens and len(album_keys) < album_key_cap:
            album_fts_q = " AND ".join(
                f'(album_norm:"{tok}"* OR artist_norm:"{tok}"*)' for tok in q_tokens
            )
            f_alb_rows = conn.execute(
                f"""
                SELECT DISTINCT s.album_group_key FROM songs_fts f
                JOIN songs s ON s.path = f.path
                WHERE songs_fts MATCH ? AND {album_base_where}
                LIMIT ?
                """,
                [album_fts_q, *filter_params, album_key_cap],
            ).fetchall()
            for r in f_alb_rows:
                _add_album_key(r["album_group_key"])
        elif not fts_ok and len(album_keys) < album_key_cap:
            l_alb_rows = conn.execute(
                f"""
                SELECT DISTINCT s.album_group_key FROM songs s
                WHERE {album_base_where} AND (s.album_norm LIKE ? OR s.artist_norm LIKE ?)
                LIMIT ?
                """,
                [*filter_params, any_like, any_like, album_key_cap],
            ).fetchall()
            for r in l_alb_rows:
                _add_album_key(r["album_group_key"])

        if album_keys:
            k_placeholders = ",".join("?" for _ in album_keys)
            album_rows = conn.execute(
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
                    MIN(s.artist_norm) AS artist_norm,
                    MAX(s.cover_url) AS cover_url,
                    COUNT(*) AS song_count
                FROM songs s
                WHERE {album_base_where} AND s.album_group_key IN ({k_placeholders})
                GROUP BY s.album_group_key
                """,
                [*filter_params, *album_keys],
            ).fetchall()

            def _album_rank(r: sqlite3.Row) -> tuple[int, int, str]:
                an = search_fold_text(str(r["album_norm"] or ""))
                arn = search_fold_text(str(r["artist_norm"] or ""))
                if an == folded_q or (len(compact_q) >= 3 and an.replace(" ", "") == compact_q):
                    tier = 0
                elif an.startswith(folded_q) or (len(compact_q) >= 3 and an.replace(" ", "").startswith(compact_q)):
                    tier = 1
                elif f" {folded_q}" in f" {an}":
                    tier = 2
                elif arn.startswith(folded_q) or (len(compact_q) >= 3 and arn.replace(" ", "").startswith(compact_q)):
                    tier = 3
                else:
                    tier = 4
                return (tier, -int(r["song_count"]), an)

            ranked_albums = sorted(album_rows, key=_album_rank)[:limit]
            albums_out = [
                {
                    "key": str(r["group_key"] or f"{r['artist']}\u0000{r['album']}"),
                    "artist": r["artist"],
                    "album": r["album"],
                    "display_artist": r["display_artist"],
                    "display_album": r["display_album"],
                    "cover_url": r["cover_url"],
                    "song_count": int(r["song_count"]),
                }
                for r in ranked_albums
            ]

    artists_out: list[dict[str, Any]] = []
    if want_artists:
        artist_key_cap = max(limit * 3, 60)
        artist_keys: list[str] = []
        artist_key_seen: set[str] = set()

        def _add_artist_key(k: Any) -> None:
            if not k:
                return
            ks = str(k)
            if ks not in artist_key_seen:
                artist_key_seen.add(ks)
                artist_keys.append(ks)

        prefix_probes: list[tuple[str, str]] = []
        if canon_artist_upper is not None:
            prefix_probes.append((canon_artist_q, canon_artist_upper))
        if norm_upper is not None and norm_q != canon_artist_q:
            prefix_probes.append((norm_q, norm_upper))

        for lo, hi in prefix_probes:
            if len(artist_keys) >= artist_key_cap:
                break
            p_art_rows = conn.execute(
                f"""
                SELECT DISTINCT sa.artist_key FROM song_artists sa
                JOIN songs s ON s.path = sa.song_path
                WHERE {song_where} AND sa.artist_key >= ? AND sa.artist_key < ?
                LIMIT ?
                """,
                [*filter_params, lo, hi, artist_key_cap],
            ).fetchall()
            for r in p_art_rows:
                _add_artist_key(r["artist_key"])

        if fts_ok and q_tokens and len(artist_keys) < artist_key_cap:
            artist_fts_q = " AND ".join(f'artist_norm:"{tok}"*' for tok in q_tokens)
            f_art_rows = conn.execute(
                f"""
                SELECT DISTINCT sa.artist_key FROM songs_fts f
                JOIN songs s ON s.path = f.path
                JOIN song_artists sa ON sa.song_path = s.path
                WHERE songs_fts MATCH ? AND {song_where}
                LIMIT ?
                """,
                [artist_fts_q, *filter_params, artist_key_cap * 3],
            ).fetchall()
            for r in f_art_rows:
                ak = str(r["artist_key"] or "")
                if _artist_key_matches_query(ak, folded_q, compact_q, q_tokens):
                    _add_artist_key(ak)
                    if len(artist_keys) >= artist_key_cap:
                        break
        elif not fts_ok and len(artist_keys) < artist_key_cap:
            l_art_rows = conn.execute(
                f"""
                SELECT DISTINCT sa.artist_key FROM song_artists sa
                JOIN songs s ON s.path = sa.song_path
                WHERE {song_where} AND (sa.artist_key LIKE ? OR sa.artist_key LIKE ?)
                LIMIT ?
                """,
                [*filter_params, any_like, artist_any_like, artist_key_cap],
            ).fetchall()
            for r in l_art_rows:
                _add_artist_key(r["artist_key"])

        if artist_keys:
            a_placeholders = ",".join("?" for _ in artist_keys)
            artist_rows = conn.execute(
                f"""
                SELECT
                    sa.artist_key,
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
                    COUNT(DISTINCT CASE WHEN s.album_norm != 'midi karaoke' THEN s.album_norm END) AS album_count
                FROM song_artists sa
                JOIN songs s ON s.path = sa.song_path
                WHERE {song_where} AND sa.artist_key IN ({a_placeholders})
                GROUP BY sa.artist_key
                """,
                [*filter_params, *artist_keys],
            ).fetchall()

            def _artist_rank(r: sqlite3.Row) -> tuple[int, int, str]:
                ak = search_fold_text(str(r["artist_key"] or ""))
                ak_comp = ak.replace(" ", "")
                if ak == folded_q or ak == canon_artist_q or (len(compact_q) >= 3 and ak_comp == compact_q):
                    tier = 0
                elif (
                    ak.startswith(folded_q)
                    or ak.startswith(canon_artist_q)
                    or (len(compact_q) >= 3 and ak_comp.startswith(compact_q))
                ):
                    tier = 1
                elif f" {folded_q}" in f" {ak}" or (len(compact_q) >= 3 and compact_q in ak_comp):
                    tier = 2
                else:
                    tier = 3
                return (tier, -int(r["song_count"]), ak)

            ranked_artists = sorted(artist_rows, key=_artist_rank)[:limit]
            pref_names = resolve_preferred_artist_names(
                conn, [str(r["artist_key"]) for r in ranked_artists]
            )
            artists_out = []
            for r in ranked_artists:
                ak = str(r["artist_key"])
                disp = pref_names.get(ak, r["display_artist"])
                artists_out.append(
                    {
                        "key": ak,
                        "artist": r["artist_raw"],
                        "display_artist": disp,
                        "artist_photo_url": cached_artist_photo_url(disp),
                        "cover_url": r["cover_url"],
                        "song_count": int(r["song_count"]),
                        "album_count": int(r["album_count"]),
                    }
                )

    return {
        "songs": matched_songs,
        "albums": albums_out,
        "artists": artists_out,
    }