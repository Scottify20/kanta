"""Shared background batch task registry, concurrency guards, stale pruning, and worker spawning."""
from __future__ import annotations

import asyncio
import threading
import time
from typing import Any

from app.services.core.power_guard import keep_system_awake, run_in_heavy_executor
from app.tasks import pause_events, tasks_db

TERMINAL_STATUSES = {"completed", "failed", "cancelled"}
STALE_BATCH_TASK_TTL_SECONDS = 3600.0

_registry_lock = threading.Lock()
_active_by_kind: dict[str, str] = {}
_background_tasks: set[asyncio.Task[Any]] = set()


def _prune_stale_batch_tasks_locked() -> None:
    """Drop old terminal batch tasks from tasks_db while keeping the latest task per kind."""
    now = time.time()
    pinned = set(_active_by_kind.values())
    stale_ids = [
        tid
        for tid, record in tasks_db.items()
        if tid not in pinned
        and record.get("kind") in {"analysis", "lyrics", "metadata", "midi_archive"}
        and record.get("status") in TERMINAL_STATUSES
        and (now - float(record.get("created_at") or 0)) > STALE_BATCH_TASK_TTL_SECONDS
    ]
    for tid in stale_ids:
        tasks_db.pop(tid, None)
        pause_events.pop(tid, None)


def claim_batch_task(kind: str, task_id: str, initial_task: dict[str, Any]) -> bool:
    """Atomically register a new batch task if no job of that kind is currently running."""
    with _registry_lock:
        prev_id = _active_by_kind.get(kind)
        if prev_id:
            prev = tasks_db.get(prev_id)
            if prev is not None and prev.get("status") not in TERMINAL_STATUSES:
                return False
            if prev is not None and "proposals" in prev:
                prev["proposals"] = []
        tasks_db[task_id] = initial_task
        _active_by_kind[kind] = task_id
        pause_events[task_id] = threading.Event()
        _prune_stale_batch_tasks_locked()
        return True


def is_batch_active(kind: str) -> bool:
    with _registry_lock:
        task_id = _active_by_kind.get(kind)
        if not task_id:
            return False
        task = tasks_db.get(task_id)
        return task is not None and task.get("status") not in TERMINAL_STATUSES


def get_active_batch_tasks() -> dict[str, dict[str, Any]]:
    """Return latest task snapshot per batch kind so the Settings UI reconnects seamlessly."""
    with _registry_lock:
        snapshot = dict(_active_by_kind)
    result: dict[str, dict[str, Any]] = {}
    for kind, task_id in snapshot.items():
        task = tasks_db.get(task_id)
        if task is not None:
            result[kind] = task
    return result


def clear_batch_proposals(kind: str) -> None:
    """Clear stored preview proposals for a completed batch task kind."""
    with _registry_lock:
        task_id = _active_by_kind.get(kind)
        if task_id and task_id in tasks_db:
            tasks_db[task_id]["proposals"] = []


def _run_with_power_guard(fn, task_id: str, *args) -> None:
    with keep_system_awake():
        fn(task_id, *args)


def spawn_thread_task(task_id: str, fn, *args) -> None:
    bg = asyncio.create_task(run_in_heavy_executor(_run_with_power_guard, fn, task_id, *args))
    _background_tasks.add(bg)
    bg.add_done_callback(_background_tasks.discard)