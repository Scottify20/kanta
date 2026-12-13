"""Prevents system sleep, caps worker CPU threads, and lowers worker thread priority during heavy jobs."""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import ctypes
import logging
import os
import sys
import threading
from typing import Any, Callable, TypeVar

logger = logging.getLogger(__name__)

_ES_CONTINUOUS = 0x80000000
_ES_SYSTEM_REQUIRED = 0x00000001
_THREAD_PRIORITY_BELOW_NORMAL = -1
_THREAD_PRIORITY_NORMAL = 0

_lock = threading.Lock()
_tls = threading.local()
_torch_threads_configured = False
_win_kernel32_ready = False

# Dedicated executor so heavy GPU/CPU separation & batch jobs never starve FastAPI's default thread pool.
_heavy_executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="kanta-heavy-worker")


def shutdown_heavy_executor() -> None:
    _heavy_executor.shutdown(wait=False)

T = TypeVar("T")


def recommended_cpu_thread_limit() -> int:
    """Reserve at least 2 logical cores on 4+ thread CPUs for FastAPI media serving & WebAudio playback."""
    cores = os.cpu_count() or 4
    if cores <= 2:
        return 1
    if cores <= 4:
        return 2
    return max(2, min(6, cores - 2))


def _ensure_win_kernel32_signatures() -> Any:
    global _win_kernel32_ready
    kernel32 = ctypes.windll.kernel32
    if not _win_kernel32_ready:
        with _lock:
            if not _win_kernel32_ready:
                kernel32.GetCurrentThread.restype = ctypes.c_void_p
                kernel32.SetThreadPriority.argtypes = [ctypes.c_void_p, ctypes.c_int]
                kernel32.SetThreadPriority.restype = ctypes.c_int
                kernel32.SetThreadExecutionState.argtypes = [ctypes.c_uint32]
                kernel32.SetThreadExecutionState.restype = ctypes.c_uint32
                _win_kernel32_ready = True
    return kernel32


def _set_windows_execution_state(keep_awake: bool) -> None:
    if sys.platform != "win32":
        return
    try:
        kernel32 = _ensure_win_kernel32_signatures()
        flags = (_ES_CONTINUOUS | _ES_SYSTEM_REQUIRED) if keep_awake else _ES_CONTINUOUS
        kernel32.SetThreadExecutionState(flags)
    except Exception as exc:
        logger.debug("[PowerGuard] SetThreadExecutionState(%s) skipped: %s", keep_awake, exc)


@contextmanager
def keep_system_awake():
    """Keep the host PC awake (screen may still turn off) using per-thread Win32 execution-state refcounts."""
    refs = getattr(_tls, "awake_refs", 0) + 1
    _tls.awake_refs = refs
    if refs == 1:
        _set_windows_execution_state(True)
    try:
        yield
    finally:
        next_refs = max(0, getattr(_tls, "awake_refs", 1) - 1)
        _tls.awake_refs = next_refs
        if next_refs == 0:
            _set_windows_execution_state(False)


@contextmanager
def background_worker_priority():
    """Lower the current thread's OS scheduling priority so FastAPI HTTP & audio serving stay responsive."""
    if sys.platform != "win32":
        yield
        return
    handle = None
    kernel32 = None
    try:
        kernel32 = _ensure_win_kernel32_signatures()
        handle = kernel32.GetCurrentThread()
        kernel32.SetThreadPriority(handle, _THREAD_PRIORITY_BELOW_NORMAL)
    except Exception:
        handle = None
    try:
        yield
    finally:
        if handle is not None and kernel32 is not None:
            try:
                kernel32.SetThreadPriority(handle, _THREAD_PRIORITY_NORMAL)
            except Exception:
                pass


def configure_worker_cpu_threads() -> None:
    """Cap PyTorch intra/interop CPU threads once torch is actually loaded."""
    global _torch_threads_configured
    if _torch_threads_configured:
        return
    torch = sys.modules.get("torch")
    if torch is None:
        return
    with _lock:
        if _torch_threads_configured:
            return
        limit = recommended_cpu_thread_limit()
        try:
            torch.set_num_threads(limit)
        except Exception:
            pass
        try:
            torch.set_num_interop_threads(1)
        except Exception:
            pass
        _torch_threads_configured = True


async def run_in_heavy_executor(fn: Callable[..., T], *args: Any) -> T:
    """Run a heavy blocking function on the isolated worker pool with below-normal priority."""
    loop = asyncio.get_running_loop()

    def _wrapped() -> T:
        configure_worker_cpu_threads()
        with background_worker_priority():
            return fn(*args)

    return await loop.run_in_executor(_heavy_executor, _wrapped)