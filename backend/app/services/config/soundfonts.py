"""SoundFont (.sf2 / .sf3) catalog, download, upload, and storage under models/soundfonts/."""
from __future__ import annotations

import logging
import os
from pathlib import Path
import threading
import urllib.request
from typing import Any, Optional

from app.services.core.fsutil import safe_upload_name
from app.services.config.settings import get_model_dir

logger = logging.getLogger("uvicorn")

SOUNDFONT_DIR_NAME = "soundfonts"
SOUNDFONT_SUFFIXES = {".sf2", ".sf3", ".dls"}
MAX_SOUNDFONT_BYTES = 512 * 1024 * 1024  # 512 MB

SOUNDFONT_CATALOG: list[dict[str, Any]] = [
    {
        "id": "MuseScore_General.sf3",
        "label": "MuseScore General (SF3)",
        "description": "High-quality MIT-licensed General MIDI bank with Ogg-compressed samples (~38 MB). Crisp acoustic instruments and fast browser loading.",
        "url": "https://ftp.osuosl.org/pub/musescore/soundfont/MuseScore_General/MuseScore_General.sf3",
        "approx_mb": 38.0,
        "recommended": True,
    },
    {
        "id": "GeneralUser_GS_v1.471.sf2",
        "label": "GeneralUser GS v1.471 (SF2)",
        "description": "Classic Roland GS-compatible karaoke SoundFont (~30 MB). Warm retro karaoke-box backing tracks and strong GS drum/lead compatibility.",
        "url": "https://musical-artifacts.com/artifacts/1176/GeneralUser_GS_v1.471.sf2",
        "approx_mb": 30.0,
        "recommended": False,
    },
]

_CATALOG_BY_ID = {item["id"]: item for item in SOUNDFONT_CATALOG}
_download_lock = threading.Lock()


def soundfonts_dir(model_dir: Optional[Path] = None) -> Path:
    return (model_dir or get_model_dir()) / SOUNDFONT_DIR_NAME


def list_soundfonts(model_dir: Optional[Path] = None) -> dict[str, Any]:
    root = soundfonts_dir(model_dir)
    installed_files: dict[str, int] = {}
    if root.is_dir():
        for entry in sorted(root.iterdir(), key=lambda p: p.name.casefold()):
            if entry.is_file() and entry.suffix.lower() in SOUNDFONT_SUFFIXES:
                try:
                    installed_files[entry.name] = entry.stat().st_size
                except OSError:
                    continue

    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    for spec in SOUNDFONT_CATALOG:
        fid = spec["id"]
        seen.add(fid)
        size = installed_files.get(fid, 0)
        items.append({
            "id": fid,
            "label": spec["label"],
            "description": spec["description"],
            "approx_mb": spec["approx_mb"],
            "recommended": spec["recommended"],
            "installed": fid in installed_files,
            "size_bytes": size,
            "custom": False,
            "url": f"/api/soundfonts/file/{fid}" if fid in installed_files else None,
        })

    for fname, size in installed_files.items():
        if fname in seen:
            continue
        items.append({
            "id": fname,
            "label": Path(fname).stem,
            "description": "Custom SoundFont stored in your models/soundfonts folder.",
            "approx_mb": round(size / (1024 * 1024), 1),
            "recommended": False,
            "installed": True,
            "size_bytes": size,
            "custom": True,
            "url": f"/api/soundfonts/file/{fname}",
        })

    default_installed = next((i["id"] for i in items if i["installed"] and i["recommended"]), None)
    if default_installed is None:
        default_installed = next((i["id"] for i in items if i["installed"]), None)

    return {
        "soundfonts_dir": str(root),
        "default_soundfont": default_installed,
        "installed_count": sum(1 for i in items if i["installed"]),
        "total_bytes": sum(i["size_bytes"] for i in items if i["installed"]),
        "soundfonts": items,
    }


def download_soundfont(sf_id: str, model_dir: Optional[Path] = None) -> Path:
    spec = _CATALOG_BY_ID.get(sf_id)
    if spec is None:
        raise ValueError(f"Unknown SoundFont catalog id: '{sf_id}'")

    root = soundfonts_dir(model_dir)
    root.mkdir(parents=True, exist_ok=True)
    dest = root / sf_id
    if dest.is_file() and dest.stat().st_size > 100_000:
        return dest

    with _download_lock:
        if dest.is_file() and dest.stat().st_size > 100_000:
            return dest
        part = root / f".{sf_id}.part"
        try:
            logger.info("[SoundFonts] Downloading %s (~%.1f MB)...", sf_id, spec["approx_mb"])
            req = urllib.request.Request(spec["url"], headers={"User-Agent": "Kanta"})
            with urllib.request.urlopen(req, timeout=240) as resp, part.open("wb") as out:
                while chunk := resp.read(256 * 1024):
                    out.write(chunk)
            if part.stat().st_size < 100_000:
                raise RuntimeError("Downloaded SoundFont file is unexpectedly small.")
            os.replace(part, dest)
            logger.info("[SoundFonts] Installed %s", dest)
            return dest
        except Exception:
            part.unlink(missing_ok=True)
            raise


def save_uploaded_soundfont(filename: str, data: bytes, model_dir: Optional[Path] = None) -> Path:
    safe_name = safe_upload_name(filename, "custom.sf2")
    if Path(safe_name).suffix.lower() not in SOUNDFONT_SUFFIXES:
        raise ValueError("SoundFont must be a .sf2, .sf3, or .dls file.")
    if len(data) < 4096 or data[:4] != b"RIFF":
        raise ValueError("Invalid SoundFont file (missing RIFF header).")
    root = soundfonts_dir(model_dir)
    root.mkdir(parents=True, exist_ok=True)
    dest = (root / safe_name).resolve()
    if not dest.is_relative_to(root.resolve()):
        raise ValueError("Invalid SoundFont filename.")
    part = root / f".{safe_name}.part"
    part.write_bytes(data)
    os.replace(part, dest)
    return dest


def resolve_soundfont_file(filename: str, model_dir: Optional[Path] = None) -> Path:
    cleaned = filename.strip()
    if not cleaned or "/" in cleaned or "\\" in cleaned or ".." in cleaned:
        raise ValueError("Invalid SoundFont filename.")
    root = soundfonts_dir(model_dir).resolve()
    target = (root / cleaned).resolve()
    if not target.is_relative_to(root) or not target.is_file():
        raise FileNotFoundError(f"SoundFont '{cleaned}' is not installed.")
    return target


def delete_soundfont(filename: str, model_dir: Optional[Path] = None) -> dict[str, Any]:
    target = resolve_soundfont_file(filename, model_dir)
    size = target.stat().st_size
    target.unlink()
    return {"deleted": target.name, "freed_bytes": size}