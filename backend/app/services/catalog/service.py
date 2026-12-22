"""Event-driven SQLite-backed library service: non-blocking cold starts, batch upserts, pagination & FTS5 search."""
from __future__ import annotations

import logging
import os
import queue as thread_queue
import threading
import time
from pathlib import Path
from typing import Any, Iterable, Iterator, Optional

from app.services.catalog import db as library_db
from app.services.catalog.maintenance import (
    cleanup_library_caches as _cleanup_library_caches,
    compute_library_stats,
)
from app.services.catalog.record import (
    ANALYSIS_FIELDS,
    MEDIA_PREFIX,
    MIDI_MEDIA_PREFIX,
    SIDECAR_NAME,
    VOCAL_RANGE_FIELDS,
    absolutize,
    absolutize_slim,
    all_indexed_roots,
    build_song_record as _build_song_record,
    compute_signature,
    get_song_vocal_profile,
    is_midi_bucket_dir,
    media_path,
    mtime_ns,
    reference_audio,
    top_level_audio,
    update_sidecar_analysis_fields,
)
from app.services.catalog.search import (
    find_matching_song_in_db,
    normalize_text,
    run_fts_search,
)
from app.services.lyrics.service import (
    get_lyrics_offset_ms,
    saved_lyrics_is_duet,
    saved_lyrics_level,
)
from app.services.config.settings import MIDI_ROOT_INDEX, find_song_directory
from app.services.core.storage import is_available

STATS_TTL_SECONDS = 30.0
ASSET_HIT_TTL = 120.0
ASSET_MISS_TTL = 15.0
_ASSETS_MAX = 1024
UPSERT_BATCH_SIZE = 250
STREAM_FETCH_BATCH = 80

logger = logging.getLogger("uvicorn")

_lock = threading.RLock()
_scan_lock = threading.Lock()
_refresh_in_flight = False
_checked_roots: set[str] = set()
_stats_cache: dict[str, Any] = {"key": None, "built_at": 0.0, "data": None}
_assets: dict[Any, tuple[float, tuple]] = {}

__all__ = [
    "ANALYSIS_FIELDS",
    "MEDIA_PREFIX",
    "MIDI_MEDIA_PREFIX",
    "SIDECAR_NAME",
    "VOCAL_RANGE_FIELDS",
    "absolutize",
    "absolutize_slim",
    "build_song_record",
    "cleanup_library_caches",
    "find_matching_song_dir",
    "get_albums_page",
    "get_artists_page",
    "get_etag",
    "get_genres_page",
    "get_group_songs",
    "get_indexed_song",
    "get_library_stats",
    "get_scan_status",
    "get_song",
    "get_song_vocal_profile",
    "get_songs_page",
    "invalidate",
    "is_scanning",
    "list_index_rows",
    "list_languages",
    "list_songs",
    "lookup",
    "normalize_text",
    "queue_assets",
    "reference_audio",
    "refresh_now",
    "rescan_now",
    "schedule_refresh",
    "search_library",
    "stream_songs",
    "top_level_audio",
    "update_sidecar_analysis_fields",
    "upsert_song_dirs_batch",
    "warm_up",
]


def build_song_record(
    song_dir: Path, root: Path, root_index: int, artist: str, album: str, title: str
) -> dict[str, Any]:
    record, _sig, _rebuilt = _build_song_record(song_dir, root, root_index, artist, album, title)
    return record


def _available_roots() -> list[tuple[int, Path, str]]:
    out: list[tuple[int, Path, str]] = []
    for idx, root in all_indexed_roots():
        if is_available(root):
            resolved = root.resolve()
            out.append((idx, resolved, str(resolved)))
    return out


def is_scanning() -> bool:
    with _lock:
        return _refresh_in_flight or _scan_lock.locked()


def get_scan_status() -> dict[str, Any]:
    roots = _ensure_roots_initialized(wait=False)
    return {
        "scanning": is_scanning(),
        "total_songs": library_db.count_songs_in_roots(roots),
        "etag": library_db.compute_catalog_etag(roots),
    }


def _safe_sorted_subdirs(directory: Path) -> list[Path]:
    """Fast os.scandir() directory enumeration avoiding redundant stat() syscalls."""
    subdirs: list[Path] = []
    try:
        with os.scandir(directory) as it:
            for entry in it:
                try:
                    if entry.is_dir(follow_symlinks=True):
                        subdirs.append(Path(entry.path))
                except OSError:
                    continue
    except OSError as exc:
        logger.warning("[Library] Could not read directory %s: %s", directory, exc)
        return []
    subdirs.sort(key=lambda p: p.name.lower())
    return subdirs


def _is_song_leaf_dir(directory: Path) -> bool:
    return (
        (directory / "midi").is_dir()
        or (directory / "stems").is_dir()
        or (directory / SIDECAR_NAME).is_file()
    )


def _iter_root_song_dirs(
    resolved_root: Path,
    root_index: int,
    cancel: Optional[threading.Event] = None,
) -> Iterator[tuple[Path, str, str, str]]:
    for d1 in _safe_sorted_subdirs(resolved_root):
        if cancel and cancel.is_set():
            return
        if (
            d1.name == "temp"
            or d1.name.startswith((".", "$"))
            or d1.name == "System Volume Information"
        ):
            continue

        bucket_candidate = root_index == MIDI_ROOT_INDEX and is_midi_bucket_dir(d1.name)
        for d2 in _safe_sorted_subdirs(d1):
            if cancel and cancel.is_set():
                return
            for d3 in _safe_sorted_subdirs(d2):
                if cancel and cancel.is_set():
                    return
                if not bucket_candidate or _is_song_leaf_dir(d3):
                    yield d3, d1.name, d2.name, d3.name
                    continue
                for d4 in _safe_sorted_subdirs(d3):
                    if cancel and cancel.is_set():
                        return
                    yield d4, d2.name, d3.name, d4.name


def _scan_root_incremental(
    root_index: int,
    resolved_root: Path,
    *,
    cancel: Optional[threading.Event] = None,
    seen_keys: Optional[set[tuple[str, str, str]]] = None,
    yield_records: bool = True,
) -> Iterator[dict[str, Any]]:
    root_str = str(resolved_root)
    sig_index = library_db.load_signature_index_for_root(resolved_root)
    live_paths: set[str] = set()
    dirty_batch: list[tuple[dict[str, Any], tuple[int, ...], str]] = []
    unchanged_paths: list[str] = []
    skipped_count = 0
    rebuilt_count = 0
    total_count = 0
    completed = True

    def _flush_unchanged() -> Iterator[dict[str, Any]]:
        if not unchanged_paths:
            return
        records_by_path = library_db.fetch_records_by_paths(unchanged_paths)
        for p in unchanged_paths:
            rec = records_by_path.get(p)
            if rec is not None:
                yield rec
        unchanged_paths.clear()

    try:
        for song_dir, artist, album, title in _iter_root_song_dirs(resolved_root, root_index, cancel):
            if cancel and cancel.is_set():
                completed = False
                break
            key = (artist, album, title)
            if seen_keys is not None:
                if key in seen_keys:
                    continue
                seen_keys.add(key)

            try:
                resolved = song_dir.resolve()
                if not resolved.is_relative_to(resolved_root):
                    continue
                path_str = str(resolved)
                cached_sig = sig_index.get(path_str)
                if cached_sig is not None:
                    ref = reference_audio(resolved)
                    cur_sig = compute_signature(resolved, ref)
                    if cached_sig == (cur_sig, root_index, artist, album, title):
                        live_paths.add(path_str)
                        total_count += 1
                        if yield_records:
                            unchanged_paths.append(path_str)
                            if len(unchanged_paths) >= STREAM_FETCH_BATCH:
                                yield from _flush_unchanged()
                        continue

                record, sig, rebuilt = _build_song_record(
                    resolved,
                    resolved_root,
                    root_index,
                    artist,
                    album,
                    title,
                )
            except Exception as exc:
                skipped_count += 1
                logger.warning("[Library] Skipping song %s: %s", song_dir, exc)
                continue

            live_paths.add(path_str)
            total_count += 1
            if rebuilt:
                rebuilt_count += 1
                dirty_batch.append((record, sig, root_str))
                if len(dirty_batch) >= UPSERT_BATCH_SIZE:
                    library_db.upsert_records_batch(dirty_batch)
                    dirty_batch.clear()
            if yield_records:
                yield from _flush_unchanged()
                yield record

        if yield_records:
            yield from _flush_unchanged()

        if dirty_batch:
            library_db.upsert_records_batch(dirty_batch)
            dirty_batch.clear()

        if completed and not (cancel and cancel.is_set()):
            pruned = library_db.prune_root_missing(resolved_root, live_paths)
            library_db.set_meta(f"scanned_root:{root_str}", str(round(time.time(), 3)))
            with _lock:
                _checked_roots.add(root_str)
                _stats_cache["data"] = None
            logger.info(
                "[Library] Indexed %d songs from %s (%d updated, %d pruned, %d skipped)",
                total_count,
                resolved_root,
                rebuilt_count,
                pruned,
                skipped_count,
            )
    finally:
        library_db.shrink_thread_conn()


def _ensure_roots_initialized(*, wait: bool = False) -> list[str]:
    roots = _available_roots()
    unindexed: list[tuple[int, Path, str]] = []
    with _lock:
        for idx, resolved, r_str in roots:
            if r_str in _checked_roots:
                continue
            if library_db.get_meta(f"scanned_root:{r_str}") is not None:
                _checked_roots.add(r_str)
            else:
                unindexed.append((idx, resolved, r_str))

    if unindexed:
        if not wait:
            schedule_refresh(force=False)
        else:
            with _scan_lock:
                seen_keys: set[tuple[str, str, str]] = set()
                for idx, resolved, r_str in unindexed:
                    if library_db.get_meta(f"scanned_root:{r_str}") is not None:
                        with _lock:
                            _checked_roots.add(r_str)
                        continue
                    for _ in _scan_root_incremental(
                        idx, resolved, seen_keys=seen_keys, yield_records=False
                    ):
                        pass

    return [r_str for _idx, _p, r_str in roots]


def _resolve_song_location_from_path(song_dir: Path) -> Optional[tuple[int, Path, str, str, str]]:
    resolved = song_dir.resolve()
    for idx, root in all_indexed_roots():
        resolved_root = root.resolve()
        if not resolved.is_relative_to(resolved_root):
            continue
        rel = resolved.relative_to(resolved_root).parts
        if len(rel) == 3:
            return idx, resolved_root, rel[0], rel[1], rel[2]
        if idx == MIDI_ROOT_INDEX and len(rel) == 4 and is_midi_bucket_dir(rel[0]):
            return idx, resolved_root, rel[1], rel[2], rel[3]
    return None


def upsert_song_dirs_batch(song_dirs: Iterable[Path]) -> int:
    """Batch-index many song folders into kanta.db in minimal WAL transactions."""
    roots_cache = [(idx, root.resolve()) for idx, root in all_indexed_roots()]
    batch: list[tuple[dict[str, Any], tuple[int, ...], str]] = []
    total_written = 0
    deleted_any = False

    for raw_dir in song_dirs:
        resolved = Path(raw_dir).resolve()
        if not resolved.is_dir():
            library_db.delete_song_path(resolved)
            deleted_any = True
            continue

        matched: Optional[tuple[int, Path, str, str, str]] = None
        for idx, resolved_root in roots_cache:
            if not resolved.is_relative_to(resolved_root):
                continue
            rel = resolved.relative_to(resolved_root).parts
            if len(rel) == 3:
                matched = (idx, resolved_root, rel[0], rel[1], rel[2])
                break
            if idx == MIDI_ROOT_INDEX and len(rel) == 4 and is_midi_bucket_dir(rel[0]):
                matched = (idx, resolved_root, rel[1], rel[2], rel[3])
                break
        if matched is None:
            continue

        idx, resolved_root, artist, album, title = matched
        try:
            record, sig, _ = _build_song_record(resolved, resolved_root, idx, artist, album, title)
            batch.append((record, sig, str(resolved_root)))
            if len(batch) >= UPSERT_BATCH_SIZE:
                library_db.upsert_records_batch(batch)
                total_written += len(batch)
                batch.clear()
        except Exception as exc:
            logger.warning("[Library] Could not batch-upsert song %s: %s", resolved, exc)

    if batch:
        library_db.upsert_records_batch(batch)
        total_written += len(batch)
        batch.clear()

    if total_written > 0 or deleted_any:
        with _lock:
            _stats_cache["data"] = None
            _assets.clear()
    return total_written


def invalidate(song_dir: Optional[Path] = None, *, refresh: bool = True) -> None:
    with _lock:
        _stats_cache["data"] = None
        _assets.clear()

    if song_dir is not None:
        resolved = Path(song_dir).resolve()
        if not resolved.is_dir():
            library_db.delete_song_path(resolved)
            return
        parsed = _resolve_song_location_from_path(resolved)
        if parsed is None:
            return
        idx, resolved_root, artist, album, title = parsed
        try:
            record, sig, _ = _build_song_record(resolved, resolved_root, idx, artist, album, title)
            library_db.upsert_record(record, sig, resolved_root)
        except Exception as exc:
            logger.warning("[Library] Could not upsert song %s: %s", resolved, exc)
        return

    with _lock:
        _checked_roots.clear()
    if refresh:
        schedule_refresh(force=False)


def schedule_refresh(*, force: bool = False) -> None:
    global _refresh_in_flight
    with _lock:
        if _refresh_in_flight:
            return
        _refresh_in_flight = True

    def _run() -> None:
        global _refresh_in_flight
        try:
            library_db.rebuild_facets_if_delimiters_changed()
            if force:
                rescan_now()
            else:
                _ensure_roots_initialized(wait=True)
        except Exception as exc:
            logger.warning("Background library refresh failed: %s", exc)
        finally:
            library_db.close_thread_conn()
            with _lock:
                _refresh_in_flight = False

    threading.Thread(target=_run, name="library-refresh", daemon=True).start()


def warm_up() -> None:
    schedule_refresh(force=False)


def rescan_now() -> int:
    """Incrementally rescan all roots into kanta.db without keeping full record dicts in RAM."""
    with _scan_lock:
        seen_keys: set[tuple[str, str, str]] = set()
        roots = _available_roots()
        for idx, resolved, _r_str in roots:
            for _ in _scan_root_incremental(
                idx, resolved, seen_keys=seen_keys, yield_records=False
            ):
                pass
        library_db.rebuild_facets_if_delimiters_changed()
        with _lock:
            _stats_cache["data"] = None
            _assets.clear()
        return library_db.count_songs_in_roots([r_str for _idx, _p, r_str in roots])


def refresh_now() -> list[dict[str, Any]]:
    rescan_now()
    return list_songs("")


def get_etag() -> str:
    roots = _ensure_roots_initialized(wait=False)
    return f'"{library_db.compute_catalog_etag(roots)}"'


def list_songs(base_url: str) -> list[dict[str, Any]]:
    roots = _ensure_roots_initialized(wait=False)
    records = library_db.list_all_records(roots)
    if not base_url:
        return records
    return [absolutize(r, base_url) for r in records]


def list_index_rows() -> list[dict[str, Any]]:
    """Fast column-only catalog projection (no JSON parsing) for matching, promotion & exports."""
    roots = _ensure_roots_initialized(wait=False)
    return library_db.list_index_rows(roots)


def list_analysis_records(source_scope: str = "all") -> list[dict[str, Any]]:
    """Fast column-only projection (no JSON parsing) for batch analysis, lyrics & metadata scans."""
    roots = _ensure_roots_initialized(wait=False)
    return library_db.list_analysis_rows(roots, source_scope=source_scope)


def list_languages() -> list[dict[str, Any]]:
    """Return distinct non-empty catalog languages ordered by song count DESC."""
    roots = _ensure_roots_initialized(wait=False)
    return library_db.list_languages(roots)


def stream_songs(
    base_url: str,
    batch_size: int = 80,
    cancel: Optional[threading.Event] = None,
    force_refresh: bool = False,
):
    base = base_url.rstrip("/")
    if not force_refresh:
        roots = _ensure_roots_initialized(wait=False)
        for chunk in library_db.iter_records_chunked(roots, chunk_size=max(40, batch_size * 2)):
            if cancel and cancel.is_set():
                return
            yield [absolutize(r, base) for r in chunk]
        return

    q: thread_queue.Queue[Optional[list[dict[str, Any]]]] = thread_queue.Queue(maxsize=4)
    stop_event = cancel or threading.Event()

    def _enqueue(item: Optional[list[dict[str, Any]]]) -> bool:
        while not stop_event.is_set():
            try:
                q.put(item, timeout=0.25)
                return True
            except thread_queue.Full:
                continue
        return False

    def _producer() -> None:
        batch: list[dict[str, Any]] = []
        try:
            with _scan_lock:
                seen_keys: set[tuple[str, str, str]] = set()
                for idx, resolved, _r_str in _available_roots():
                    if stop_event.is_set():
                        break
                    for record in _scan_root_incremental(
                        idx, resolved, cancel=stop_event, seen_keys=seen_keys
                    ):
                        batch.append(absolutize(record, base))
                        if len(batch) >= batch_size:
                            if not _enqueue(batch):
                                return
                            batch = []
                if batch and not stop_event.is_set():
                    _enqueue(batch)
            if stop_event.is_set():
                return
            library_db.rebuild_facets_if_delimiters_changed()
        finally:
            library_db.close_thread_conn()
            try:
                q.put_nowait(None)
            except thread_queue.Full:
                try:
                    q.get_nowait()
                    q.put_nowait(None)
                except thread_queue.Empty:
                    pass

    threading.Thread(target=_producer, name="library-rescan-stream", daemon=True).start()
    try:
        while True:
            item = q.get()
            if item is None:
                return
            if stop_event.is_set():
                continue
            yield item
    finally:
        stop_event.set()


def get_indexed_song(
    artist: str, album: str, title: str, base_url: str
) -> Optional[dict[str, Any]]:
    """Fast O(1) SQLite manifest read after upsert_song_dirs_batch()."""
    record = library_db.find_record_by_key(artist, album, title)
    return absolutize(record, base_url) if record is not None else None


def get_song(artist: str, album: str, title: str, base_url: str) -> Optional[dict[str, Any]]:
    location = find_song_directory(artist, album, title)
    if location is None:
        return None
    song_dir, root, root_index = location
    resolved = song_dir.resolve()
    resolved_root = root.resolve()

    existing = library_db.find_record_by_key(artist, album, title)
    record, sig, _rebuilt = _build_song_record(
        resolved,
        resolved_root,
        root_index,
        artist,
        album,
        title,
    )
    if existing is None or existing != record:
        library_db.upsert_record(record, sig, resolved_root)
        with _lock:
            _stats_cache["data"] = None
    return absolutize(record, base_url)


def lookup(artist: str, album: str, title: str) -> Optional[dict[str, Any]]:
    roots = _ensure_roots_initialized(wait=False)
    return library_db.find_record_by_key(artist, album, title, roots)


def find_matching_song_dir(
    artist: str,
    title: str,
    *,
    prefer_audio: bool = True,
    studio_only: bool = False,
    pair_candidates: Optional[list[tuple[str, str]]] = None,
) -> Optional[tuple[Path, dict[str, Any]]]:
    roots = _ensure_roots_initialized(wait=False)
    return find_matching_song_in_db(
        roots,
        artist,
        title,
        prefer_audio=prefer_audio,
        studio_only=studio_only,
        pair_candidates=pair_candidates,
    )


def get_songs_page(
    base_url: str,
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
) -> dict[str, Any]:
    roots = _ensure_roots_initialized(wait=False)
    records, total = library_db.query_songs_page(
        roots,
        offset=offset,
        limit=limit,
        sort=sort,
        lyrics_filter=lyrics_filter,
        source_filter=source_filter,
        language=language,
        query=query,
        singer_min_hz=singer_min_hz,
        singer_max_hz=singer_max_hz,
        singer_tessitura_max_hz=singer_tessitura_max_hz,
        natural_fit_only=natural_fit_only,
    )
    return {
        "items": [absolutize_slim(r, base_url) for r in records],
        "total": total,
        "offset": offset,
        "limit": limit,
        "etag": library_db.compute_catalog_etag(roots),
        "scanning": is_scanning(),
    }


def get_albums_page(
    base_url: str,
    *,
    offset: int = 0,
    limit: int = 100,
    sort: str = "az",
    query: str = "",
) -> dict[str, Any]:
    roots = _ensure_roots_initialized(wait=False)
    base = base_url.rstrip("/")
    items, total = library_db.query_albums_page(
        roots, offset=offset, limit=limit, sort=sort, query=query
    )
    return {
        "items": [
            {**item, "cover_url": base + item["cover_url"] if item.get("cover_url") else None}
            for item in items
        ],
        "total": total,
        "offset": offset,
        "limit": limit,
        "scanning": is_scanning(),
    }


def get_artists_page(
    base_url: str,
    *,
    offset: int = 0,
    limit: int = 100,
    sort: str = "az",
    query: str = "",
) -> dict[str, Any]:
    roots = _ensure_roots_initialized(wait=False)
    base = base_url.rstrip("/")
    items, total = library_db.query_artists_page(
        roots, offset=offset, limit=limit, sort=sort, query=query
    )
    return {
        "items": [
            {
                **item,
                "cover_url": base + item["cover_url"] if item.get("cover_url") else None,
                "artist_photo_url": (
                    base + item["artist_photo_url"] if item.get("artist_photo_url") else None
                ),
            }
            for item in items
        ],
        "total": total,
        "offset": offset,
        "limit": limit,
        "scanning": is_scanning(),
    }


def get_genres_page(
    base_url: str,
    *,
    offset: int = 0,
    limit: int = 100,
    sort: str = "az",
    query: str = "",
) -> dict[str, Any]:
    roots = _ensure_roots_initialized(wait=False)
    base = base_url.rstrip("/")
    items, total = library_db.query_genres_page(
        roots, offset=offset, limit=limit, sort=sort, query=query
    )
    return {
        "items": [
            {
                **item,
                "cover_urls": [base + c for c in (item.get("cover_urls") or []) if c],
            }
            for item in items
        ],
        "total": total,
        "offset": offset,
        "limit": limit,
        "scanning": is_scanning(),
    }


def get_group_songs(base_url: str, *, kind: str, key: str) -> list[dict[str, Any]]:
    roots = _ensure_roots_initialized(wait=False)
    records = library_db.query_group_songs(roots, kind, key)
    return [absolutize_slim(r, base_url) for r in records]


def get_library_stats() -> dict[str, Any]:
    roots = _ensure_roots_initialized(wait=False)
    etag = library_db.compute_catalog_etag(roots)
    cache_key = (etag, tuple(roots))
    with _lock:
        if (
            _stats_cache["data"] is not None
            and _stats_cache["key"] == cache_key
            and (time.monotonic() - _stats_cache["built_at"]) < STATS_TTL_SECONDS
        ):
            return _stats_cache["data"]

    result = compute_library_stats()
    with _lock:
        _stats_cache.update(key=cache_key, built_at=time.monotonic(), data=result)
    return result


def cleanup_library_caches(
    *,
    clear_work_dirs: bool = True,
    clear_image_cache: bool = True,
) -> dict[str, Any]:
    result = _cleanup_library_caches(
        clear_work_dirs=clear_work_dirs,
        clear_image_cache=clear_image_cache,
    )
    with _lock:
        _stats_cache["data"] = None
    return result


def _set_cached_asset(
    key: tuple[Optional[str], str, str, str],
    expires_at: float,
    value: tuple[str, int, Optional[str], bool],
    now: float,
) -> None:
    with _lock:
        if len(_assets) >= _ASSETS_MAX:
            expired = [k for k, (exp, _val) in _assets.items() if exp <= now]
            for k in expired:
                _assets.pop(k, None)
            if len(_assets) >= _ASSETS_MAX:
                _assets.pop(next(iter(_assets)), None)
        _assets[key] = (expires_at, value)


def queue_assets(
    artist: str, album: str, title: str, output_dir: Optional[str]
) -> tuple[str, int, Optional[str], bool]:
    key = (output_dir, artist, album, title)
    now = time.monotonic()
    with _lock:
        hit = _assets.get(key)
        if hit and hit[0] > now:
            return hit[1]

    indexed = library_db.find_record_by_key(artist, album, title)
    if indexed is not None:
        value = (
            indexed.get("lyrics_level", "none"),
            indexed.get("lyrics_offset_ms", 0),
            indexed.get("cover_url"),
            bool(indexed.get("is_duet", False)),
        )
        _set_cached_asset(key, now + ASSET_HIT_TTL, value, now)
        return value

    all_roots = all_indexed_roots()
    song_dir: Optional[Path] = None
    matched_root: Optional[Path] = None
    root_index: Optional[int] = None
    if output_dir:
        song_dir = Path(output_dir).resolve()
        for idx, root in all_roots:
            if song_dir.is_relative_to(root):
                root_index = idx
                matched_root = root
                break
    else:
        location = find_song_directory(artist, album, title)
        if location:
            song_dir, matched_root, root_index = location

    value = ("none", 0, None, False)
    ttl = ASSET_MISS_TTL
    if song_dir is not None and matched_root is not None and root_index is not None and song_dir.is_dir():
        lyrics_dir = song_dir / "lyrics"
        cover = song_dir / "covers" / "cover.jpg"
        cover_url = None
        if cover.is_file():
            cover_url = f"{media_path(root_index, matched_root, cover)}?v={mtime_ns(cover) // 1_000_000_000}"
        value = (
            saved_lyrics_level(lyrics_dir),
            get_lyrics_offset_ms(lyrics_dir),
            cover_url,
            saved_lyrics_is_duet(lyrics_dir),
        )
        ttl = ASSET_HIT_TTL
    _set_cached_asset(key, now + ttl, value, now)
    return value


def search_library(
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
    roots = _ensure_roots_initialized(wait=False)
    return run_fts_search(
        roots,
        query,
        limit,
        base_url,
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