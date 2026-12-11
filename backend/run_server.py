"""Entrypoint for running the Kanta backend in dev or as a Tauri desktop sidecar.

    python run_server.py                  # 127.0.0.1:8004
    python run_server.py --port 8123
    python run_server.py --reload         # development only, watches app/
    python run_server.py --verbose-access # include high-frequency polling access logs

Environment: KANTA_HOST, KANTA_PORT, KANTA_DATA_DIR, KANTA_FFMPEG, KANTA_PARENT_PID
(exits automatically when the parent process disappears so the sidecar never outlives the app).
"""
from __future__ import annotations

import argparse
import errno
import logging
import logging.config
import multiprocessing
import os
import socket
import sys
import threading
import time
from pathlib import Path
from typing import Any

# Keep Windows DLL directory handles alive for the lifetime of the process.
_DLL_DIR_HANDLES: list[Any] = []


def _configure_frozen_dll_paths() -> None:
    """Register PyInstaller bundle DLL directories before torch or onnxruntime loads."""
    meipass = getattr(sys, "_MEIPASS", None)
    if not meipass:
        return

    base = Path(meipass)
    candidates: list[Path] = [
        base,
        base / "torch" / "lib",
        base / "onnxruntime" / "capi",
    ]
    nvidia_dir = base / "nvidia"
    if nvidia_dir.is_dir():
        candidates.extend(sorted(nvidia_dir.rglob("bin")))
        candidates.extend(sorted(nvidia_dir.rglob("lib")))

    seen: set[str] = set()
    added: list[str] = []
    for folder in candidates:
        if not folder.is_dir():
            continue
        text = str(folder)
        key = text.lower() if sys.platform == "win32" else text
        if key in seen:
            continue
        seen.add(key)
        added.append(text)
        if hasattr(os, "add_dll_directory"):
            try:
                _DLL_DIR_HANDLES.append(os.add_dll_directory(text))
            except OSError:
                pass

    if added:
        existing_path = os.environ.get("PATH", "")
        os.environ["PATH"] = os.pathsep.join(added) + (
            os.pathsep + existing_path if existing_path else ""
        )


def _ensure_streams() -> None:
    """Windowed/frozen builds can start with stdout/stderr unset, which breaks logging."""
    if sys.stdout is not None and sys.stderr is not None:
        for stream in (sys.stdout, sys.stderr):
            reconfigure = getattr(stream, "reconfigure", None)
            if callable(reconfigure):
                try:
                    reconfigure(line_buffering=True)
                except (OSError, ValueError, TypeError):
                    pass
        return
    from app.services.core.paths import get_data_dir

    log_dir = get_data_dir() / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    stream = open(log_dir / "backend.log", "a", encoding="utf-8", buffering=1)
    if sys.stdout is None:
        sys.stdout = stream
    if sys.stderr is None:
        sys.stderr = stream


def _configure_logging(*, verbose_access: bool = False) -> dict[str, Any]:
    """Configure readable console logs + rotating file log at <data dir>/logs/kanta.log."""
    from app.services.core.paths import get_data_dir

    log_dir = get_data_dir() / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    log_file = str(log_dir / "kanta.log")

    # Self-contained dictConfig so uvicorn's spawned --reload child on Windows inherits
    # colored console formatting and quiet polling filters identically.
    access_filters = [] if verbose_access else ["quiet_access"]

    config: dict[str, Any] = {
        "version": 1,
        "disable_existing_loggers": False,
        "filters": {
            "quiet_access": {
                "()": "app.services.core.log_buffer.QuietAccessFilter",
            },
        },
        "formatters": {
            "console": {
                "()": "app.services.core.log_buffer.ConsoleFormatter",
            },
            "file": {
                "format": "%(asctime)s %(levelname)s %(name)s: %(message)s",
            },
        },
        "handlers": {
            "console": {
                "class": "logging.StreamHandler",
                "stream": "ext://sys.stdout",
                "formatter": "console",
                "level": "INFO",
            },
            "file": {
                "class": "logging.handlers.RotatingFileHandler",
                "filename": log_file,
                "maxBytes": 2_000_000,
                "backupCount": 3,
                "encoding": "utf-8",
                "formatter": "file",
                "level": "INFO",
            },
        },
        "root": {
            "level": "INFO",
            "handlers": ["console", "file"],
        },
        "loggers": {
            "uvicorn": {"level": "DEBUG", "propagate": True, "handlers": []},
            "uvicorn.error": {"level": "INFO", "propagate": True, "handlers": []},
            "uvicorn.access": {
                "level": "INFO",
                "propagate": True,
                "handlers": [],
                "filters": access_filters,
            },
            "httpx": {"level": "WARNING", "propagate": True, "handlers": []},
            "httpcore": {"level": "WARNING", "propagate": True, "handlers": []},
        },
    }

    logging.config.dictConfig(config)
    return config


def _pid_alive(pid: int) -> bool:
    if sys.platform == "win32":
        import ctypes

        kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
        handle = kernel32.OpenProcess(0x1000, False, pid)
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            kernel32.GetExitCodeProcess(handle, ctypes.byref(code))
            return code.value == 259  # STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _watch_parent(pid: int) -> None:
    def watch() -> None:
        while _pid_alive(pid):
            time.sleep(2)
        os._exit(0)

    threading.Thread(target=watch, name="parent-watchdog", daemon=True).start()


def _bind_desktop_socket(host: str, port: int) -> socket.socket:
    def bind(candidate: int) -> socket.socket:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            if sys.platform == "win32":
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            sock.bind((host, candidate))
            return sock
        except OSError:
            sock.close()
            raise

    try:
        return bind(port)
    except OSError as exc:
        if exc.errno != errno.EADDRINUSE:
            raise
        logging.warning("Backend port %s is in use; selecting an available port.", port)
        return bind(0)


def _preimport_frozen_torch() -> None:
    """Initialize PyTorch once on the main thread before onnxruntime or FastAPI worker threads."""
    if not getattr(sys, "frozen", False):
        return
    from app.services.core.hardware import get_torch_import_error, import_torch_safe

    torch_mod = import_torch_safe()
    if torch_mod is not None:
        logging.info(
            "PyTorch ready: %s (CUDA build: %s, CUDA available: %s)",
            getattr(torch_mod, "__version__", "unknown"),
            getattr(getattr(torch_mod, "version", None), "cuda", None) or "none",
            bool(torch_mod.cuda.is_available()),
        )
    else:
        logging.error("PyTorch failed to initialize at startup: %s", get_torch_import_error())


def main() -> None:
    multiprocessing.freeze_support()  # must run before anything spawns workers when frozen
    _configure_frozen_dll_paths()

    parser = argparse.ArgumentParser(description="Kanta backend server")
    parser.add_argument("--host", default=os.environ.get("KANTA_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("KANTA_PORT", "8004")))
    parser.add_argument("--reload", action="store_true", help="auto-reload on app/ changes (dev only)")
    parser.add_argument(
        "--verbose-access",
        action="store_true",
        default=os.environ.get("KANTA_VERBOSE_ACCESS") == "1",
        help="log every polling HTTP request to console",
    )
    args = parser.parse_args()

    backend_root = Path(__file__).resolve().parent
    if not getattr(sys, "frozen", False):
        sys.path.insert(0, str(backend_root))
    os.environ.setdefault("PYTHONUTF8", "1")

    reload_mode = bool(args.reload and not getattr(sys, "frozen", False))
    _ensure_streams()
    log_config = _configure_logging(verbose_access=args.verbose_access)

    parent_pid = os.environ.get("KANTA_PARENT_PID", "").strip()
    if parent_pid.isdigit():
        _watch_parent(int(parent_pid))

    if os.environ.get("KANTA_PREIMPORT_TORCH") == "1":
        _preimport_frozen_torch()

    import uvicorn

    if reload_mode:
        uvicorn.run(
            "app.main:app",
            host=args.host,
            port=args.port,
            reload=True,
            reload_dirs=[str(backend_root / "app")],
            log_config=log_config,
        )
        return

    # Import the app object directly so PyInstaller's analysis bundles it.
    from app.main import app

    if os.environ.get("KANTA_DESKTOP_PORT_DISCOVERY") == "1":
        if args.host != "127.0.0.1":
            raise ValueError("Desktop port discovery requires host 127.0.0.1")
        with _bind_desktop_socket(args.host, args.port) as sock:
            bound_port = sock.getsockname()[1]
            print(f"KANTA_BACKEND_PORT={bound_port}", flush=True)
            config = uvicorn.Config(
                app,
                host=args.host,
                port=bound_port,
                log_level="info",
                log_config=log_config,
            )
            uvicorn.Server(config).run(sockets=[sock])
        return

    uvicorn.run(
        app,
        host=args.host,
        port=args.port,
        reload=False,
        log_level="info",
        log_config=log_config,
    )


if __name__ == "__main__":
    main()