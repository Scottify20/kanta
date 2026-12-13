import json
import os
import stat
import sys
import threading
import time
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any, Optional

_write_lock = threading.Lock()
_REPLACE_ATTEMPTS = 8
_FILE_ATTRIBUTE_NORMAL = 0x80


def _clear_readonly_and_hidden(path: Path) -> None:
    """Best-effort clear Windows read-only/hidden attributes and POSIX write bit."""
    if sys.platform == "win32":
        try:
            import ctypes

            ctypes.windll.kernel32.SetFileAttributesW(str(path), _FILE_ATTRIBUTE_NORMAL)
        except Exception:
            pass
    try:
        os.chmod(path, stat.S_IWRITE | stat.S_IREAD)
    except OSError:
        pass


def replace_with_retry(source: Path, target: Path) -> None:
    """os.replace that tolerates the brief sharing violations and attribute locks Windows raises."""
    for attempt in range(_REPLACE_ATTEMPTS):
        try:
            os.replace(source, target)
            return
        except PermissionError:
            _clear_readonly_and_hidden(target)
            if attempt >= 1 and os.path.lexists(target):
                try:
                    os.unlink(target)
                except OSError:
                    pass
            if attempt == _REPLACE_ATTEMPTS - 1:
                raise
            time.sleep(0.05 * (attempt + 1))


def write_text_atomic(path: Path, text: str, encoding: str = "utf-8") -> None:
    """Write text to a temp file in the same directory and atomically replace the target."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with _write_lock:
        tmp_path = path.with_name(f".{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        try:
            tmp_path.write_text(text, encoding=encoding)
            replace_with_retry(tmp_path, path)
        finally:
            tmp_path.unlink(missing_ok=True)


def ensure_marker_file(path: Path) -> None:
    """Create a 0-byte marker file if absent without opening an already-present locked file."""
    if os.path.lexists(path):
        return
    write_text_atomic(path, "")


def atomic_write_json(path: Path, data: Any, indent: int | None = 2) -> None:
    """Write JSON to a temp file in the same directory and atomically replace the target."""
    payload = json.dumps(data, indent=indent, ensure_ascii=False)
    if indent is not None:
        payload += "\n"
    write_text_atomic(path, payload)


def safe_join(root: Path, relative: str) -> Optional[Path]:
    """Resolve a client-supplied relative URL path under root; None if it escapes root.

    Accepts '/' or '\\' separators and rejects drive letters, UNC and absolute paths so the
    same URL behaves identically on every OS.
    """
    if not relative or "\x00" in relative:
        return None
    normalized = relative.replace("\\", "/")
    parts = PurePosixPath(normalized).parts
    if PurePosixPath(normalized).is_absolute() or PureWindowsPath(normalized).drive:
        return None
    if any(part == ".." for part in parts):
        return None
    try:
        candidate = root.joinpath(*parts).resolve()
        return candidate if candidate.is_relative_to(root.resolve()) else None
    except (OSError, ValueError):
        return None


def safe_upload_name(filename: Optional[str], fallback: str = "upload") -> str:
    """Final path component of an uploaded filename, regardless of client OS separators."""
    name = PureWindowsPath(filename or "").name
    name = "".join(ch for ch in name if ch >= " " and ch not in '<>:"|?*').strip(". ")
    return name or fallback
