"""Background batch lyrics fetching and iTunes/cover metadata lookup, preview & selective apply."""
from __future__ import annotations

import json
import logging
from pathlib import Path
import re
import time
import uuid
from typing import Any, Literal, Optional

import httpx

from app.services import cover_art, library
from app.services.batch_registry import (
    claim_batch_task,
    clear_batch_proposals,
    spawn_thread_task,
)
from app.services.fsutil import atomic_write_json
from app.services.lyrics import (
    find_lyrics_candidate,
    lyrics_locked,
    save_lyrics_result,
    saved_lyrics_level,
)
from app.services.metadata import remove_title_annotations, sanitize_filename
from app.services.midi_metadata import find_song_midi_file
from app.services.settings import find_song_directory
from app.services.tagging import audio_files, embed_cover, read_display_names, write_tags
from app.tasks import (
    TaskCancelledException,
    check_cancellation_and_update,
    clear_task_control,
    tasks_db,
)

logger = logging.getLogger("uvicorn")
METADATA_FIELDS = ("title", "artist", "album", "genre", "year", "track_number", "disc_number", "cover")
ALLOWED_TAG_APPLY_FIELDS = {"title", "artist", "album", "genre", "year", "track_number", "disc_number"}
ITUNES_HEADERS = {"User-Agent": cover_art.USER_AGENT}


# ---------------------------------------------------------------------------
# Batch Lyrics Fetching
# ---------------------------------------------------------------------------

async def start_batch_lyrics(
    scope: Literal["missing", "upgrade", "all"] = "upgrade",
    include_locked: bool = False,
) -> dict[str, Any]:
    task_id = str(uuid.uuid4())
    initial = {
        "task_id": task_id,
        "kind": "lyrics",
        "status": "pending",
        "progress": 0,
        "step": "Scanning library for lyrics...",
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

    spawn_thread_task(task_id, _run_batch_lyrics, scope, include_locked)
    return {"task_id": task_id, "status": "pending"}


def _run_batch_lyrics(task_id: str, scope: str, include_locked: bool) -> None:
    task = tasks_db[task_id]
    updated = upgraded = skipped = failed = processed = 0
    changed_any = False
    try:
        records = library.list_songs("")
        candidates: list[dict[str, Any]] = []
        for rec in records:
            lvl = rec.get("lyrics_level") or "none"
            if scope == "missing" and lvl != "none":
                continue
            if scope == "upgrade" and lvl == "word":
                continue
            song_dir = Path(rec["path"])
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
                mode = "ttml" if (scope == "upgrade" and before == "line") else "auto"
                duration = rec.get("duration_seconds")
                cand = find_lyrics_candidate(
                    display_artist, display_album, display_title, duration, mode
                )
                if cand and cand.get("content"):
                    lyrics_dir.mkdir(parents=True, exist_ok=True)
                    is_ttml = cand.get("format") == "ttml"
                    saved = save_lyrics_result(
                        lyrics_dir,
                        sanitize_filename(rec["title"]),
                        cand["content"] if is_ttml else None,
                        None if is_ttml else cand["content"],
                    )
                    if saved:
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
# Batch Metadata & Cover Art Fetch (Preview & Selective Apply — Audio + MIDI-only)
# ---------------------------------------------------------------------------

def _norm(text: str) -> str:
    return re.sub(r"[^\w]+", " ", text or "", flags=re.UNICODE).casefold().strip()


def _lookup_itunes_track(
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
    wanted_a = _norm(artist)
    wanted_al = _norm(album)
    best_score = -1.0
    best_hit: Optional[dict[str, Any]] = None

    for item in results:
        cand_t = _norm(item.get("trackName") or "")
        cand_a = _norm(item.get("artistName") or "")
        cand_al = _norm(item.get("collectionName") or "")
        if not cand_t or not cand_a:
            continue

        score = 0.0
        if cand_t == wanted_t:
            score += 4.0
        elif wanted_t in cand_t or cand_t in wanted_t:
            score += 2.5
        else:
            w_set = set(wanted_t.split())
            c_set = set(cand_t.split())
            overlap = len(w_set & c_set) / max(1, len(w_set))
            if overlap < 0.6:
                continue
            score += 2.0 * overlap

        if cand_a == wanted_a:
            score += 3.5
        elif wanted_a in cand_a or cand_a in wanted_a:
            score += 2.2
        else:
            continue

        if wanted_al and wanted_al not in ("unknown album", "midi karaoke"):
            if cand_al == wanted_al:
                score += 1.5
            elif wanted_al in cand_al or cand_al in wanted_al:
                score += 0.8

        item_dur = float(item.get("trackTimeMillis") or 0) / 1000.0
        if duration_seconds and duration_seconds > 1 and item_dur > 0:
            diff = abs(item_dur - duration_seconds)
            if diff <= 3:
                score += 1.5
            elif diff <= 8:
                score += 0.6
            elif diff > 15:
                score -= 2.5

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
                    existing_title = (read_display_names(f).get("title") or "").strip()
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
            for k in ("genre", "year", "track_number", "disc_number"):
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
) -> dict[str, Any]:
    valid_fields = [f for f in fields if f in METADATA_FIELDS] or ["genre", "year", "cover"]
    cover_only = valid_fields == ["cover"]
    task_id = str(uuid.uuid4())
    initial = {
        "task_id": task_id,
        "kind": "metadata",
        "cover_only": cover_only,
        "dry_run": dry_run,
        "status": "pending",
        "progress": 0,
        "step": (
            "Scanning library for missing album covers..."
            if cover_only
            else "Scanning library for metadata matches..."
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

    spawn_thread_task(task_id, _run_batch_metadata, valid_fields, conflict_policy, dry_run)
    return {"task_id": task_id, "status": "pending"}


def _run_batch_metadata(
    task_id: str,
    fields: list[str],
    conflict_policy: str,
    dry_run: bool,
) -> None:
    task = tasks_db[task_id]
    cover_only = fields == ["cover"]
    wants_cover = "cover" in fields
    matched = applied = skipped = processed = 0
    proposals: list[dict[str, Any]] = []
    changed_any = False
    made_network_call = False

    try:
        records = library.list_songs("")
        total = len(records)
        task["total"] = total
        if total == 0:
            task.update({
                "status": "completed",
                "progress": 100,
                "step": "No songs found in library.",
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
                    match = _lookup_itunes_track(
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