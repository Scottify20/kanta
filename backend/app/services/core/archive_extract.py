"""Safe multi-format archive extraction (.zip, .rar, .7z, .tar.*) with zero extra Python dependencies."""
from __future__ import annotations

import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import zipfile
from typing import Optional

ARCHIVE_SUFFIXES = (
    ".tar.gz",
    ".tar.bz2",
    ".tar.xz",
    ".zip",
    ".rar",
    ".7z",
    ".tar",
    ".tgz",
    ".tbz2",
    ".txz",
)

TAR_SUFFIXES = (".tar", ".tar.gz", ".tgz", ".tar.bz2", ".tbz2", ".tar.xz", ".txz")

DEFAULT_MAX_EXTRACT_BYTES = 8 * 1024 * 1024 * 1024  # 8 GB safety ceiling
DEFAULT_MAX_EXTRACT_FILES = 150_000


class _ArchiveLimitError(RuntimeError):
    """Raised when an archive exceeds safety file-count or byte limits."""


def is_archive_filename(filename: Optional[str]) -> bool:
    if not filename:
        return False
    low = filename.strip().lower()
    return any(low.endswith(ext) for ext in ARCHIVE_SUFFIXES)


def is_zip_filename(filename: Optional[str]) -> bool:
    return bool(filename) and filename.strip().lower().endswith(".zip")


def is_tar_filename(filename: Optional[str]) -> bool:
    if not filename:
        return False
    low = filename.strip().lower()
    return any(low.endswith(ext) for ext in TAR_SUFFIXES)


def _find_7z() -> Optional[str]:
    found = shutil.which("7z") or shutil.which("7za") or shutil.which("7zz")
    if found:
        return found
    if sys.platform == "win32":
        for root in (
            os.environ.get("ProgramFiles", r"C:\Program Files"),
            os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"),
        ):
            cand = Path(root) / "7-Zip" / "7z.exe"
            if cand.is_file():
                return str(cand)
    return None


def _find_bsdtar() -> Optional[str]:
    if sys.platform == "win32":
        sys_tar = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "tar.exe"
        if sys_tar.is_file():
            return str(sys_tar)
    return shutil.which("bsdtar") or shutil.which("tar")


def _safe_target_path(dest_root: Path, member_name: str) -> Optional[Path]:
    clean = member_name.replace("\\", "/").lstrip("/")
    if not clean or clean.endswith("/"):
        return None
    parts = [p for p in clean.split("/") if p and p != "."]
    if not parts or any(p == ".." for p in parts):
        return None
    # Strip Windows drive prefixes like "C:" if embedded in bad archives
    if ":" in parts[0]:
        parts[0] = parts[0].replace(":", "_")
    target = (dest_root / Path(*parts)).resolve()
    if not target.is_relative_to(dest_root):
        return None
    return target


def _collect_safe_files(
    dest_root: Path,
    *,
    max_bytes: int,
    max_files: int,
) -> list[Path]:
    files: list[Path] = []
    total_bytes = 0
    for root, _dirs, filenames in os.walk(dest_root, followlinks=False):
        for fname in filenames:
            p = Path(root) / fname
            if p.is_symlink():
                p.unlink(missing_ok=True)
                continue
            resolved = p.resolve()
            if not resolved.is_relative_to(dest_root):
                continue
            try:
                sz = resolved.stat().st_size
            except OSError:
                continue
            total_bytes += sz
            if len(files) >= max_files:
                raise RuntimeError(f"Archive exceeds maximum file limit ({max_files:,} files).")
            if total_bytes > max_bytes:
                raise RuntimeError("Archive exceeds maximum safe extracted size.")
            files.append(resolved)
    files.sort(key=lambda item: str(item).casefold())
    return files


def _run_external_extractor(cmd: list[str]) -> tuple[bool, str]:
    kwargs: dict[str, object] = {
        "capture_output": True,
        "text": True,
        "timeout": 600,
    }
    if sys.platform == "win32":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        res = subprocess.run(cmd, **kwargs)  # type: ignore[arg-type]
    except Exception as exc:
        return False, str(exc)
    if res.returncode == 0:
        return True, ""
    err = (res.stderr or res.stdout or f"exit code {res.returncode}").strip()
    return False, err


def extract_archive_to_dir(
    archive_path: Path,
    dest_dir: Path,
    *,
    max_bytes: int = DEFAULT_MAX_EXTRACT_BYTES,
    max_files: int = DEFAULT_MAX_EXTRACT_FILES,
) -> list[Path]:
    """
    Safely extract .zip, .rar, .7z, or .tar.* into `dest_dir` and return all extracted file paths.
    Falls back across stdlib zipfile/tarfile -> 7-Zip -> Windows/libarchive tar -> unrar/unar.
    """
    dest_root = dest_dir.resolve()
    dest_root.mkdir(parents=True, exist_ok=True)
    name = archive_path.name
    errors: list[str] = []

    # 1. Standard ZIP via Python zipfile (fast, pure stdlib).
    if is_zip_filename(name):
        try:
            extracted: list[Path] = []
            total_bytes = 0
            with zipfile.ZipFile(archive_path, "r") as zf:
                for info in zf.infolist():
                    if info.is_dir():
                        continue
                    target = _safe_target_path(dest_root, info.filename)
                    if target is None:
                        continue
                    if len(extracted) >= max_files:
                        raise _ArchiveLimitError(
                            f"Archive exceeds maximum file limit ({max_files:,} files)."
                        )
                    total_bytes += max(0, info.file_size)
                    if total_bytes > max_bytes:
                        raise _ArchiveLimitError("Archive exceeds maximum safe extracted size.")
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with zf.open(info, "r") as src, target.open("wb") as dst:
                        shutil.copyfileobj(src, dst, length=256 * 1024)
                    extracted.append(target)
            return extracted
        except _ArchiveLimitError:
            raise
        except (zipfile.BadZipFile, NotImplementedError, RuntimeError) as exc:
            # Deflate64 / LZMA / Zstd zips raise NotImplementedError in stdlib zipfile; fall through to 7z/tar.
            errors.append(f"zipfile: {exc}")
            for child in list(dest_root.iterdir()):
                if child.is_dir():
                    shutil.rmtree(child, ignore_errors=True)
                else:
                    child.unlink(missing_ok=True)

    # 2. Standard TAR / TAR.GZ / TAR.BZ2 / TAR.XZ via Python tarfile.
    if is_tar_filename(name):
        try:
            extracted = []
            total_bytes = 0
            with tarfile.open(archive_path, "r:*") as tf:
                for member in tf.getmembers():
                    if not member.isfile():
                        continue
                    target = _safe_target_path(dest_root, member.name)
                    if target is None:
                        continue
                    if len(extracted) >= max_files:
                        raise RuntimeError(f"Archive exceeds maximum file limit ({max_files:,} files).")
                    total_bytes += max(0, member.size)
                    if total_bytes > max_bytes:
                        raise RuntimeError("Archive exceeds maximum safe extracted size.")
                    src_f = tf.extractfile(member)
                    if src_f is None:
                        continue
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with src_f, target.open("wb") as dst:
                        shutil.copyfileobj(src_f, dst, length=256 * 1024)
                    extracted.append(target)
            return extracted
        except (tarfile.TarError, OSError) as exc:
            errors.append(f"tarfile: {exc}")

    # 3. External extractors for .rar, .7z, and exotic .zip compression methods.
    attempts: list[tuple[str, list[str]]] = []
    seven_z = _find_7z()
    if seven_z:
        attempts.append(("7z", [seven_z, "x", "-y", "-p-", f"-o{dest_root}", "--", str(archive_path)]))
    bsdtar = _find_bsdtar()
    if bsdtar:
        attempts.append(("tar", [bsdtar, "-xf", str(archive_path), "-C", str(dest_root)]))
    if name.lower().endswith(".rar"):
        unrar = shutil.which("unrar")
        if unrar:
            attempts.append(("unrar", [unrar, "x", "-o+", "-p-", str(archive_path), str(dest_root) + os.sep]))
    unar = shutil.which("unar")
    if unar:
        attempts.append(("unar", [unar, "-f", "-o", str(dest_root), str(archive_path)]))

    for label, cmd in attempts:
        ok, err = _run_external_extractor(cmd)
        if ok:
            return _collect_safe_files(dest_root, max_bytes=max_bytes, max_files=max_files)
        errors.append(f"{label}: {err}")
        for child in list(dest_root.iterdir()):
            if child.is_dir():
                shutil.rmtree(child, ignore_errors=True)
            else:
                child.unlink(missing_ok=True)

    detail = "; ".join(errors) if errors else "no compatible archive extractor found (install 7-Zip or use .zip)"
    raise RuntimeError(f"Could not extract archive '{name}': {detail}")