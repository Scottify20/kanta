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
from logging.handlers import RotatingFileHandler
import multiprocessing
import os
import socket
import sys
import threading
import time
from pathlib import Path
from typing import Any

# High-frequency polling/streaming endpoints hidden from console access logs unless --verbose-access.
_QUIET_ACCESS_PATHS = (
    "/api/queue/stream",
    "/api/queue",
    "/api/status/",
    "/api/batch/active",
    "/api/setup/status",
    "/api/logs",
    "/health",
)


def _use_color() -> bool:
    if os.environ.get("NO_COLOR"):
        return False
    if os.environ.get("FORCE_COLOR"):
        return True
    return bool(getattr(sys.stdout, "isatty", lambda: False)())


class _ConsoleFormatter(logging.Formatter):
    _LEVEL_COLORS = {
        logging.DEBUG: "\x1b[90m",
        logging.INFO: "\x1b[36m",
        logging.WARNING: "\x1b[33m",
        logging.ERROR: "\x1b[31m",
        logging.CRITICAL: "\x1b[1;31m",
    }
    _RESET = "\x1b[0m"
    _DIM = "\x1b[90m"

    def __init__(self, use_color: bool) -> None:
        super().__init__(datefmt="%H:%M:%S")
        self._color = use_color

    def format(self, record: logging.LogRecord) -> str:
        ts = self.formatTime(record, self.datefmt)
        level = record.levelname[:5].ljust(5)
        name = record.name
        if name.startswith("app.services."):
            name = name[len("app.services.") :]
        elif name.startswith("app.routes."):
            name = name[len("app.routes.") :]
        elif name.startswith("audio_separator."):
            name = "audio-sep"
        msg = record.getMessage()
        if record.exc_info:
            msg = f"{msg}\n{self.formatException(record.exc_info)}"
        if not self._color:
            return f"{ts} {level} [{name}] {msg}"
        col = self._LEVEL_COLORS.get(record.levelno, "")
        return f"{self._DIM}{ts}{self._RESET} {col}{level}{self._RESET} {self._DIM}[{name}]{self._RESET} {msg}"


class _QuietAccessFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args
        if isinstance(args, tuple) and len(args) >= 5:
            path = str(args[2])
            status_str = str(args[4])
            status = int(status_str) if status_str.isdigit() else 200
            if status < 400 and any(path.startswith(prefix) for prefix in _QUIET_ACCESS_PATHS):
                return False
        return True


def _ensure_streams() -> None:
    """Windowed/frozen builds can start with stdout/stderr unset, which breaks logging."""
    if sys.stdout is not None and sys.stderr is not None:
        return
    from app.services.paths import get_data_dir

    log_dir = get_data_dir() / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    stream = open(log_dir / "backend.log", "a", encoding="utf-8", buffering=1)
    if sys.stdout is None:
        sys.stdout = stream
    if sys.stderr is None:
        sys.stderr = stream


def _configure_logging(*, verbose_access: bool = False) -> dict[str, Any]:
    """Configure readable console logs + rotating file log at <data dir>/logs/kanta.log."""
    from app.services.paths import get_data_dir

    log_dir = get_data_dir() / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    file_handler = RotatingFileHandler(
        log_dir / "kanta.log", maxBytes=2_000_000, backupCount=3, encoding="utf-8"
    )
    file_handler.setFormatter(
        logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s")
    )

    console_handler = logging.StreamHandler(sys.stdout)
    console_handler.setFormatter(_ConsoleFormatter(_use_color()))

    root = logging.getLogger()
    root.setLevel(logging.INFO)
    root.handlers.clear()
    root.addHandler(console_handler)
    root.addHandler(file_handler)

    access_logger = logging.getLogger("uvicorn.access")
    access_logger.handlers.clear()
    access_logger.propagate = True
    if not verbose_access:
        access_logger.addFilter(_QuietAccessFilter())

    for noisy in ("httpx", "httpcore"):
        logging.getLogger(noisy).setLevel(logging.WARNING)

    return {
        "version": 1,
        "disable_existing_loggers": False,
        "loggers": {
            "uvicorn": {"level": "INFO", "propagate": True, "handlers": []},
            "uvicorn.error": {"level": "INFO", "propagate": True, "handlers": []},
            "uvicorn.access": {"level": "INFO", "propagate": True, "handlers": []},
        },
    }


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


def main() -> None:
    multiprocessing.freeze_support()  # must run before anything spawns workers when frozen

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

    _ensure_streams()
    log_config = _configure_logging(verbose_access=args.verbose_access)

    parent_pid = os.environ.get("KANTA_PARENT_PID", "").strip()
    if parent_pid.isdigit():
        _watch_parent(int(parent_pid))

    import uvicorn

    if args.reload and not getattr(sys, "frozen", False):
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