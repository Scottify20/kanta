"""Multi-core MIDI/KAR archive scanner (.zip/.rar/.7z/.tar.*), SQLite parse cache, parallel aligner & importer."""
from __future__ import annotations

import atexit
from collections import Counter
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor, as_completed
import hashlib
import io
import logging
import multiprocessing
import os
from pathlib import Path
import shutil
import tempfile
import threading
import time
import uuid
import zipfile
from typing import Any, Iterator, Literal, Optional

from app.services.catalog import service as library
from app.services.catalog import db as library_db
from app.services.core.archive_extract import (
    extract_archive_to_dir,
    is_archive_filename,
    is_zip_filename,
)
from app.services.analysis.batch.registry import claim_batch_task, spawn_thread_task
from app.services.midi.align import load_song_lyric_lines, verify_midi_lyrics_against_song
from app.services.midi.karaoke import (
    extract_saved_melody_streams,
    find_song_midi_file,
    ingest_midi_karaoke_file,
)
from app.services.midi.metadata import (
    MIDI_SUFFIXES,
    artist_match_variants,
    extract_filename_pair_candidates,
    extract_lyric_shingles,
    extract_parsed_pair_candidates,
    norm_match_key,
    orient_artist_title_pair,
    read_sidecar,
)
from app.services.midi.parser import parse_midi_karaoke
from app.services.config.settings import get_midi_library_dir
from app.services.core.storage import ensure_output_root_available
from app.tasks import (
    TaskCancelledException,
    check_cancellation_and_update,
    clear_task_control,
    tasks_db,
)

logger = logging.getLogger("uvicorn")
MIDI_PREVIEW_CACHE_TTL_SECONDS = 1800.0
PARSE_CHUNK_SIZE = 160
CACHE_FLUSH_SIZE = 500
STANDALONE_UPSERT_BATCH_SIZE = 500

_VERDICT_RANK = {"MELODY": 3, "POSSIBLE": 2, "NO_MELODY": 1, "ERROR": 0}
_MATCH_RANK = {"exact": 4, "primary_artist": 3, "title_verified": 2, "lyric_shingle": 1, "": 0}

_preview_lock = threading.Lock()
_midi_preview_cache: Optional[dict[str, Any]] = None

ArchiveLocator = tuple[str, str, tuple[str, ...]]


def _cleanup_staging_dirs(dirs: list[Path]) -> None:
    for d in dirs:
        try:
            shutil.rmtree(d, ignore_errors=True)
        except Exception:
            pass
    dirs.clear()


def clear_midi_preview_cache() -> None:
    """Release any cached MIDI archive preview results and delete extracted temp staging dirs."""
    global _midi_preview_cache
    with _preview_lock:
        if _midi_preview_cache is not None:
            _cleanup_staging_dirs(_midi_preview_cache.get("staging_dirs") or [])
            _midi_preview_cache = None


def _cleanup_preview_cache_on_exit() -> None:
    clear_midi_preview_cache()


atexit.register(_cleanup_preview_cache_on_exit)


def _parent_hint(display_path: str) -> str:
    if "::" in display_path:
        parts = display_path.split("::")
        parent = Path(parts[-1]).parent.name
        return parent or Path(parts[-2]).stem
    return Path(display_path).parent.name


def _summarize_parsed_midi(parsed: dict[str, Any]) -> dict[str, Any]:
    """Compact picklable & JSON-cacheable summary containing all fields needed for matching/orientation."""
    return {
        "verdict": parsed["verdict"],
        "raw_artist": parsed["raw_artist"],
        "raw_title": parsed["raw_title"],
        "structured_meta": bool(parsed.get("structured_meta")),
        "karaoke_code": parsed.get("karaoke_code"),
        "karaoke_source": parsed.get("karaoke_source"),
        "language": parsed.get("language"),
        "pair_candidates": [list(p) for p in (parsed.get("pair_candidates") or ())],
        "lyric_kind": parsed["lyric_kind"],
        "lyric_blob": parsed.get("lyric_blob") or "",
        "lyric_lines": [
            {"start_ms": int(ln["start_ms"]), "text": str(ln["text"])}
            for ln in (parsed.get("lyric_lines") or ())
        ],
        "melody_score": float(parsed.get("melody_score", 0.0)),
        "melody_lyric_sync": float(parsed.get("melody_lyric_sync", 0.0)),
        "melody_mono": float(parsed.get("melody_mono", 0.0)),
    }


def _parse_midi_worker_chunk(
    chunk: list[tuple[bytes, str, str, bytes]],
) -> list[tuple[bytes, Optional[dict[str, Any]]]]:
    """Top-level picklable worker for ProcessPoolExecutor: parses a chunk of MIDI/KAR binaries."""
    results: list[tuple[bytes, Optional[dict[str, Any]]]] = []
    for digest, fname, p_hint, raw in chunk:
        try:
            parsed = parse_midi_karaoke(raw, filename=fname, parent_hint=p_hint)
            results.append((digest, _summarize_parsed_midi(parsed)))
        except Exception:
            results.append((digest, None))
    return results


class _ZipReaderCache:
    """Keeps recently accessed top-level ZipFile handles open during bulk apply/import."""

    def __init__(self, max_open: int = 8) -> None:
        self._lock = threading.Lock()
        self._handles: dict[str, zipfile.ZipFile] = {}
        self._max_open = max_open

    def read(self, locator: ArchiveLocator) -> bytes:
        kind, path_str, chain = locator
        if kind == "file":
            return Path(path_str).read_bytes()
        with self._lock:
            zf = self._handles.get(path_str)
            if zf is None:
                if len(self._handles) >= self._max_open:
                    old_key, old_zf = next(iter(self._handles.items()))
                    self._handles.pop(old_key, None)
                    try:
                        old_zf.close()
                    except Exception:
                        pass
                zf = zipfile.ZipFile(path_str, "r")
                self._handles[path_str] = zf
            data = zf.read(chain[0])
        for member in chain[1:]:
            with zipfile.ZipFile(io.BytesIO(data), "r") as nested:
                data = nested.read(member)
        return data

    def close(self) -> None:
        with self._lock:
            for zf in self._handles.values():
                try:
                    zf.close()
                except Exception:
                    pass
            self._handles.clear()


def _iter_archive_midi_items(
    root: Path,
    *,
    staging_dirs: list[Path],
    include_archives: bool = True,
    max_depth: int = 4,
) -> Iterator[tuple[str, str, ArchiveLocator, bytes]]:
    """Yield (display_path, filename, locator, raw_bytes) across folders, .zip, .rar, .7z & .tar.* archives."""

    def _extract_and_walk_external(
        archive_file: Path,
        prefix: str,
        depth: int,
    ) -> Iterator[tuple[str, str, ArchiveLocator, bytes]]:
        if depth > max_depth:
            return
        stage = Path(tempfile.mkdtemp(prefix="kanta-midi-arch-"))
        staging_dirs.append(stage)
        try:
            extracted_files = extract_archive_to_dir(archive_file, stage)
        except Exception as exc:
            logger.warning("[BatchMidiArchive] Skipping archive %s: %s", archive_file.name, exc)
            return

        for fpath in extracted_files:
            rel = fpath.relative_to(stage).as_posix()
            disp = f"{prefix}::{rel}"
            fname = fpath.name
            ext = fpath.suffix.lower()
            if ext in MIDI_SUFFIXES:
                try:
                    yield disp, fname, ("file", str(fpath), ()), fpath.read_bytes()
                except OSError:
                    continue
            elif include_archives and is_zip_filename(fname):
                yield from _walk_zip_path(fpath, disp, depth + 1)
            elif include_archives and is_archive_filename(fname):
                yield from _extract_and_walk_external(fpath, disp, depth + 1)

    def _walk_zip(
        zf: zipfile.ZipFile,
        root_zip: str,
        chain: tuple[str, ...],
        prefix: str,
        depth: int,
    ) -> Iterator[tuple[str, str, ArchiveLocator, bytes]]:
        if depth > max_depth:
            return
        for info in zf.infolist():
            if info.is_dir():
                continue
            name = info.filename
            fname = name.rsplit("/", 1)[-1].rsplit("\\", 1)[-1]
            dot = fname.rfind(".")
            ext = fname[dot:].lower() if dot >= 0 else ""
            disp = f"{prefix}::{name}"
            if ext in MIDI_SUFFIXES:
                try:
                    yield disp, fname, ("zip", root_zip, (*chain, name)), zf.read(info)
                except Exception:
                    continue
            elif include_archives and is_zip_filename(fname):
                try:
                    nested_raw = zf.read(info)
                    with zipfile.ZipFile(io.BytesIO(nested_raw), "r") as nested_zf:
                        yield from _walk_zip(nested_zf, root_zip, (*chain, name), disp, depth + 1)
                except Exception:
                    continue
            elif include_archives and is_archive_filename(fname):
                try:
                    nested_raw = zf.read(info)
                    tmp_dir = Path(tempfile.mkdtemp(prefix="kanta-midi-nested-"))
                    staging_dirs.append(tmp_dir)
                    nested_path = tmp_dir / fname
                    nested_path.write_bytes(nested_raw)
                    yield from _extract_and_walk_external(nested_path, disp, depth + 1)
                except Exception:
                    continue

    def _walk_zip_path(
        zip_path: Path,
        prefix: str,
        depth: int,
    ) -> Iterator[tuple[str, str, ArchiveLocator, bytes]]:
        try:
            with zipfile.ZipFile(zip_path, "r") as zf:
                yield from _walk_zip(zf, str(zip_path), (), prefix, depth)
        except (zipfile.BadZipFile, NotImplementedError, RuntimeError):
            # Fallback to 7z/tar for Deflate64 / LZMA / Zstd zips.
            yield from _extract_and_walk_external(zip_path, prefix, depth)
        except Exception as exc:
            logger.warning("[BatchMidiArchive] Could not open zip %s: %s", zip_path, exc)

    if root.is_file():
        fname = root.name
        ext = root.suffix.lower()
        root_str = str(root)
        if ext in MIDI_SUFFIXES:
            yield root_str, fname, ("file", root_str, ()), root.read_bytes()
        elif include_archives and is_zip_filename(fname):
            yield from _walk_zip_path(root, root_str, 0)
        elif include_archives and is_archive_filename(fname):
            yield from _extract_and_walk_external(root, root_str, 0)
        return

    stack = [str(root)]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as it:
                for entry in it:
                    try:
                        if entry.is_dir(follow_symlinks=True):
                            stack.append(entry.path)
                            continue
                        if not entry.is_file(follow_symlinks=True):
                            continue
                    except OSError:
                        continue
                    fname = entry.name
                    dot = fname.rfind(".")
                    if dot < 0:
                        continue
                    ext = fname[dot:].lower()
                    full = entry.path
                    if ext in MIDI_SUFFIXES:
                        try:
                            with open(full, "rb") as fh:
                                raw = fh.read()
                            yield full, fname, ("file", full, ()), raw
                        except OSError:
                            continue
                    elif include_archives and is_zip_filename(fname):
                        yield from _walk_zip_path(Path(full), full, 0)
                    elif include_archives and is_archive_filename(fname):
                        yield from _extract_and_walk_external(Path(full), full, 0)
        except OSError:
            continue


def _build_archive_library_index(
    records: list[dict[str, Any]],
    *,
    build_shingles: bool = True,
) -> dict[str, Any]:
    by_exact: dict[tuple[str, str], dict[str, Any]] = {}
    by_primary: dict[tuple[str, str], dict[str, Any]] = {}
    by_title: dict[str, list[dict[str, Any]]] = {}
    shingle_postings: dict[str, list[int]] = {}
    lyric_lines_by_idx: dict[int, list[dict[str, Any]]] = {}
    known_artists: Counter[str] = Counter()

    ordered = sorted(records, key=lambda r: (0 if not r.get("is_midi_only") else 1))
    for rec_idx, rec in enumerate(ordered):
        titles = {
            norm_match_key(rec.get("display_title") or ""),
            norm_match_key(rec.get("title") or ""),
        }
        titles.discard("")
        exact_a, prim_a = artist_match_variants(rec.get("display_artist") or "")
        e2, p2 = artist_match_variants(rec.get("artist") or "")
        exact_a |= e2
        prim_a |= p2

        boost = 6 if not rec.get("is_midi_only") else 2
        for a in exact_a | prim_a:
            known_artists[a] += boost

        for t in titles:
            by_title.setdefault(t, []).append(rec)
            for a in exact_a:
                by_exact.setdefault((a, t), rec)
            for a in exact_a | prim_a:
                by_primary.setdefault((a, t), rec)

        if build_shingles and not rec.get("is_midi_only") and rec.get("lyrics_level") != "none":
            lines = load_song_lyric_lines(Path(rec["path"]))
            if len(lines) >= 4:
                lyric_lines_by_idx[rec_idx] = lines
                for sh in extract_lyric_shingles(lines, n=4):
                    bucket = shingle_postings.get(sh)
                    if bucket is None:
                        shingle_postings[sh] = [rec_idx]
                    elif len(bucket) <= 15:
                        bucket.append(rec_idx)

    pruned_shingles = {sh: ids for sh, ids in shingle_postings.items() if len(ids) <= 12}

    return {
        "records": ordered,
        "by_exact": by_exact,
        "by_primary": by_primary,
        "by_title": by_title,
        "shingles": pruned_shingles,
        "lyric_lines_by_idx": lyric_lines_by_idx,
        "known_artists": known_artists,
    }


def _match_midi_to_library(
    parsed: dict[str, Any],
    aliases: list[tuple[str, str]],
    idx: dict[str, Any],
    *,
    verify_title_only_with_lyrics: bool,
) -> tuple[str, Optional[dict[str, Any]], float]:
    by_exact = idx["by_exact"]
    by_primary = idx["by_primary"]
    by_title = idx["by_title"]
    known_artists = idx.get("known_artists")
    lyric_blob = str(parsed.get("lyric_blob") or "")

    pair_candidates: list[tuple[str, str]] = []
    seen_pairs: set[tuple[str, str]] = set()

    def _add_pair(a_raw: str, t_raw: str) -> None:
        na = norm_match_key(a_raw)
        nt = norm_match_key(t_raw)
        if not nt:
            return
        if (na, nt) not in seen_pairs:
            seen_pairs.add((na, nt))
            pair_candidates.append((na, nt))

    for a_raw, t_raw in extract_parsed_pair_candidates(parsed):
        _add_pair(a_raw, t_raw)

    for disp_path, fname in aliases:
        p_hint = _parent_hint(disp_path)
        for a_raw, t_raw in extract_filename_pair_candidates(
            fname, p_hint, lyric_blob=lyric_blob, known_artists=known_artists
        ):
            _add_pair(a_raw, t_raw)

    for a, t in pair_candidates:
        if not a or not t:
            continue
        exact_a, _ = artist_match_variants(a)
        for av in exact_a:
            hit = by_exact.get((av, t))
            if hit is not None:
                return "exact", hit, 1.0

    for a, t in pair_candidates:
        if not a or not t:
            continue
        exact_a, prim_a = artist_match_variants(a)
        for av in exact_a | prim_a:
            hit = by_primary.get((av, t))
            if hit is not None:
                return "primary_artist", hit, 0.9

    if not verify_title_only_with_lyrics or len(parsed.get("lyric_lines") or []) < 4:
        return "", None, 0.0

    seen_paths: set[str] = set()
    for _a, t in pair_candidates:
        if len(t) < 4:
            continue
        for cand_rec in by_title.get(t, ()):
            p_str = str(cand_rec["path"])
            if p_str in seen_paths:
                continue
            seen_paths.add(p_str)
            ok, conf, _anchors = verify_midi_lyrics_against_song(parsed, Path(p_str))
            if ok:
                return "title_verified", cand_rec, conf

    shingles_map: dict[str, list[int]] = idx.get("shingles") or {}
    if shingles_map:
        midi_shingles = extract_lyric_shingles(parsed.get("lyric_lines") or [], n=4)
        if len(midi_shingles) >= 4:
            votes: Counter[int] = Counter()
            for sh in midi_shingles:
                ids = shingles_map.get(sh)
                if ids:
                    for rec_idx in ids:
                        votes[rec_idx] += 1
            if votes:
                ordered_recs: list[dict[str, Any]] = idx["records"]
                cached_lines: dict[int, list[dict[str, Any]]] = idx["lyric_lines_by_idx"]
                for rec_idx, hit_count in votes.most_common(3):
                    if hit_count < 4:
                        break
                    cand_rec = ordered_recs[rec_idx]
                    p_str = str(cand_rec["path"])
                    if p_str in seen_paths:
                        continue
                    seen_paths.add(p_str)
                    ok, conf, _anchors = verify_midi_lyrics_against_song(
                        parsed,
                        Path(p_str),
                        song_lines=cached_lines.get(rec_idx),
                    )
                    if ok:
                        return "lyric_shingle", cand_rec, conf

    return "", None, 0.0


def _parse_uncached_items_parallel(
    task_id: str,
    uncached: list[tuple[bytes, str, str, bytes]],
    seen_entries: dict[bytes, dict[str, Any]],
    *,
    cached_count: int,
    total_unique: int,
) -> int:
    """Parse uncached MIDI/KAR binaries across CPU cores and persist summaries to kanta.db."""
    if not uncached:
        return 0

    parse_errors = 0
    done_count = cached_count
    to_cache: list[tuple[bytes, dict[str, Any]]] = []
    chunks = [uncached[i : i + PARSE_CHUNK_SIZE] for i in range(0, len(uncached), PARSE_CHUNK_SIZE)]

    def _consume_results(chunk_res: list[tuple[bytes, Optional[dict[str, Any]]]]) -> None:
        nonlocal parse_errors, done_count
        for digest, summary in chunk_res:
            done_count += 1
            if summary is None:
                parse_errors += 1
                seen_entries.pop(digest, None)
            else:
                entry = seen_entries.get(digest)
                if entry is not None:
                    entry["parsed"] = summary
                to_cache.append((digest, summary))
        if len(to_cache) >= CACHE_FLUSH_SIZE:
            library_db.upsert_midi_parse_cache_batch(to_cache)
            to_cache.clear()
        pct = 20 + int((done_count * 35) / max(1, total_unique))
        check_cancellation_and_update(
            task_id,
            f"Parsing MIDI/KAR ({done_count:,}/{total_unique:,} · {cached_count:,} cached)...",
            min(55, pct),
        )

    cpu_total = os.cpu_count() or 2
    workers = max(1, min(cpu_total - 1 if cpu_total > 2 else cpu_total, 8, len(chunks)))

    if workers <= 1 or len(uncached) < 80:
        for chunk in chunks:
            _consume_results(_parse_midi_worker_chunk(chunk))
    else:
        try:
            mp_ctx = multiprocessing.get_context("spawn")
            with ProcessPoolExecutor(max_workers=workers, mp_context=mp_ctx) as pool:
                futures = [pool.submit(_parse_midi_worker_chunk, ch) for ch in chunks]
                try:
                    for fut in as_completed(futures):
                        _consume_results(fut.result())
                except TaskCancelledException:
                    for fut in futures:
                        fut.cancel()
                    raise
        except TaskCancelledException:
            if to_cache:
                library_db.upsert_midi_parse_cache_batch(to_cache)
                to_cache.clear()
            raise
        except Exception as exc:
            logger.warning("[BatchMidiArchive] Multiprocess parse unavailable (%s); falling back.", exc)
            for chunk in chunks:
                remaining = [
                    item
                    for item in chunk
                    if item[0] in seen_entries and "parsed" not in seen_entries[item[0]]
                ]
                if remaining:
                    _consume_results(_parse_midi_worker_chunk(remaining))

    if to_cache:
        library_db.upsert_midi_parse_cache_batch(to_cache)
        to_cache.clear()

    return parse_errors


async def start_batch_midi_archive(
    *,
    archive_path: str,
    mode: Literal["attach_only", "attach_and_import"] = "attach_only",
    overwrite_existing_midi: bool = False,
    include_possible: bool = False,
    verify_title_only_with_lyrics: bool = True,
    max_standalone: int = 500,
    dry_run: bool = True,
) -> dict[str, Any]:
    root = Path(archive_path.strip()).expanduser()
    if not root.exists():
        raise FileNotFoundError(f"Archive folder or file not found: {archive_path}")

    task_id = str(uuid.uuid4())
    initial = {
        "task_id": task_id,
        "kind": "midi_archive",
        "dry_run": dry_run,
        "mode": mode,
        "status": "pending",
        "progress": 0,
        "step": f"Scanning {root.name} for .mid / .kar files...",
        "cancel_requested": False,
        "created_at": time.time(),
        "total": 0,
        "processed": 0,
        "unique_parsed": 0,
        "duplicates_skipped": 0,
        "matched": 0,
        "applied": 0,
        "standalone_imported": 0,
        "skipped": 0,
        "failed": 0,
        "proposals": [],
    }
    if not claim_batch_task("midi_archive", task_id, initial):
        raise ValueError("A MIDI/KAR archive or re-alignment task is already running.")

    spawn_thread_task(
        task_id,
        _run_batch_midi_archive,
        root,
        mode,
        overwrite_existing_midi,
        include_possible,
        verify_title_only_with_lyrics,
        max_standalone,
        dry_run,
    )
    return {"task_id": task_id, "status": "pending"}


async def start_batch_midi_realign(*, reset_tracks: bool = True) -> dict[str, Any]:
    """Re-align all existing hybrid audio+MIDI songs using prefix-anchored lyric DP & 10 ms chroma sync."""
    task_id = str(uuid.uuid4())
    initial = {
        "task_id": task_id,
        "kind": "midi_archive",
        "dry_run": False,
        "mode": "realign",
        "status": "pending",
        "progress": 0,
        "step": "Finding hybrid audio + MIDI songs to re-align...",
        "cancel_requested": False,
        "created_at": time.time(),
        "total": 0,
        "processed": 0,
        "matched": 0,
        "applied": 0,
        "skipped": 0,
        "failed": 0,
        "proposals": [],
    }
    if not claim_batch_task("midi_archive", task_id, initial):
        raise ValueError("A MIDI/KAR archive or re-alignment task is already running.")

    spawn_thread_task(task_id, _run_batch_midi_realign, reset_tracks)
    return {"task_id": task_id, "status": "pending"}


def _run_batch_midi_realign(task_id: str, reset_tracks: bool) -> None:
    task = tasks_db[task_id]
    updated_dirs: list[Path] = []
    try:
        records = library.list_index_rows()
        targets = [
            rec
            for rec in records
            if rec.get("has_midi_karaoke") and not rec.get("is_midi_only") and rec.get("path")
        ]
        total = len(targets)
        task.update({"total": total, "matched": total})
        if total == 0:
            task.update({
                "status": "completed",
                "progress": 100,
                "step": "No hybrid studio + MIDI songs found to re-align.",
            })
            return

        check_cancellation_and_update(
            task_id,
            f"Re-aligning {total:,} hybrid MIDI tracks...",
            5,
        )

        def _realign_one(rec: dict[str, Any]) -> tuple[str, Optional[Path], Optional[str]]:
            song_dir = Path(rec["path"])
            display_title = rec.get("display_title") or rec["title"]
            midi_file = find_song_midi_file(song_dir)
            if midi_file is None:
                return "skipped", None, display_title
            pref_streams = None
            sidecar = read_sidecar(song_dir)
            midi_meta = sidecar.get("midi_karaoke")
            source_name = midi_file.name
            if isinstance(midi_meta, dict):
                if midi_meta.get("source_filename"):
                    source_name = str(midi_meta["source_filename"])
                if not reset_tracks:
                    pref_streams = extract_saved_melody_streams(midi_meta)
            ingest_midi_karaoke_file(
                midi_file.read_bytes(),
                source_name,
                target_song_dir=song_dir,
                preferred_streams=pref_streams,
                apply_aligned_melody=True,
                fill_missing_lyrics=False,
                prefer_studio_ttml=True,
            )
            return "applied", song_dir, display_title

        workers = max(1, min(4, (os.cpu_count() or 2) // 2 or 1))
        processed = 0
        applied = 0
        skipped = 0
        failed = 0

        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = {pool.submit(_realign_one, rec): rec for rec in targets}
            try:
                for fut in as_completed(futures):
                    rec = futures[fut]
                    display_title = rec.get("display_title") or rec["title"]
                    processed += 1
                    try:
                        status, s_dir, _ = fut.result()
                        if status == "applied" and s_dir is not None:
                            applied += 1
                            updated_dirs.append(s_dir)
                        else:
                            skipped += 1
                    except Exception as exc:
                        logger.warning("[BatchMidiRealign] Failed %s: %s", display_title, exc)
                        failed += 1

                    if len(updated_dirs) >= 25:
                        library.upsert_song_dirs_batch(updated_dirs)
                        updated_dirs.clear()

                    task.update({
                        "processed": processed,
                        "applied": applied,
                        "skipped": skipped,
                        "failed": failed,
                    })
                    check_cancellation_and_update(
                        task_id,
                        f"Re-aligning {processed}/{total}: {display_title}",
                        5 + int(processed * 95 / max(1, total)),
                    )
            except TaskCancelledException:
                for fut in futures:
                    fut.cancel()
                raise

        if updated_dirs:
            library.upsert_song_dirs_batch(updated_dirs)
            updated_dirs.clear()

        task.update({
            "status": "completed",
            "progress": 100,
            "processed": processed,
            "applied": applied,
            "skipped": skipped,
            "failed": failed,
            "step": (
                f"Re-aligned {applied:,} hybrid MIDI tracks"
                + (f", {skipped:,} skipped" if skipped else "")
                + (f", {failed:,} failed" if failed else "")
                + "."
            ),
        })
    except TaskCancelledException as exc:
        if updated_dirs:
            library.upsert_song_dirs_batch(updated_dirs)
        task.update({"status": "cancelled", "step": "Cancelled by user.", "error": str(exc)})
    except Exception as exc:
        logger.exception("Batch MIDI re-align task %s failed", task_id)
        task.update({"status": "failed", "step": "Error.", "error": str(exc)})
    finally:
        clear_task_control(task_id)


def _run_batch_midi_archive(
    task_id: str,
    root: Path,
    mode: str,
    overwrite_existing_midi: bool,
    include_possible: bool,
    verify_title_only_with_lyrics: bool,
    max_standalone: int,
    dry_run: bool,
) -> None:
    global _midi_preview_cache
    task = tasks_db[task_id]
    updated_dirs: list[Path] = []
    staging_dirs: list[Path] = []
    staging_owned_by_cache = False
    zip_cache = _ZipReaderCache()
    allowed_verdicts = {"MELODY", "POSSIBLE"} if include_possible else {"MELODY"}
    cache_key = (
        str(root.resolve()),
        mode,
        bool(overwrite_existing_midi),
        bool(include_possible),
        bool(verify_title_only_with_lyrics),
        int(max_standalone),
    )

    try:
        winners_by_song: dict[str, dict[str, Any]]
        standalone_list: list[dict[str, Any]]
        unique_count: int
        dup_skipped: int
        parse_errors: int

        cached_hit: Optional[dict[str, Any]] = None
        if not dry_run:
            with _preview_lock:
                if _midi_preview_cache is not None:
                    is_fresh = (
                        _midi_preview_cache.get("key") == cache_key
                        and (time.monotonic() - float(_midi_preview_cache.get("created_at") or 0))
                        < MIDI_PREVIEW_CACHE_TTL_SECONDS
                    )
                    if is_fresh:
                        cached_hit = _midi_preview_cache
                        _midi_preview_cache = None
                    else:
                        _cleanup_staging_dirs(_midi_preview_cache.get("staging_dirs") or [])
                        _midi_preview_cache = None

        if cached_hit is not None:
            winners_by_song = cached_hit["winners_by_song"]
            standalone_list = cached_hit["standalone_list"]
            staging_dirs = list(cached_hit.get("staging_dirs") or [])
            unique_count = int(cached_hit["unique_parsed"])
            dup_skipped = int(cached_hit["duplicates_skipped"])
            parse_errors = int(cached_hit["parse_errors"])
            check_cancellation_and_update(
                task_id,
                f"Reusing preview results ({len(winners_by_song):,} matches)...",
                70,
            )
        else:
            records = library.list_index_rows()
            check_cancellation_and_update(
                task_id,
                f"Indexing {len(records):,} library songs & lyrics...",
                3,
            )
            lib_idx = _build_archive_library_index(
                records,
                build_shingles=verify_title_only_with_lyrics,
            )
            known_artists: Counter[str] = lib_idx["known_artists"]

            # Pass 1: Fast scan + blake2b deduplication across folders, .zip, .rar, .7z & .tar.*
            seen_entries: dict[bytes, dict[str, Any]] = {}
            raw_by_digest: dict[bytes, bytes] = {}
            total_seen = 0
            dup_skipped = 0

            for disp_path, fname, locator, raw in _iter_archive_midi_items(
                root, staging_dirs=staging_dirs, include_archives=True
            ):
                total_seen += 1
                if total_seen % 400 == 0:
                    check_cancellation_and_update(
                        task_id,
                        f"Discovering files ({total_seen:,} seen · {len(seen_entries):,} unique)...",
                        min(18, 4 + int(total_seen / 1000)),
                    )
                digest = hashlib.blake2b(raw, digest_size=16).digest()
                entry = seen_entries.get(digest)
                if entry is not None:
                    entry["aliases"].append((disp_path, fname))
                    dup_skipped += 1
                    continue

                seen_entries[digest] = {
                    "filename": fname,
                    "display_path": disp_path,
                    "parent_hint": _parent_hint(disp_path),
                    "locator": locator,
                    "aliases": [(disp_path, fname)],
                }
                raw_by_digest[digest] = raw

            # Pass 2: Hydrate persistent SQLite parse cache & release raw bytes for cache hits immediately.
            cached_summaries = library_db.get_midi_parse_cache_batch(list(seen_entries.keys()))
            cached_count = 0
            uncached_work: list[tuple[bytes, str, str, bytes]] = []

            for digest, entry in seen_entries.items():
                hit = cached_summaries.get(digest)
                raw = raw_by_digest.pop(digest)
                if hit is not None:
                    entry["parsed"] = dict(hit)
                    cached_count += 1
                else:
                    uncached_work.append((digest, entry["filename"], entry["parent_hint"], raw))

            check_cancellation_and_update(
                task_id,
                f"Parsing {len(uncached_work):,} new files ({cached_count:,} loaded from cache)...",
                20,
            )

            parse_errors = _parse_uncached_items_parallel(
                task_id,
                uncached_work,
                seen_entries,
                cached_count=cached_count,
                total_unique=len(seen_entries),
            )
            uncached_work.clear()

            # Pass 3: Archive-wide artist frequency orientation pass (skips structured videoke tags & NNNNNN - Title - Artist).
            archive_side_counts: Counter[str] = Counter(known_artists)
            for item in seen_entries.values():
                p = item.get("parsed")
                if not p:
                    continue
                a_key = norm_match_key(p.get("raw_artist") or "")
                t_key = norm_match_key(p.get("raw_title") or "")
                if a_key and a_key != "unknown artist":
                    archive_side_counts[a_key] += 2 if p.get("structured_meta") else 1
                if t_key and not p.get("structured_meta"):
                    archive_side_counts[t_key] += 1

            for item in seen_entries.values():
                p = item.get("parsed")
                if not p or p.get("structured_meta"):
                    continue
                ra = str(p.get("raw_artist") or "")
                rt = str(p.get("raw_title") or "")
                if ra and rt and ra.casefold() != "unknown artist":
                    fixed_a, fixed_t = orient_artist_title_pair(
                        ra,
                        rt,
                        lyric_blob=str(p.get("lyric_blob") or ""),
                        parent_hint=str(item.get("parent_hint") or ""),
                        known_artists=archive_side_counts,
                        prior_bias=0.35,
                    )
                    p["raw_artist"] = fixed_a
                    p["raw_title"] = fixed_t

            unique_count = len(seen_entries)
            check_cancellation_and_update(
                task_id,
                f"Matching {unique_count:,} unique MIDI/KAR files against {len(records):,} library songs...",
                56,
            )

            winners_by_song = {}
            standalone_by_key: dict[str, dict[str, Any]] = {}

            def _candidate_rank(match_type: str, parsed: dict[str, Any], fname: str) -> tuple[Any, ...]:
                return (
                    _MATCH_RANK.get(match_type, 0),
                    _VERDICT_RANK.get(parsed.get("verdict", "NO_MELODY"), 0),
                    1 if parsed.get("lyric_kind", "none") != "none" else 0,
                    float(parsed.get("melody_score", 0.0)),
                    float(parsed.get("melody_lyric_sync", 0.0)),
                    float(parsed.get("melody_mono", 0.0)),
                    1 if fname.lower().endswith(".kar") else 0,
                )

            for idx_num, item in enumerate(seen_entries.values(), start=1):
                if idx_num % 1000 == 0:
                    check_cancellation_and_update(
                        task_id,
                        f"Matching {idx_num:,}/{unique_count:,} unique files...",
                        56 + int(idx_num * 18 / max(1, unique_count)),
                    )
                parsed = item.get("parsed")
                if not parsed or parsed.get("verdict") not in allowed_verdicts:
                    continue

                match_type, matched_rec, match_conf = _match_midi_to_library(
                    parsed,
                    item["aliases"],
                    lib_idx,
                    verify_title_only_with_lyrics=verify_title_only_with_lyrics,
                )
                if matched_rec is not None and match_type:
                    song_path = str(matched_rec["path"])
                    if not overwrite_existing_midi and matched_rec.get("has_midi_karaoke"):
                        continue
                    rank = _candidate_rank(match_type, parsed, item["filename"])
                    prev = winners_by_song.get(song_path)
                    if prev is None or rank > prev["rank"]:
                        winners_by_song[song_path] = {
                            "rank": rank,
                            "match_type": match_type,
                            "match_conf": match_conf,
                            "record": matched_rec,
                            "item": item,
                        }
                elif mode == "attach_and_import":
                    na = norm_match_key(parsed["raw_artist"])
                    nt = norm_match_key(parsed["raw_title"])
                    if not nt:
                        continue
                    s_key = "::".join(sorted((na, nt))) if na else f"::{nt}"
                    rank = _candidate_rank("", parsed, item["filename"])
                    prev = standalone_by_key.get(s_key)
                    if prev is None or rank > prev["rank"]:
                        standalone_by_key[s_key] = {"rank": rank, "item": item}

            standalone_list = list(standalone_by_key.values())
            if max_standalone > 0 and len(standalone_list) > max_standalone:
                standalone_list.sort(key=lambda x: x["rank"], reverse=True)
                standalone_list = standalone_list[:max_standalone]

        total_work = len(winners_by_song) + (len(standalone_list) if mode == "attach_and_import" else 0)
        task.update({
            "total": total_work,
            "unique_parsed": unique_count,
            "duplicates_skipped": dup_skipped,
            "matched": len(winners_by_song),
            "failed": parse_errors,
        })

        if dry_run:
            with _preview_lock:
                if _midi_preview_cache is not None:
                    _cleanup_staging_dirs(_midi_preview_cache.get("staging_dirs") or [])
                _midi_preview_cache = {
                    "key": cache_key,
                    "created_at": time.monotonic(),
                    "winners_by_song": winners_by_song,
                    "standalone_list": standalone_list,
                    "staging_dirs": list(staging_dirs),
                    "unique_parsed": unique_count,
                    "duplicates_skipped": dup_skipped,
                    "parse_errors": parse_errors,
                }
                staging_owned_by_cache = True
            proposals = [
                {
                    "artist": w["record"]["artist"],
                    "album": w["record"]["album"],
                    "title": w["record"]["title"],
                    "display_title": w["record"].get("display_title") or w["record"]["title"],
                    "display_artist": w["record"].get("display_artist") or w["record"]["artist"],
                    "display_album": w["record"].get("display_album") or w["record"]["album"],
                    "match_type": w["match_type"],
                    "confidence": round(w["match_conf"], 2),
                    "midi_file": w["item"]["filename"],
                    "verdict": w["item"]["parsed"]["verdict"],
                    "has_lyrics": w["item"]["parsed"]["lyric_kind"] != "none",
                    "score": w["item"]["parsed"]["melody_score"],
                }
                for w in sorted(winners_by_song.values(), key=lambda x: x["rank"], reverse=True)[:250]
            ]
            task.update({
                "status": "completed",
                "progress": 100,
                "proposals": proposals,
                "step": (
                    f"Preview ready: {len(winners_by_song):,} library matches"
                    + (
                        f" + {len(standalone_list):,} standalone MIDI tracks"
                        if mode == "attach_and_import"
                        else ""
                    )
                    + f" from {unique_count:,} unique files ({dup_skipped:,} dupes skipped)."
                ),
            })
            return

        # Apply Phase 1: Attach & align matched hybrid songs in parallel across worker threads.
        applied = 0
        standalone_imported = 0
        skipped = 0
        failed = parse_errors
        processed = 0
        midi_root = get_midi_library_dir()
        if mode == "attach_and_import" and standalone_list:
            ensure_output_root_available(midi_root)

        def _attach_one(w: dict[str, Any]) -> tuple[Path, str]:
            rec = w["record"]
            item = w["item"]
            parsed = item["parsed"]
            song_dir = Path(rec["path"])
            raw = zip_cache.read(item["locator"])
            ingest_midi_karaoke_file(
                raw,
                item["filename"],
                target_song_dir=song_dir,
                karaoke_code_override=parsed.get("karaoke_code"),
                karaoke_source_override=parsed.get("karaoke_source"),
                language_override=parsed.get("language"),
                apply_aligned_melody=True,
                fill_missing_lyrics=True,
                prefer_studio_ttml=True,
            )
            return song_dir, str(rec.get("display_title") or rec["title"])

        if winners_by_song:
            attach_workers = max(1, min(4, (os.cpu_count() or 2) // 2 or 1))
            with ThreadPoolExecutor(max_workers=attach_workers) as pool:
                futures = {pool.submit(_attach_one, w): w for w in winners_by_song.values()}
                try:
                    for fut in as_completed(futures):
                        w = futures[fut]
                        display_title = w["record"].get("display_title") or w["record"]["title"]
                        processed += 1
                        try:
                            s_dir, _ = fut.result()
                            updated_dirs.append(s_dir)
                            applied += 1
                        except Exception as exc:
                            logger.warning("[BatchMidiArchive] Failed attaching %s: %s", display_title, exc)
                            failed += 1

                        if len(updated_dirs) >= 100:
                            library.upsert_song_dirs_batch(updated_dirs)
                            updated_dirs.clear()

                        task.update({"processed": processed, "applied": applied, "failed": failed})
                        check_cancellation_and_update(
                            task_id,
                            f"Attaching {processed:,}/{total_work:,}: {display_title}",
                            75 + int(processed * 25 / max(1, total_work)),
                        )
                except TaskCancelledException:
                    for fut in futures:
                        fut.cancel()
                    raise

        # Apply Phase 2: Parallel standalone MIDI imports with large batched SQLite upserts.
        if mode == "attach_and_import" and standalone_list:
            def _import_standalone_one(s: dict[str, Any]) -> tuple[Path, str]:
                item = s["item"]
                parsed = item["parsed"]
                raw = zip_cache.read(item["locator"])
                res = ingest_midi_karaoke_file(
                    raw,
                    item["filename"],
                    target_song_dir=None,
                    output_root=midi_root,
                    artist_override=parsed["raw_artist"],
                    title_override=parsed["raw_title"],
                    karaoke_code_override=parsed.get("karaoke_code"),
                    karaoke_source_override=parsed.get("karaoke_source"),
                    language_override=parsed.get("language"),
                    apply_aligned_melody=True,
                    fill_missing_lyrics=True,
                )
                return Path(res["song_dir"]), str(parsed["raw_title"])

            standalone_workers = max(1, min(6, (os.cpu_count() or 2)))
            with ThreadPoolExecutor(max_workers=standalone_workers) as pool:
                futures = {pool.submit(_import_standalone_one, s): s for s in standalone_list}
                try:
                    for fut in as_completed(futures):
                        s = futures[fut]
                        item = s["item"]
                        processed += 1
                        try:
                            s_dir, title_label = fut.result()
                            updated_dirs.append(s_dir)
                            standalone_imported += 1
                        except Exception as exc:
                            title_label = item["filename"]
                            logger.warning("[BatchMidiArchive] Failed standalone %s: %s", item["filename"], exc)
                            failed += 1

                        if len(updated_dirs) >= STANDALONE_UPSERT_BATCH_SIZE:
                            library.upsert_song_dirs_batch(updated_dirs)
                            updated_dirs.clear()

                        task.update({
                            "processed": processed,
                            "standalone_imported": standalone_imported,
                            "failed": failed,
                        })
                        if processed % 25 == 0 or processed == total_work:
                            check_cancellation_and_update(
                                task_id,
                                f"Importing MIDI {processed:,}/{total_work:,}: {title_label}",
                                75 + int(processed * 25 / max(1, total_work)),
                            )
                except TaskCancelledException:
                    for fut in futures:
                        fut.cancel()
                    raise

        if updated_dirs:
            library.upsert_song_dirs_batch(updated_dirs)
            updated_dirs.clear()

        task.update({
            "status": "completed",
            "progress": 100,
            "applied": applied,
            "standalone_imported": standalone_imported,
            "skipped": skipped,
            "failed": failed,
            "step": (
                f"Completed: attached {applied:,} library tracks"
                + (f", imported {standalone_imported:,} standalone MIDI songs" if standalone_imported else "")
                + (f", {failed:,} errors" if failed else "")
                + "."
            ),
        })
    except TaskCancelledException as exc:
        if updated_dirs:
            library.upsert_song_dirs_batch(updated_dirs)
        task.update({"status": "cancelled", "step": "Cancelled by user.", "error": str(exc)})
    except Exception as exc:
        logger.exception("Batch MIDI archive task %s failed", task_id)
        task.update({"status": "failed", "step": "Error.", "error": str(exc)})
    finally:
        zip_cache.close()
        if not staging_owned_by_cache:
            _cleanup_staging_dirs(staging_dirs)
        clear_task_control(task_id)