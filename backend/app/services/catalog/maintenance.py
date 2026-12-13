"""Instant SQL catalog health stats and safe temporary/image cache cleanup."""
from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Any

from app.services.catalog import db as library_db
from app.services.core.paths import DATA_DIR, output_work_dir
from app.services.config.settings import MIDI_ROOT_INDEX, get_midi_library_dir, get_output_dirs
from app.services.core.storage import is_available

logger = logging.getLogger("uvicorn")


def compute_library_stats() -> dict[str, Any]:
    """Return catalog stats in <15 ms via SQLite aggregates instead of walking disk."""
    studio_roots = [
        (idx, str(root.resolve()), is_available(root))
        for idx, root in enumerate(get_output_dirs())
    ]
    midi_dir = get_midi_library_dir()
    midi_root = (MIDI_ROOT_INDEX, str(midi_dir.resolve()), is_available(midi_dir))
    return library_db.compute_stats_sql(studio_roots, midi_root)


def cleanup_library_caches(
    *,
    clear_work_dirs: bool = True,
    clear_image_cache: bool = True,
) -> dict[str, Any]:
    """Remove stale temp/upload artifacts and resized image caches safely without interrupting separation."""
    freed_bytes = 0
    removed_files = 0
    skipped_locked = 0

    referenced_uploads: set[Path] = set()
    is_active_separation = False
    try:
        from app.services.separation.queue_manager import queue_manager

        pipeline_lock = getattr(queue_manager, "_pipeline_lock", None)
        is_active_separation = (
            queue_manager.current_task is not None
            or (pipeline_lock is not None and bool(pipeline_lock.locked()))
        )
        for item in list(queue_manager.queue):
            if item.status in {"pending", "processing", "paused", "cancelling"} and item.file_path:
                try:
                    p = Path(item.file_path).resolve()
                    referenced_uploads.add(p)
                    referenced_uploads.add(p.with_suffix(".ttml").resolve())
                    referenced_uploads.add(p.with_suffix(".lrc").resolve())
                except OSError:
                    continue
    except Exception as exc:
        logger.debug("[Cleanup] Queue state probe exception: %s", exc)
        is_active_separation = True

    def _purge_tree(target: Path, *, skip_referenced: bool = False) -> None:
        nonlocal freed_bytes, removed_files, skipped_locked
        if not target.is_dir() or target.is_symlink():
            return

        def _walk_and_delete(directory: Path, is_root: bool) -> bool:
            nonlocal freed_bytes, removed_files, skipped_locked
            all_removed = True
            try:
                with os.scandir(directory) as it:
                    entries = list(it)
            except OSError:
                return False

            for entry in entries:
                entry_path = Path(entry.path)
                try:
                    if entry.is_symlink():
                        entry_path.unlink(missing_ok=True)
                        removed_files += 1
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        sub_empty = _walk_and_delete(entry_path, is_root=False)
                        if sub_empty:
                            try:
                                entry_path.rmdir()
                            except OSError:
                                all_removed = False
                        else:
                            all_removed = False
                        continue
                    if entry.is_file(follow_symlinks=False):
                        if skip_referenced:
                            try:
                                if entry_path.resolve() in referenced_uploads:
                                    all_removed = False
                                    continue
                            except OSError:
                                all_removed = False
                                continue
                        size = entry.stat(follow_symlinks=False).st_size
                        entry_path.unlink()
                        freed_bytes += size
                        removed_files += 1
                except OSError:
                    skipped_locked += 1
                    all_removed = False
            return all_removed and not is_root

        _walk_and_delete(target, is_root=True)

    if clear_work_dirs:
        try:
            from app.services.analysis.batch.midi_archive import clear_midi_preview_cache

            clear_midi_preview_cache()
        except Exception as exc:
            logger.debug("[Cleanup] MIDI preview cache clear skipped: %s", exc)
        for root in get_output_dirs():
            if not is_available(root):
                continue
            work = output_work_dir(root)
            if not is_active_separation:
                _purge_tree(work / "temp")
            else:
                logger.info("[Cleanup] Separation active; skipping %s", work / "temp")
            _purge_tree(work / "uploads", skip_referenced=True)

    if clear_image_cache:
        _purge_tree(DATA_DIR / "image_cache")
        _purge_tree(DATA_DIR / "cache" / "images")

    return {
        "freed_bytes": freed_bytes,
        "removed_files": removed_files,
        "skipped_locked": skipped_locked,
        "skipped_active_temp": is_active_separation,
    }