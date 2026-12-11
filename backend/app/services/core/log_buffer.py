"""In-memory categorized ring buffer for backend + frontend logs, served to the Developer Logs window."""
from __future__ import annotations

from collections import deque
import itertools
import logging
import os
import re
import sys
import threading
import time
from typing import Any, Iterable, Optional

MAX_ENTRIES = 4000
MAX_MESSAGE_CHARS = 8000
MAX_CLIENT_BATCH = 50

# High-frequency polling & static media routes suppressed from routine INFO/console access logs when status < 400.
QUIET_ACCESS_PREFIXES = (
    "/api/queue/stream",
    "/api/queue",
    "/api/party-remote/now-playing",
    "/api/party-remote/host-stream",
    "/rapi/stream",
    "/rapi/cover/",
    "/api/status/",
    "/api/batch/active",
    "/api/setup/status",
    "/api/logs",
    "/api/artists/photo/",
    "/media/",
    "/media-roots/",
    "/media-midi/",
    "/health",
    "/favicon.ico",
)

NOISY_THIRD_PARTY_LOGGERS = (
    "httpx",
    "httpcore",
    "urllib3",
    "watchfiles",
    "multipart",
    "PIL",
    "numba",
    "matplotlib",
    "charset_normalizer",
)

_CONSOLE_PREFIX_RE = re.compile(r"^\d{2}:\d{2}:\d{2}\s+(?:DEBUG|INFO|WARNI|ERROR|CRITI)\s+\[")
_ACCESS_TEXT_RE = re.compile(r'"(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+([^"\s]+)\s+HTTP/[^"]+"\s+(\d{3})')
_TAG_PREFIX_RE = re.compile(r"^\[([A-Za-z0-9_.\- /]+)\]")

_entries: deque[dict[str, Any]] = deque(maxlen=MAX_ENTRIES)
_lock = threading.Lock()
_ids = itertools.count(1)
_last_id = 0
_installed = False


def _use_console_color() -> bool:
    if os.environ.get("NO_COLOR"):
        return False
    if os.environ.get("FORCE_COLOR"):
        return True
    return bool(getattr(sys.stdout, "isatty", lambda: False)())


class ConsoleFormatter(logging.Formatter):
    """Readable colorized terminal formatter importable by uvicorn's --reload child processes."""

    _LEVEL_COLORS = {
        logging.DEBUG: "\x1b[90m",
        logging.INFO: "\x1b[36m",
        logging.WARNING: "\x1b[33m",
        logging.ERROR: "\x1b[31m",
        logging.CRITICAL: "\x1b[1;31m",
    }
    _RESET = "\x1b[0m"
    _DIM = "\x1b[90m"

    def __init__(self, use_color: Optional[bool] = None) -> None:
        super().__init__(datefmt="%H:%M:%S")
        self._color = _use_console_color() if use_color is None else use_color

    def format(self, record: logging.LogRecord) -> str:
        ts = self.formatTime(record, self.datefmt)
        level = record.levelname[:5].ljust(5)
        name = _shorten_source(record.name)
        msg = record.getMessage()
        if record.exc_info:
            msg = f"{msg}\n{self.formatException(record.exc_info)}"
        if not self._color:
            return f"{ts} {level} [{name}] {msg}"
        col = self._LEVEL_COLORS.get(record.levelno, "")
        return f"{self._DIM}{ts}{self._RESET} {col}{level}{self._RESET} {self._DIM}[{name}]{self._RESET} {msg}"


def _parse_access_record(record: logging.LogRecord) -> Optional[tuple[str, str, int]]:
    """Extract (method, path, status_code) from a uvicorn.access LogRecord."""
    args = record.args
    if isinstance(args, tuple) and len(args) >= 5:
        method = str(args[1]).upper()
        path = str(args[2])
        status_raw = str(args[4])
        status = int(status_raw) if status_raw.isdigit() else 200
        return method, path, status
    match = _ACCESS_TEXT_RE.search(record.getMessage())
    if match:
        return match.group(1).upper(), match.group(2), int(match.group(3))
    return None


class QuietAccessFilter(logging.Filter):
    """Suppress high-frequency 2xx/3xx polling & CORS preflight access noise from console logs."""

    def filter(self, record: logging.LogRecord) -> bool:
        parsed = _parse_access_record(record)
        if parsed is None:
            return True
        method, path, status = parsed
        if status >= 400:
            return True
        if method == "OPTIONS":
            return False
        if any(path.startswith(prefix) for prefix in QUIET_ACCESS_PREFIXES):
            return False
        return True


def _shorten_source(source: str) -> str:
    name = (source or "kanta").strip()
    if name.startswith("app.services."):
        return name[len("app.services.") :]
    if name.startswith("app.routes."):
        return "route." + name[len("app.routes.") :]
    if name.startswith("audio_separator."):
        return "audio-sep"
    return name or "kanta"


def _classify_category(source: str, message: str, origin: str) -> str:
    src = source.lower()
    msg_head = message[:160].lower()
    tag_match = _TAG_PREFIX_RE.match(message.strip())
    tag = tag_match.group(1).lower() if tag_match else ""
    combined = f"{src} {tag} {msg_head}"

    if src == "uvicorn.access" or src.endswith(".http") or tag == "http":
        return "api"
    if any(k in combined for k in ("lyric", "ttml", "lrc", "blyrics", "translit", "autosync", "auto-sync")):
        return "lyrics"
    if any(k in combined for k in ("midi", "soundfont", "sf2", "sf3", "melody", "spessa", "kar")):
        return "midi"
    if any(
        k in combined
        for k in (
            "audio",
            "separator",
            "separation",
            "audio-sep",
            "stem",
            "vocal",
            "pitch",
            "replaygain",
            "mic",
            "demucs",
            "roformer",
            "onnx",
            "torch",
            "cuda",
            "ffmpeg",
        )
    ):
        return "audio"
    if any(
        k in combined
        for k in (
            "library",
            "artist",
            "cover",
            "metadata",
            "batch",
            "playlist",
            "catalog",
            "search",
            "tag",
        )
    ):
        return "library"
    if any(k in combined for k in ("queue", "archive", "upload", "task", "enrich")):
        return "queue"
    if origin == "frontend":
        return "ui"
    return "system"


def _normalize_level(level: str) -> str:
    upper = (level or "INFO").strip().upper()
    if upper in ("DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL", "MARKER"):
        return upper
    if upper == "WARN":
        return "WARNING"
    if upper == "LOG":
        return "INFO"
    return "INFO"


def add(
    level: str,
    source: str,
    message: str,
    *,
    origin: str = "backend",
    category: Optional[str] = None,
    ts: Optional[float] = None,
) -> dict[str, Any]:
    global _last_id
    clean_level = _normalize_level(level)
    clean_origin = "frontend" if origin == "frontend" else "backend"
    clean_source = _shorten_source(source)
    clean_message = (message or "").strip()[:MAX_MESSAGE_CHARS]
    clean_category = category or _classify_category(clean_source, clean_message, clean_origin)
    timestamp = float(ts) if isinstance(ts, (int, float)) and ts > 0 else time.time()

    with _lock:
        entry_id = next(_ids)
        _last_id = entry_id
        entry = {
            "id": entry_id,
            "ts": timestamp,
            "level": clean_level,
            "source": clean_source,
            "origin": clean_origin,
            "category": clean_category,
            "message": clean_message,
        }
        _entries.append(entry)
    return entry


def add_marker(label: str = "") -> dict[str, Any]:
    text = label.strip() or "Debug marker"
    return add("MARKER", "marker", text, origin="backend", category="system")


def add_client_entries(items: Iterable[dict[str, Any]]) -> int:
    count = 0
    for item in items:
        if count >= MAX_CLIENT_BATCH:
            break
        if not isinstance(item, dict):
            continue
        message = str(item.get("message") or "").strip()
        if not message:
            continue
        level = str(item.get("level") or "INFO")
        source = str(item.get("source") or "frontend")
        category = item.get("category")
        ts = item.get("ts")
        add(
            level,
            source,
            message,
            origin="frontend",
            category=str(category) if isinstance(category, str) and category else None,
            ts=float(ts) if isinstance(ts, (int, float)) else None,
        )
        count += 1
    return count


def read(after: int = 0, limit: int = 1000) -> list[dict[str, Any]]:
    with _lock:
        if _last_id <= after or not _entries:
            return []
        newer = [entry for entry in _entries if entry["id"] > after]
    return newer[-limit:]


def clear() -> None:
    with _lock:
        _entries.clear()


class _BufferHandler(logging.Handler):
    """Captures all useful backend logs cleanly without duplicating propagated records."""

    def emit(self, record: logging.LogRecord) -> None:
        try:
            if getattr(record, "_kanta_buffered", False):
                return
            setattr(record, "_kanta_buffered", True)

            # Skip low-level noise from third-party libraries unless warning/error.
            top_pkg = record.name.split(".", 1)[0]
            if top_pkg in NOISY_THIRD_PARTY_LOGGERS and record.levelno < logging.WARNING:
                return

            if record.name == "uvicorn.access":
                parsed = _parse_access_record(record)
                if parsed is not None:
                    method, path, status = parsed
                    if path.startswith("/api/logs"):
                        return
                    if status < 400 and method == "OPTIONS":
                        return
                    if status < 400 and any(path.startswith(p) for p in QUIET_ACCESS_PREFIXES):
                        return

                    if status >= 500:
                        level = "ERROR"
                    elif status >= 400:
                        level = "WARNING"
                    elif method in ("POST", "PUT", "PATCH", "DELETE"):
                        level = "INFO"
                    else:
                        # Routine 2xx GET reads live at DEBUG so default INFO stays concise & high-signal.
                        level = "DEBUG"
                    add(level, "api", f"{method} {path} → {status}", origin="backend", category="api")
                    return

            message = record.getMessage()
            if record.exc_info:
                message = f"{message}\n{logging.Formatter().formatException(record.exc_info)}"
            if not message.strip():
                return

            add(record.levelname, record.name, message, origin="backend")
        except Exception:
            self.handleError(record)


class _StreamTee:
    """Thread-safe mirror of direct stdout/stderr prints and tqdm output into the buffer."""

    def __init__(self, stream: Any, source: str, level: str) -> None:
        self._stream = stream
        self._source = source
        self._level = level
        self._pending = ""
        self._write_lock = threading.Lock()

    def write(self, text: str) -> int:
        if not text:
            return 0
        lines_to_log: list[str] = []
        written: int = len(text)
        with self._write_lock:
            try:
                res = self._stream.write(text)
                if res is not None:
                    written = res
                if "\n" in text or "\r" in text:
                    self._stream.flush()
            except OSError:
                pass
            self._pending += text
            while "\n" in self._pending:
                line, self._pending = self._pending.split("\n", 1)
                line = line.rsplit("\r", 1)[-1].rstrip()
                if line and not _CONSOLE_PREFIX_RE.match(line):
                    lines_to_log.append(line)
            if len(self._pending) > 4096:
                self._pending = self._pending[-1024:]
        for line in lines_to_log:
            add(self._level, self._source, line, origin="backend")
        return written

    def flush(self) -> None:
        with self._write_lock:
            try:
                self._stream.flush()
            except OSError:
                pass

    def __getattr__(self, name: str) -> Any:
        return getattr(self._stream, name)


def _enable_line_buffering(stream: Any) -> None:
    reconfigure = getattr(stream, "reconfigure", None)
    if callable(reconfigure):
        try:
            reconfigure(line_buffering=True, write_through=True)
        except (OSError, ValueError, TypeError):
            try:
                reconfigure(line_buffering=True)
            except (OSError, ValueError, TypeError):
                pass


def install() -> None:
    """Attach the buffer handler to the logging tree and tee stdout/stderr; safe to call repeatedly."""
    global _installed
    handler = _BufferHandler(level=logging.DEBUG)
    root = logging.getLogger()
    if not any(isinstance(existing, _BufferHandler) for existing in root.handlers):
        root.addHandler(handler)

    # Allow DEBUG records from Kanta's app.* and uvicorn loggers to reach _BufferHandler
    # while keeping console/file handlers at INFO so the terminal stays clean.
    root.setLevel(logging.DEBUG)
    logging.getLogger("app").setLevel(logging.DEBUG)
    logging.getLogger("uvicorn").setLevel(logging.DEBUG)
    logging.getLogger("uvicorn.error").setLevel(logging.INFO)
    logging.getLogger("uvicorn.access").setLevel(logging.INFO)
    for noisy in NOISY_THIRD_PARTY_LOGGERS:
        logging.getLogger(noisy).setLevel(logging.WARNING)

    for name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
        lgr = logging.getLogger(name)
        if not lgr.propagate and not any(isinstance(h, _BufferHandler) for h in lgr.handlers):
            lgr.addHandler(handler)

    if _installed:
        return
    _installed = True
    if sys.stdout is not None:
        _enable_line_buffering(sys.stdout)
        sys.stdout = _StreamTee(sys.stdout, "stdout", "INFO")
    if sys.stderr is not None:
        _enable_line_buffering(sys.stderr)
        sys.stderr = _StreamTee(sys.stderr, "stderr", "WARNING")
    add("INFO", "kanta", "Developer log capture ready", origin="backend", category="system")