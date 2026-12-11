"""SQLite FTS5 catalog search and O(log N) normalized/swapped Artist+Title song matching."""
from __future__ import annotations

from pathlib import Path
import re
import unicodedata
from typing import Any, Optional

from app.services.catalog import db as library_db
from app.services.catalog.record import absolutize_slim
from app.services.midi.metadata import artist_match_variants, norm_match_key


def normalize_text(value: str) -> str:
    decomposed = unicodedata.normalize("NFKD", value or "")
    stripped = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return re.sub(r"\s+", " ", stripped.casefold()).strip()


def run_fts_search(
    available_roots: list[str],
    query: str,
    limit: int,
    base_url: str,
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
) -> dict[str, list]:
    """Query SQLite FTS5 across songs, albums, and artists with server-side filters and absolutized URLs."""
    base = base_url.rstrip("/")
    raw = library_db.search_fts(
        available_roots,
        query,
        limit,
        kind=kind,
        source_filter=source_filter,
        word_sync_only=word_sync_only,
        duets_only=duets_only,
        natural_fit_only=natural_fit_only,
        language=language,
        singer_min_hz=singer_min_hz,
        singer_max_hz=singer_max_hz,
        singer_tessitura_max_hz=singer_tessitura_max_hz,
    )

    def _with_cover(entry: dict[str, Any]) -> dict[str, Any]:
        out = {
            **entry,
            "cover_url": base + entry["cover_url"] if entry.get("cover_url") else None,
        }
        if "artist_photo_url" in entry:
            out["artist_photo_url"] = (
                base + entry["artist_photo_url"] if entry.get("artist_photo_url") else None
            )
        return out

    return {
        "songs": [absolutize_slim(r, base) for r in raw["songs"]],
        "albums": [_with_cover(a) for a in raw["albums"]],
        "artists": [_with_cover(a) for a in raw["artists"]],
    }


def match_song_in_records(
    records: list[dict[str, Any]],
    artist: str,
    title: str,
    *,
    prefer_audio: bool = True,
    studio_only: bool = False,
    pair_candidates: Optional[list[tuple[str, str]]] = None,
) -> Optional[tuple[Path, dict[str, Any]]]:
    """
    Find an existing library song matching normalized Artist + Title, automatically handling
    swapped (Artist, Title) <-> (Title, Artist), 'Last, First', leading 'The', and 'feat.'.
    """
    candidate_pairs: list[tuple[str, str]] = []
    seen_pairs: set[tuple[str, str]] = set()

    def _add(a_raw: str, t_raw: str) -> None:
        a = (a_raw or "").strip()
        t = (t_raw or "").strip()
        if not t:
            return
        for pair in ((a, t), (t, a)) if a else ((a, t),):
            key = (pair[0].casefold(), pair[1].casefold())
            if key not in seen_pairs:
                seen_pairs.add(key)
                candidate_pairs.append(pair)

    if pair_candidates:
        for pa, pt in pair_candidates:
            _add(pa, pt)
    _add(artist, title)

    prepared_queries: list[tuple[str, set[str], set[str]]] = []
    for ca, ct in candidate_pairs:
        nt = norm_match_key(ct)
        exact_a, prim_a = artist_match_variants(ca)
        if nt and (exact_a or prim_a):
            prepared_queries.append((nt, exact_a, prim_a))

    if not prepared_queries:
        return None

    matches: list[tuple[int, int, dict[str, Any]]] = []
    for rec in records:
        if studio_only and rec.get("is_midi_only"):
            continue
        rec_titles = {
            norm_match_key(rec.get("display_title") or ""),
            norm_match_key(rec.get("title") or ""),
        }
        rec_titles.discard("")
        if not rec_titles:
            continue

        rec_exact_a, rec_prim_a = artist_match_variants(rec.get("display_artist") or "")
        e2, p2 = artist_match_variants(rec.get("artist") or "")
        rec_exact_a |= e2
        rec_prim_a |= p2
        rec_all_a = rec_exact_a | rec_prim_a
        if not rec_all_a:
            continue

        best_tier = 0
        for want_t, want_exact_a, want_prim_a in prepared_queries:
            if want_t not in rec_titles:
                continue
            if want_exact_a & rec_exact_a:
                best_tier = 2
                break
            if (want_exact_a | want_prim_a) & rec_all_a:
                best_tier = max(best_tier, 1)

        if best_tier > 0:
            audio_rank = 0 if (prefer_audio and not rec.get("is_midi_only")) else 1
            matches.append((-best_tier, audio_rank, rec))

    if not matches:
        return None
    matches.sort(key=lambda item: (item[0], item[1]))
    chosen = matches[0][2]
    song_path = Path(chosen["path"])
    return (song_path, chosen) if song_path.is_dir() else None


def find_matching_song_in_db(
    available_roots: list[str],
    artist: str,
    title: str,
    *,
    prefer_audio: bool = True,
    studio_only: bool = False,
    pair_candidates: Optional[list[tuple[str, str]]] = None,
) -> Optional[tuple[Path, dict[str, Any]]]:
    """
    Fast SQLite + FTS5 candidate lookup followed by exact normalized/swapped verification.
    Scales to 100,000+ songs in milliseconds without loading the catalog into RAM.
    """
    if not available_roots:
        return None

    raw_pairs: list[tuple[str, str]] = []
    if pair_candidates:
        raw_pairs.extend(pair_candidates)
    if title or artist:
        raw_pairs.append((artist, title))
        if artist and title:
            raw_pairs.append((title, artist))

    norm_titles: set[str] = set()
    fts_queries: list[str] = []
    seen_fts: set[str] = set()

    for a_raw, t_raw in raw_pairs:
        nt = normalize_text(t_raw)
        if nt:
            norm_titles.add(nt)
        if nt and len(nt) >= 3 and nt not in seen_fts and len(fts_queries) < 6:
            seen_fts.add(nt)
            fts_queries.append(nt)
        na = normalize_text(a_raw)
        if na and nt:
            combo = f"{na} {nt}"
            if combo not in seen_fts and len(fts_queries) < 8:
                seen_fts.add(combo)
                fts_queries.append(combo)

    candidates_by_path: dict[str, dict[str, Any]] = {}
    for rec in library_db.find_candidates_by_norm_titles(
        norm_titles, available_roots, studio_only=studio_only
    ):
        candidates_by_path[str(rec["path"])] = rec

    for fq in fts_queries:
        hits = library_db.search_fts(available_roots, fq, limit=25)
        for rec in hits["songs"]:
            if studio_only and rec.get("is_midi_only"):
                continue
            candidates_by_path.setdefault(str(rec["path"]), rec)

    if not candidates_by_path:
        return None

    return match_song_in_records(
        list(candidates_by_path.values()),
        artist,
        title,
        prefer_audio=prefer_audio,
        studio_only=studio_only,
        pair_candidates=pair_candidates,
    )