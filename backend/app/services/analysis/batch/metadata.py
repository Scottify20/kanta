"""Background batch lyrics fetching, multi-source metadata search (iTunes/Deezer/MusicBrainz), preview & apply."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import logging
from pathlib import Path
import re
import time
import unicodedata
import uuid
from typing import Any, Literal, Optional, Sequence

import httpx

from app.services.media import cover_art
from app.services.catalog import service as library
from app.services.analysis.batch.registry import (
    claim_batch_task,
    clear_batch_proposals,
    spawn_thread_task,
)
from app.services.core.fsutil import atomic_write_json
from app.services.lyrics.service import (
    find_lyrics_candidate,
    lyrics_locked,
    save_lyrics_result,
    saved_lyrics_level,
)
from app.services.media.metadata import remove_title_annotations, sanitize_filename
from app.services.midi.karaoke import reconcile_song_midi_lyrics
from app.services.midi.metadata import find_song_midi_file, read_sidecar
from app.services.config.settings import find_song_directory
from app.services.media.tagging import (
    audio_files,
    embed_cover,
    get_basic_tag,
    read_display_names,
    write_tags,
)
from app.tasks import (
    TaskCancelledException,
    check_cancellation_and_update,
    clear_task_control,
    tasks_db,
)

logger = logging.getLogger("uvicorn")
METADATA_FIELDS = (
    "title",
    "artist",
    "album",
    "album_artist",
    "genre",
    "year",
    "track_number",
    "disc_number",
    "cover",
)
ALLOWED_TAG_APPLY_FIELDS = {
    "title",
    "artist",
    "album",
    "album_artist",
    "genre",
    "year",
    "track_number",
    "disc_number",
}
ITUNES_HEADERS = {"User-Agent": cover_art.USER_AGENT}
MB_HEADERS = {"User-Agent": "Kanta/1.0 (https://github.com/Scottify20/kanta)"}


# ---------------------------------------------------------------------------
# Normalization & Scoring Helpers (Diacritic + Leading-'The' Tolerant)
# ---------------------------------------------------------------------------

def _strip_diacritics(text: str) -> str:
    decomposed = unicodedata.normalize("NFKD", text or "")
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch))


def _norm(text: str) -> str:
    s = _strip_diacritics(text or "").replace("\u2019", "'").replace("`", "'")
    return re.sub(r"[^\w]+", " ", s, flags=re.UNICODE).casefold().strip()


def _norm_artist(text: str) -> str:
    s = _norm(text)
    if s.startswith("the ") and len(s) > 4:
        s = s[4:].strip()
    return s


def _filter_records_by_targets(
    records: list[dict[str, Any]],
    songs: Optional[Sequence[dict[str, str]]],
) -> list[dict[str, Any]]:
    if not songs:
        return records
    exact = {
        (str(s.get("artist") or ""), str(s.get("album") or ""), str(s.get("title") or ""))
        for s in songs
    }
    folded = {
        (a.casefold(), al.casefold(), t.casefold())
        for a, al, t in exact
    }
    out: list[dict[str, Any]] = []
    for rec in records:
        key = (str(rec.get("artist") or ""), str(rec.get("album") or ""), str(rec.get("title") or ""))
        if key in exact or (key[0].casefold(), key[1].casefold(), key[2].casefold()) in folded:
            out.append(rec)
    return out


def _score_metadata_match(
    wanted_t: str,
    wanted_a: str,
    wanted_al: str,
    duration_seconds: Optional[float],
    cand_t_raw: str,
    cand_a_raw: str,
    cand_al_raw: str,
    cand_dur: Optional[float],
) -> float:
    cand_t = _norm(cand_t_raw)
    cand_a = _norm_artist(cand_a_raw)
    cand_al = _norm(cand_al_raw)
    if not cand_t or not cand_a:
        return -1.0

    score = 0.0
    if wanted_t:
        if cand_t == wanted_t:
            score += 4.2
        elif wanted_t in cand_t or cand_t in wanted_t:
            score += 2.8
        else:
            w_set = set(wanted_t.split())
            c_set = set(cand_t.split())
            overlap = len(w_set & c_set) / max(1, len(w_set))
            if overlap < 0.45:
                return -1.0
            score += 2.2 * overlap

    if wanted_a and wanted_a != "unknown artist":
        if cand_a == wanted_a:
            score += 3.6
        elif wanted_a in cand_a or cand_a in wanted_a:
            score += 2.4
        else:
            wa_set = set(wanted_a.split())
            ca_set = set(cand_a.split())
            a_overlap = len(wa_set & ca_set) / max(1, len(wa_set))
            if a_overlap < 0.5:
                return -1.0
            score += 1.8 * a_overlap
    else:
        score += 1.5

    if wanted_al and wanted_al not in ("unknown album", "midi karaoke"):
        if cand_al == wanted_al:
            score += 1.5
        elif wanted_al in cand_al or cand_al in wanted_al:
            score += 0.8

    if duration_seconds and duration_seconds > 1 and cand_dur and cand_dur > 0:
        diff = abs(cand_dur - duration_seconds)
        if diff <= 3:
            score += 1.4
        elif diff <= 8:
            score += 0.6
        elif diff > 20:
            score -= 1.8

    return score


# ---------------------------------------------------------------------------
# Multi-Source Online Metadata Search (iTunes + Deezer + MusicBrainz)
# ---------------------------------------------------------------------------

def _search_itunes_candidates(
    artist: str,
    title: str,
    album: str,
    duration_seconds: Optional[float],
    limit: int,
) -> list[dict[str, Any]]:
    clean_title = remove_title_annotations(title)
    clean_artist = "" if _norm_artist(artist) == "unknown artist" else artist.strip()
    term = f"{clean_artist} {clean_title}".strip() or album.strip()
    if not term:
        return []

    try:
        with httpx.Client(headers=ITUNES_HEADERS, follow_redirects=True, timeout=8.0) as client:
            resp = client.get(
                "https://itunes.apple.com/search",
                params={"term": term, "entity": "song", "limit": min(12, max(6, limit))},
            )
            if resp.status_code != 200:
                return []
            results = resp.json().get("results") or []
    except (httpx.HTTPError, ValueError):
        return []

    wanted_t = _norm(clean_title)
    wanted_a = _norm_artist(clean_artist)
    wanted_al = _norm(album)
    out: list[dict[str, Any]] = []

    for idx, item in enumerate(results):
        t_name = (item.get("trackName") or "").strip()
        a_name = (item.get("artistName") or "").strip()
        al_name = (item.get("collectionName") or "").strip()
        item_dur = float(item.get("trackTimeMillis") or 0) / 1000.0
        score = _score_metadata_match(
            wanted_t, wanted_a, wanted_al, duration_seconds, t_name, a_name, al_name, item_dur
        )
        if score < 3.0:
            continue

        release = str(item.get("releaseDate") or "")
        year_match = re.match(r"(\d{4})", release)
        art_small = item.get("artworkUrl100") or item.get("artworkUrl60")
        art_hires = re.sub(r"\d+x\d+bb\.", "1200x1200bb.", art_small) if isinstance(art_small, str) else None
        art_prev = re.sub(r"\d+x\d+bb\.", "300x300bb.", art_small) if isinstance(art_small, str) else None
        alb_artist = (item.get("collectionArtistName") or "").strip() or None

        out.append({
            "id": f"itunes:{item.get('trackId') or idx}",
            "source": "iTunes",
            "title": t_name or None,
            "artist": a_name or None,
            "album": al_name or None,
            "album_artist": alb_artist,
            "genre": (item.get("primaryGenreName") or "").strip() or None,
            "year": int(year_match.group(1)) if year_match else None,
            "track_number": int(item["trackNumber"]) if item.get("trackNumber") else None,
            "disc_number": int(item["discNumber"]) if item.get("discNumber") else None,
            "duration_seconds": round(item_dur, 1) if item_dur > 0 else None,
            "cover_url": art_hires,
            "preview_cover_url": art_prev or art_hires,
            "confidence": round(min(1.0, score / 10.0), 2),
        })
    return out


def _search_deezer_candidates(
    artist: str,
    title: str,
    album: str,
    duration_seconds: Optional[float],
    limit: int,
) -> list[dict[str, Any]]:
    clean_title = remove_title_annotations(title)
    clean_artist = "" if _norm_artist(artist) == "unknown artist" else artist.strip()
    parts: list[str] = []
    if clean_artist:
        parts.append(f'artist:"{clean_artist}"')
    if clean_title:
        parts.append(f'track:"{clean_title}"')
    query = " ".join(parts).strip() or f"{clean_artist} {clean_title} {album}".strip()
    if not query:
        return []

    def _run_q(q_str: str) -> list[dict[str, Any]]:
        try:
            with httpx.Client(headers=ITUNES_HEADERS, follow_redirects=True, timeout=8.0) as client:
                resp = client.get(
                    "https://api.deezer.com/search/track",
                    params={"q": q_str, "limit": min(10, max(6, limit))},
                )
                if resp.status_code != 200:
                    return []
                return resp.json().get("data") or []
        except (httpx.HTTPError, ValueError):
            return []

    results = _run_q(query)
    if not results and clean_artist and clean_title:
        results = _run_q(f"{_strip_diacritics(clean_artist)} {_strip_diacritics(clean_title)}")

    wanted_t = _norm(clean_title)
    wanted_a = _norm_artist(clean_artist)
    wanted_al = _norm(album)
    out: list[dict[str, Any]] = []

    for idx, item in enumerate(results):
        t_name = (item.get("title") or "").strip()
        a_obj = item.get("artist") or {}
        al_obj = item.get("album") or {}
        a_name = (a_obj.get("name") or "").strip()
        al_name = (al_obj.get("title") or "").strip()
        item_dur = float(item.get("duration") or 0)
        score = _score_metadata_match(
            wanted_t, wanted_a, wanted_al, duration_seconds, t_name, a_name, al_name, item_dur
        )
        if score < 3.0:
            continue

        cover_xl = al_obj.get("cover_xl") or al_obj.get("cover_big")
        cover_prev = al_obj.get("cover_medium") or al_obj.get("cover_big") or cover_xl
        track_pos = item.get("track_position")
        disc_num = item.get("disk_number")

        out.append({
            "id": f"deezer:{item.get('id') or idx}",
            "source": "Deezer",
            "title": t_name or None,
            "artist": a_name or None,
            "album": al_name or None,
            "album_artist": None,
            "genre": None,
            "year": None,
            "track_number": int(track_pos) if isinstance(track_pos, int) and track_pos > 0 else None,
            "disc_number": int(disc_num) if isinstance(disc_num, int) and disc_num > 0 else None,
            "duration_seconds": round(item_dur, 1) if item_dur > 0 else None,
            "cover_url": cover_xl if isinstance(cover_xl, str) else None,
            "preview_cover_url": cover_prev if isinstance(cover_prev, str) else None,
            "confidence": round(min(1.0, score / 10.0), 2),
        })
    return out


def _search_musicbrainz_candidates(
    artist: str,
    title: str,
    album: str,
    duration_seconds: Optional[float],
    limit: int,
) -> list[dict[str, Any]]:
    clean_title = remove_title_annotations(title)
    clean_artist = "" if _norm_artist(artist) == "unknown artist" else artist.strip()
    q_parts: list[str] = []
    if clean_title:
        q_parts.append(f'recording:"{clean_title.replace(chr(34), "")}"')
    if clean_artist:
        q_parts.append(f'artist:"{clean_artist.replace(chr(34), "")}"')
    if not q_parts:
        return []

    try:
        with httpx.Client(headers=MB_HEADERS, follow_redirects=True, timeout=8.0) as client:
            resp = client.get(
                "https://musicbrainz.org/ws/2/recording",
                params={"query": " AND ".join(q_parts), "fmt": "json", "limit": min(8, max(5, limit))},
            )
            if resp.status_code != 200:
                return []
            recordings = resp.json().get("recordings") or []
    except (httpx.HTTPError, ValueError):
        return []

    wanted_t = _norm(clean_title)
    wanted_a = _norm_artist(clean_artist)
    wanted_al = _norm(album)
    out: list[dict[str, Any]] = []

    for idx, rec in enumerate(recordings):
        t_name = (rec.get("title") or "").strip()
        credits = rec.get("artist-credit") or []
        a_parts: list[str] = []
        for cred in credits:
            if isinstance(cred, dict):
                nm = cred.get("name") or (cred.get("artist") or {}).get("name") or ""
                if nm:
                    a_parts.append(str(nm))
                joiner = cred.get("joinphrase")
                if joiner:
                    a_parts.append(str(joiner))
        a_name = "".join(a_parts).strip()

        releases = rec.get("releases") or []
        chosen_rel: Optional[dict[str, Any]] = None
        for rel in releases:
            if not isinstance(rel, dict):
                continue
            status = str(rel.get("status") or "").lower()
            rg_type = str((rel.get("release-group") or {}).get("primary-type") or "").lower()
            if status == "official" and rg_type == "album":
                chosen_rel = rel
                break
        if chosen_rel is None and releases:
            chosen_rel = releases[0]

        al_name = (chosen_rel.get("title") or "").strip() if isinstance(chosen_rel, dict) else ""
        date_str = (
            str(chosen_rel.get("date") or "") if isinstance(chosen_rel, dict) else ""
        ) or str(rec.get("first-release-date") or "")
        year_m = re.match(r"(\d{4})", date_str)
        item_dur = float(rec.get("length") or 0) / 1000.0

        score = _score_metadata_match(
            wanted_t, wanted_a, wanted_al, duration_seconds, t_name, a_name, al_name, item_dur
        )
        if score < 3.0:
            continue

        tags = rec.get("tags") or []
        genre_str: Optional[str] = None
        if tags:
            sorted_tags = sorted(
                (t for t in tags if isinstance(t, dict) and t.get("name")),
                key=lambda t: int(t.get("count") or 0),
                reverse=True,
            )
            if sorted_tags:
                genre_str = str(sorted_tags[0]["name"]).strip().title()

        track_num: Optional[int] = None
        if isinstance(chosen_rel, dict):
            media = chosen_rel.get("media") or []
            if media and isinstance(media[0], dict):
                tracks = media[0].get("track") or []
                if tracks and isinstance(tracks[0], dict):
                    try:
                        track_num = int(tracks[0].get("number"))
                    except (TypeError, ValueError):
                        track_num = None

        out.append({
            "id": f"musicbrainz:{rec.get('id') or idx}",
            "source": "MusicBrainz",
            "title": t_name or None,
            "artist": a_name or None,
            "album": al_name or None,
            "album_artist": None,
            "genre": genre_str,
            "year": int(year_m.group(1)) if year_m else None,
            "track_number": track_num,
            "disc_number": None,
            "duration_seconds": round(item_dur, 1) if item_dur > 0 else None,
            "cover_url": None,
            "preview_cover_url": None,
            "confidence": round(min(1.0, score / 10.0), 2),
        })
    return out


def search_metadata_candidates(
    artist: str,
    title: str,
    album: str = "",
    *,
    duration_seconds: Optional[float] = None,
    sources: Optional[list[str]] = None,
    limit: int = 12,
) -> list[dict[str, Any]]:
    """Query iTunes, Deezer, and MusicBrainz concurrently and return ranked metadata candidates."""
    allowed = {s.strip().lower() for s in (sources or ["itunes", "deezer", "musicbrainz"])}
    jobs: list[tuple[str, Any]] = []
    if "itunes" in allowed:
        jobs.append(("iTunes", _search_itunes_candidates))
    if "deezer" in allowed:
        jobs.append(("Deezer", _search_deezer_candidates))
    if "musicbrainz" in allowed:
        jobs.append(("MusicBrainz", _search_musicbrainz_candidates))
    if not jobs:
        return []

    collected: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=len(jobs)) as pool:
        futures = {
            pool.submit(fn, artist, title, album, duration_seconds, limit): label
            for label, fn in jobs
        }
        for fut in as_completed(futures):
            try:
                collected.extend(fut.result())
            except Exception as exc:
                logger.debug("[MetadataSearch] Provider %s failed: %s", futures[fut], exc)

    seen: set[tuple[str, str, str, str]] = set()
    unique: list[dict[str, Any]] = []
    for item in collected:
        k = (
            str(item.get("source") or "").lower(),
            _norm(str(item.get("title") or "")),
            _norm_artist(str(item.get("artist") or "")),
            _norm(str(item.get("album") or "")),
        )
        if k in seen:
            continue
        seen.add(k)
        unique.append(item)

    def _richness(item: dict[str, Any]) -> int:
        return sum(
            1
            for f in ("album", "genre", "year", "track_number", "cover_url")
            if item.get(f) not in (None, "")
        )

    unique.sort(key=lambda item: (float(item.get("confidence") or 0.0), _richness(item)), reverse=True)
    return unique[:limit]


# ---------------------------------------------------------------------------
# Batch Lyrics Fetching (Whole Library or Targeted Selection)
# ---------------------------------------------------------------------------

async def start_batch_lyrics(
    scope: Literal["missing", "upgrade", "all"] = "upgrade",
    include_locked: bool = False,
    songs: Optional[list[dict[str, str]]] = None,
    source_scope: Literal["all", "studio", "midi"] = "all",
) -> dict[str, Any]:
    task_id = str(uuid.uuid4())
    target_label = f"{len(songs)} selected songs" if songs else "library"
    initial = {
        "task_id": task_id,
        "kind": "lyrics",
        "status": "pending",
        "progress": 0,
        "step": f"Scanning {target_label} for lyrics...",
        "cancel_requested": False,
        "created_at": time.time(),
        "total": 0,
        "processed": 0,
        "updated": 0,
        "upgraded": 0,
        "skipped": 0,
        "failed": 0,
    }
    if not claim_batch_task("lyrics", task_id, initial):
        raise ValueError("A batch lyrics task is already running.")

    spawn_thread_task(task_id, _run_batch_lyrics, scope, include_locked, songs, source_scope)
    return {"task_id": task_id, "status": "pending"}


def _run_batch_lyrics(
    task_id: str,
    scope: str,
    include_locked: bool,
    songs: Optional[list[dict[str, str]]] = None,
    source_scope: str = "all",
) -> None:
    task = tasks_db[task_id]
    updated = upgraded = skipped = failed = processed = 0
    changed_any = False
    try:
        records = _filter_records_by_targets(
            library.list_analysis_records(source_scope=source_scope),
            songs,
        )
        candidates: list[dict[str, Any]] = []
        total_records = len(records)
        for idx, rec in enumerate(records, start=1):
            if idx == 1 or idx % 250 == 0:
                check_cancellation_and_update(
                    task_id,
                    f"Scanning lyrics ({idx}/{total_records})...",
                    int((idx / total_records) * 5) if total_records else 0,
                )
            lvl = rec.get("lyrics_level") or "none"
            song_dir = Path(rec["path"])
            is_midi_only = bool(rec.get("is_midi_only"))

            if scope == "missing" and lvl != "none":
                continue
            if scope == "upgrade" and lvl == "word":
                # Allow raw MIDI-only tracks to fetch TTML/LRC for natural reflow + uncensoring.
                if is_midi_only:
                    sidecar = read_sidecar(song_dir)
                    midi_meta = sidecar.get("midi_karaoke")
                    midi_src = str(midi_meta.get("midi_lyrics_source") or "") if isinstance(midi_meta, dict) else ""
                    if midi_src not in ("", "midi_kar"):
                        continue
                else:
                    continue

            if not include_locked and lyrics_locked(song_dir / "lyrics"):
                continue
            candidates.append(rec)

        total = len(candidates)
        task["total"] = total
        if total == 0:
            task.update({
                "status": "completed",
                "progress": 100,
                "step": "All matching songs already have lyrics.",
                "result": {
                    "total": 0,
                    "processed": 0,
                    "updated": 0,
                    "upgraded": 0,
                    "skipped": 0,
                    "failed": 0,
                },
            })
            return

        for idx, rec in enumerate(candidates, start=1):
            song_dir = Path(rec["path"])
            lyrics_dir = song_dir / "lyrics"
            display_title = rec.get("display_title") or rec["title"]
            display_artist = rec.get("display_artist") or rec["artist"]
            display_album = rec.get("display_album") or rec["album"]
            before = saved_lyrics_level(lyrics_dir)

            check_cancellation_and_update(
                task_id,
                f"Fetching lyrics {idx}/{total}: {display_title}",
                int((idx - 1) * 100 / total),
            )

            try:
                # Prefer word-synced TTML first with automatic LRC fallback (strict TTML only when upgrading audio line->word).
                mode = (
                    "ttml"
                    if (scope == "upgrade" and before == "line" and not rec.get("is_midi_only"))
                    else "auto"
                )
                duration = rec.get("duration_seconds")
                cand = find_lyrics_candidate(
                    display_artist, display_album, display_title, duration, mode
                )
                if cand and cand.get("content"):
                    lyrics_dir.mkdir(parents=True, exist_ok=True)
                    is_ttml = cand.get("format") == "ttml"
                    safe_title = sanitize_filename(rec["title"])
                    saved = save_lyrics_result(
                        lyrics_dir,
                        safe_title,
                        cand["content"] if is_ttml else None,
                        None if is_ttml else cand["content"],
                    )
                    if saved:
                        if rec.get("has_midi_karaoke") or rec.get("is_midi_only"):
                            try:
                                reconcile_song_midi_lyrics(song_dir, title_dir=safe_title)
                            except Exception as exc:
                                logger.debug("[BatchLyrics] MIDI lyrics fusion skipped for %s: %s", display_title, exc)
                        after = saved_lyrics_level(lyrics_dir)
                        if before == "line" and after == "word":
                            upgraded += 1
                        else:
                            updated += 1
                        changed_any = True
                        library.invalidate(song_dir, refresh=False)
                    else:
                        skipped += 1
                else:
                    skipped += 1
            except TaskCancelledException:
                raise
            except Exception as exc:
                logger.warning("[BatchLyrics] Failed for %s: %s", display_title, exc)
                failed += 1

            processed = idx
            task.update({
                "processed": processed,
                "updated": updated,
                "upgraded": upgraded,
                "skipped": skipped,
                "failed": failed,
                "progress": int(processed * 100 / total),
            })

        task.update({
            "status": "completed",
            "progress": 100,
            "step": f"Completed: {updated} found, {upgraded} upgraded to word-sync, {skipped} skipped.",
            "result": {
                "total": total,
                "processed": processed,
                "updated": updated,
                "upgraded": upgraded,
                "skipped": skipped,
                "failed": failed,
            },
        })
    except TaskCancelledException as exc:
        task.update({"status": "cancelled", "step": "Cancelled by user.", "error": str(exc)})
    except Exception as exc:
        logger.exception("Batch lyrics task %s failed", task_id)
        task.update({"status": "failed", "step": "Error.", "error": str(exc)})
    finally:
        if changed_any:
            library.schedule_refresh()
        clear_task_control(task_id)


# ---------------------------------------------------------------------------
# Batch Metadata & Cover Art Fetch (Whole Library or Targeted Selection)
# ---------------------------------------------------------------------------

def lookup_itunes_track(
    client: httpx.Client,
    artist: str,
    title: str,
    album: str,
    duration_seconds: Optional[float],
) -> Optional[dict[str, Any]]:
    clean_title = remove_title_annotations(title)
    term = f"{artist} {clean_title}".strip()
    if not term:
        return None
    try:
        resp = client.get(
            "https://itunes.apple.com/search",
            params={"term": term, "entity": "song", "limit": 8},
            timeout=10.0,
        )
        if resp.status_code != 200:
            return None
        results = resp.json().get("results") or []
    except (httpx.HTTPError, ValueError):
        return None

    wanted_t = _norm(clean_title)
    wanted_a = _norm_artist(artist)
    wanted_al = _norm(album)
    best_score = -1.0
    best_hit: Optional[dict[str, Any]] = None

    for item in results:
        cand_t = item.get("trackName") or ""
        cand_a = item.get("artistName") or ""
        cand_al = item.get("collectionName") or ""
        item_dur = float(item.get("trackTimeMillis") or 0) / 1000.0
        score = _score_metadata_match(
            wanted_t, wanted_a, wanted_al, duration_seconds, cand_t, cand_a, cand_al, item_dur
        )
        if score > best_score:
            best_score = score
            best_hit = item

    if best_hit is None or best_score < 4.5:
        return None

    release = str(best_hit.get("releaseDate") or "")
    year_match = re.match(r"(\d{4})", release)
    art_small = best_hit.get("artworkUrl100") or best_hit.get("artworkUrl60")
    art_hires = re.sub(r"\d+x\d+bb\.", "1200x1200bb.", art_small) if isinstance(art_small, str) else None

    return {
        "title": (best_hit.get("trackName") or "").strip() or None,
        "artist": (best_hit.get("artistName") or "").strip() or None,
        "album": (best_hit.get("collectionName") or "").strip() or None,
        "album_artist": (best_hit.get("collectionArtistName") or "").strip() or None,
        "genre": (best_hit.get("primaryGenreName") or "").strip() or None,
        "year": int(year_match.group(1)) if year_match else None,
        "track_number": int(best_hit["trackNumber"]) if best_hit.get("trackNumber") else None,
        "disc_number": int(best_hit["discNumber"]) if best_hit.get("discNumber") else None,
        "cover_url": art_hires,
        "confidence": round(min(1.0, best_score / 10.0), 2),
        "source": "iTunes",
    }


def _compute_proposed_diff(
    rec: dict[str, Any],
    match: dict[str, Any],
    fields: list[str],
    conflict_policy: str,
) -> dict[str, Any]:
    current = {
        "title": rec.get("display_title") or rec["title"],
        "artist": rec.get("display_artist") or rec["artist"],
        "album": rec.get("display_album") or rec["album"],
        "album_artist": rec.get("album_artist"),
        "genre": rec.get("genre"),
        "year": rec.get("year"),
        "track_number": rec.get("track_number"),
        "disc_number": rec.get("disc_number"),
        "cover": bool(rec.get("cover_url")),
    }
    proposed: dict[str, Any] = {}
    for field in fields:
        if field == "cover":
            if match.get("cover_url") and (conflict_policy == "overwrite" or not current["cover"]):
                proposed["cover_url"] = match["cover_url"]
            continue
        new_val = match.get(field)
        if new_val is None or new_val == "":
            continue
        cur_val = current.get(field)
        is_missing = (
            cur_val is None
            or str(cur_val).strip() == ""
            or (field == "album" and str(cur_val).casefold() in ("unknown album", "midi karaoke"))
            or (field == "artist" and str(cur_val).casefold() == "unknown artist")
        )
        if conflict_policy == "missing_only" and not is_missing:
            continue
        if str(cur_val) != str(new_val):
            proposed[field] = new_val
    return proposed


def _sanitize_metadata_changes(raw_changes: dict[str, Any]) -> tuple[dict[str, Any], Optional[str]]:
    """Whitelist and coerce client-submitted metadata changes before touching audio or sidecar files."""
    tag_updates: dict[str, Any] = {}
    for key, val in raw_changes.items():
        if key not in ALLOWED_TAG_APPLY_FIELDS or val is None:
            continue
        if key in {"year", "track_number", "disc_number"}:
            try:
                num = int(val)
            except (TypeError, ValueError):
                continue
            if key == "year" and not (1000 <= num <= 9999):
                continue
            if key in {"track_number", "disc_number"} and num < 0:
                continue
            tag_updates[key] = num
        else:
            cleaned = str(val).strip()
            if cleaned:
                tag_updates[key] = cleaned[:256]

    cover_raw = raw_changes.get("cover_url")
    cover_url = cover_raw.strip() if isinstance(cover_raw, str) and cover_raw.strip() else None
    return tag_updates, cover_url


def _apply_single_metadata_change(
    song_dir: Path,
    changes: dict[str, Any],
    client: httpx.Client,
) -> bool:
    applied = False
    tag_updates, cover_url = _sanitize_metadata_changes(changes)
    files = audio_files(song_dir)

    if tag_updates:
        if files:
            reference = library.reference_audio(song_dir)
            old_title = (
                (read_display_names(reference).get("title") if reference else None)
                or song_dir.name
            ).strip()
            new_title = tag_updates.get("title")
            for f in files:
                per_file = dict(tag_updates)
                if new_title:
                    existing_title = (get_basic_tag(f, "title") or "").strip()
                    if old_title and existing_title.startswith(old_title):
                        per_file["title"] = new_title + existing_title[len(old_title):]
                try:
                    write_tags(f, per_file)
                    applied = True
                except Exception as exc:
                    logger.warning("[BatchMetadata] Could not write tags on %s: %s", f, exc)
        elif find_song_midi_file(song_dir) is not None:
            sidecar_path = song_dir / ".kanta.json"
            try:
                loaded = json.loads(sidecar_path.read_text(encoding="utf-8"))
                data = loaded if isinstance(loaded, dict) else {}
            except (FileNotFoundError, OSError, ValueError):
                data = {}
            if "artist" in tag_updates:
                data["display_artist"] = tag_updates["artist"]
            if "album" in tag_updates:
                data["display_album"] = tag_updates["album"]
            if "title" in tag_updates:
                data["display_title"] = tag_updates["title"]
            existing_tags = data.get("tags")
            merged_tags = dict(existing_tags) if isinstance(existing_tags, dict) else {}
            for k in ("album_artist", "genre", "year", "track_number", "disc_number"):
                if k in tag_updates:
                    merged_tags[k] = tag_updates[k]
            data["tags"] = merged_tags
            atomic_write_json(sidecar_path, data, indent=None)
            applied = True

    if cover_url and cover_art.is_trusted_cover_url(cover_url):
        jpeg = cover_art.download_cover_jpeg(cover_url, client=client)
        if jpeg:
            covers_dir = song_dir / "covers"
            covers_dir.mkdir(parents=True, exist_ok=True)
            for old in covers_dir.iterdir():
                if old.is_file():
                    old.unlink(missing_ok=True)
            (covers_dir / "cover.jpg").write_bytes(jpeg)
            for f in files:
                try:
                    embed_cover(f, jpeg)
                except Exception:
                    continue
            applied = True

    return applied


async def start_batch_metadata(
    *,
    fields: list[str],
    conflict_policy: Literal["missing_only", "overwrite"] = "missing_only",
    dry_run: bool = True,
    songs: Optional[list[dict[str, str]]] = None,
    source_scope: Literal["all", "studio", "midi"] = "all",
) -> dict[str, Any]:
    valid_fields = [f for f in fields if f in METADATA_FIELDS] or ["genre", "year", "cover"]
    cover_only = valid_fields == ["cover"]
    target_label = f"{len(songs)} selected songs" if songs else "library"
    task_id = str(uuid.uuid4())
    initial = {
        "task_id": task_id,
        "kind": "metadata",
        "cover_only": cover_only,
        "dry_run": dry_run,
        "status": "pending",
        "progress": 0,
        "step": (
            f"Scanning {target_label} for missing album covers..."
            if cover_only
            else f"Scanning {target_label} for metadata matches..."
        ),
        "cancel_requested": False,
        "created_at": time.time(),
        "total": 0,
        "processed": 0,
        "matched": 0,
        "applied": 0,
        "skipped": 0,
        "proposals": [],
    }
    if not claim_batch_task("metadata", task_id, initial):
        raise ValueError("A batch metadata or cover fetch task is already running.")

    spawn_thread_task(task_id, _run_batch_metadata, valid_fields, conflict_policy, dry_run, songs, source_scope)
    return {"task_id": task_id, "status": "pending"}


def _run_batch_metadata(
    task_id: str,
    fields: list[str],
    conflict_policy: str,
    dry_run: bool,
    songs: Optional[list[dict[str, str]]] = None,
    source_scope: str = "all",
) -> None:
    task = tasks_db[task_id]
    cover_only = fields == ["cover"]
    wants_cover = "cover" in fields
    matched = applied = skipped = processed = 0
    proposals: list[dict[str, Any]] = []
    changed_any = False
    made_network_call = False

    try:
        records = _filter_records_by_targets(
            library.list_analysis_records(source_scope=source_scope),
            songs,
        )
        total = len(records)
        task["total"] = total
        if total == 0:
            task.update({
                "status": "completed",
                "progress": 100,
                "step": "No matching songs found.",
                "proposals": [],
            })
            return

        with httpx.Client(headers=ITUNES_HEADERS, follow_redirects=False, timeout=10.0) as client:
            for idx, rec in enumerate(records, start=1):
                display_title = rec.get("display_title") or rec["title"]
                display_artist = rec.get("display_artist") or rec["artist"]
                display_album = rec.get("display_album") or rec["album"]
                action_label = "cover" if cover_only else "metadata"

                check_cancellation_and_update(
                    task_id,
                    f"Checking {action_label} {idx}/{total}: {display_title}",
                    int((idx - 1) * 100 / total),
                )

                if conflict_policy == "missing_only":
                    needs_any = False
                    for f in fields:
                        if f == "cover":
                            if not rec.get("cover_url"):
                                needs_any = True
                                break
                        elif f == "album":
                            if not display_album or display_album.casefold() in ("unknown album", "midi karaoke"):
                                needs_any = True
                                break
                        elif f == "artist":
                            if not display_artist or display_artist.casefold() == "unknown artist":
                                needs_any = True
                                break
                        elif not rec.get(f):
                            needs_any = True
                            break
                    if not needs_any:
                        skipped += 1
                        processed = idx
                        task.update({
                            "processed": processed,
                            "skipped": skipped,
                            "progress": int(processed * 100 / total),
                        })
                        continue

                if made_network_call and not cover_only:
                    time.sleep(0.32)
                    check_cancellation_and_update(
                        task_id,
                        f"Checking {action_label} {idx}/{total}: {display_title}",
                        int((idx - 1) * 100 / total),
                    )
                made_network_call = True

                match: Optional[dict[str, Any]] = None
                if cover_only:
                    cover_hit = cover_art.find_best_cover_candidate(
                        display_artist, display_album, display_title, min_confidence=0.55
                    )
                    if cover_hit:
                        match = {
                            "cover_url": cover_hit["url"],
                            "confidence": cover_hit["confidence"],
                            "source": cover_hit["source"],
                        }
                else:
                    match = lookup_itunes_track(
                        client, display_artist, display_title, display_album, rec.get("duration_seconds")
                    )
                    needs_cover = wants_cover and (conflict_policy == "overwrite" or not rec.get("cover_url"))
                    if needs_cover and (match is None or not match.get("cover_url")):
                        cover_hit = cover_art.find_best_cover_candidate(
                            display_artist, display_album, display_title, min_confidence=0.55
                        )
                        if cover_hit:
                            if match is None:
                                match = {
                                    "cover_url": cover_hit["url"],
                                    "confidence": cover_hit["confidence"],
                                    "source": cover_hit["source"],
                                }
                            else:
                                match["cover_url"] = cover_hit["url"]

                if not match:
                    skipped += 1
                else:
                    diff = _compute_proposed_diff(rec, match, fields, conflict_policy)
                    if not diff:
                        skipped += 1
                    else:
                        matched += 1
                        if dry_run:
                            proposals.append({
                                "artist": rec["artist"],
                                "album": rec["album"],
                                "title": rec["title"],
                                "display_title": display_title,
                                "display_artist": display_artist,
                                "display_album": display_album,
                                "current": {
                                    "title": display_title,
                                    "artist": display_artist,
                                    "album": display_album,
                                    "album_artist": rec.get("album_artist"),
                                    "genre": rec.get("genre"),
                                    "year": rec.get("year"),
                                    "track_number": rec.get("track_number"),
                                    "disc_number": rec.get("disc_number"),
                                    "has_cover": bool(rec.get("cover_url")),
                                },
                                "proposed": diff,
                                "confidence": match["confidence"],
                                "source": match["source"],
                            })
                        else:
                            song_dir = Path(rec["path"])
                            if _apply_single_metadata_change(song_dir, diff, client):
                                applied += 1
                                changed_any = True
                                library.invalidate(song_dir, refresh=False)

                processed = idx
                task.update({
                    "processed": processed,
                    "matched": matched,
                    "applied": applied,
                    "skipped": skipped,
                    "progress": int(processed * 100 / total),
                })

        task.update({
            "status": "completed",
            "progress": 100,
            "proposals": proposals,
            "step": (
                f"Preview ready: {len(proposals)} songs with updates."
                if dry_run
                else f"Completed: updated {applied} songs ({skipped} skipped)."
            ),
        })
    except TaskCancelledException as exc:
        task.update({"status": "cancelled", "step": "Cancelled by user.", "error": str(exc)})
    except Exception as exc:
        logger.exception("Batch metadata task %s failed", task_id)
        task.update({"status": "failed", "step": "Error.", "error": str(exc)})
    finally:
        if changed_any:
            library.schedule_refresh()
        clear_task_control(task_id)


def apply_selected_metadata(selections: list[dict[str, Any]]) -> dict[str, int]:
    """Apply user-checked proposals from a dry-run preview."""
    updated = 0
    failed = 0
    with httpx.Client(headers=ITUNES_HEADERS, follow_redirects=False, timeout=12.0) as client:
        for item in selections:
            artist = str(item.get("artist") or "")
            album = str(item.get("album") or "")
            title = str(item.get("title") or "")
            changes = item.get("changes")
            if not artist or not title or not isinstance(changes, dict) or not changes:
                continue
            loc = find_song_directory(artist, album, title)
            if not loc:
                failed += 1
                continue
            song_dir = loc[0]
            try:
                if _apply_single_metadata_change(song_dir, changes, client):
                    updated += 1
                    library.invalidate(song_dir, refresh=False)
            except Exception as exc:
                logger.warning("[BatchMetadata] Apply failed for %s: %s", title, exc)
                failed += 1

    if updated:
        library.schedule_refresh()
    clear_batch_proposals("metadata")
    return {"updated": updated, "failed": failed}