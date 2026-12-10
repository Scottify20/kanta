"""Large runtime assets (ffmpeg, separation models) that are fetched during setup or on demand."""
from __future__ import annotations

import io
import os
import platform
import shutil
import stat
import sys
import tarfile
import threading
import urllib.request
import zipfile
from pathlib import Path
from typing import Any, Callable, Optional

from app.services.config.model_registry import (
    BS_ROFORMER_1296_MODEL,
    BS_ROFORMER_MODEL,
    DEMUCS_4S_MODEL,
    DEMUCS_6S_MODEL,
    KARAOKE_BECRUILY_MODEL,
    KARAOKE_GABOX_MODEL,
    KARAOKE_GABOX_V2_MODEL,
    KARAOKE_MDX_MODEL,
    KARAOKE_ROFORMER_MODEL,
    KIM_VOCAL_2_MODEL,
    MDX23C_HQ_MODEL,
    MDX_HQ3_MODEL,
    MDX_HQ4_MODEL,
    MDX_VOC_FT_MODEL,
    MEL_ROFORMER_KIM_MODEL,
    MEL_ROFORMER_MODEL,
)
from app.services.core.paths import configure_environment, ffmpeg_path, get_data_dir, seed_bundled_models
from app.services.config.settings import (
    OUTPUT_MODES,
    get_inference_device,
    get_model_dir,
    get_output_mode,
    get_separation_quality,
    resolve_demucs_model,
    resolve_karaoke_split_model,
    resolve_primary_separation,
)

DEMUCS_WEIGHT_BY_MODEL: dict[str, str] = {
    DEMUCS_6S_MODEL: "5c90dfd2-34c22ccb.th",
    DEMUCS_4S_MODEL: "955717e8-8726e21a.th",
}

# Approximate download sizes in bytes for accurate setup UI previews and progress calculation.
SIZE_FFMPEG = 100_000_000
MODEL_APPROX_BYTES: dict[str, int] = {
    KIM_VOCAL_2_MODEL: 67_000_000,
    MDX_HQ3_MODEL: 66_000_000,
    MDX_HQ4_MODEL: 60_000_000,
    MDX_VOC_FT_MODEL: 67_000_000,
    KARAOKE_MDX_MODEL: 31_000_000,
    MDX23C_HQ_MODEL: 430_000_000,
    MEL_ROFORMER_KIM_MODEL: 913_000_000,
    MEL_ROFORMER_MODEL: 1_010_000_000,
    BS_ROFORMER_1296_MODEL: 640_000_000,
    BS_ROFORMER_MODEL: 640_000_000,
    KARAOKE_ROFORMER_MODEL: 913_000_000,
    KARAOKE_GABOX_V2_MODEL: 913_000_000,
    KARAOKE_GABOX_MODEL: 913_000_000,
    KARAOKE_BECRUILY_MODEL: 1_720_000_000,
    DEMUCS_6S_MODEL: 56_000_000,
    DEMUCS_4S_MODEL: 84_000_000,
    "5c90dfd2-34c22ccb.th": 56_000_000,
    "955717e8-8726e21a.th": 84_000_000,
}
DEFAULT_MODEL_APPROX_BYTES = 500_000_000

FFMPEG_URLS = {
    "win32": "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip",
    "linux": "https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz",
}

_lock = threading.Lock()
_job: dict[str, Any] = {
    "running": False,
    "step": "",
    "detail": "",
    "progress": 0.0,
    "error": "",
    "finished": False,
    "mode": None,
}


def ffmpeg_downloadable() -> bool:
    return sys.platform in FFMPEG_URLS and platform.machine().lower() in ("amd64", "x86_64")


def ffmpeg_available() -> bool:
    path = ffmpeg_path()
    return Path(path).is_file() or shutil.which(path) is not None


def _normalize_mode(mode: Optional[str]) -> str:
    if mode in OUTPUT_MODES:
        return str(mode)
    return get_output_mode()


def _primary_required_files(
    device: Optional[str] = None,
    separation_quality: Optional[str] = None,
) -> tuple[str, ...]:
    plan = resolve_primary_separation(device, separation_quality)
    files = [str(plan["vocal_model"])]
    if plan.get("inst_model"):
        files.append(str(plan["inst_model"]))
    return tuple(dict.fromkeys(files))


def _demucs_weight_file(separation_quality: Optional[str] = None) -> str:
    demucs = resolve_demucs_model(separation_quality)
    return DEMUCS_WEIGHT_BY_MODEL.get(demucs, DEMUCS_WEIGHT_BY_MODEL[DEMUCS_6S_MODEL])


def required_files_for_mode(
    mode: Optional[str] = None,
    *,
    device: Optional[str] = None,
    separation_quality: Optional[str] = None,
) -> tuple[str, ...]:
    """Return disk filenames that must exist in model_dir for the given mode/device/quality."""
    resolved_mode = _normalize_mode(mode)
    wanted: list[str] = list(_primary_required_files(device, separation_quality))
    if resolved_mode in ("karaoke", "full"):
        wanted.append(resolve_karaoke_split_model(device, separation_quality))
    if resolved_mode == "full":
        wanted.append(_demucs_weight_file(separation_quality))
    return tuple(dict.fromkeys(wanted))


def download_targets_for_mode(
    mode: Optional[str] = None,
    *,
    device: Optional[str] = None,
    separation_quality: Optional[str] = None,
) -> tuple[str, ...]:
    """Return audio-separator model identifiers to download for the given mode/device/quality."""
    resolved_mode = _normalize_mode(mode)
    targets: list[str] = list(_primary_required_files(device, separation_quality))
    if resolved_mode in ("karaoke", "full"):
        targets.append(resolve_karaoke_split_model(device, separation_quality))
    if resolved_mode == "full":
        targets.append(resolve_demucs_model(separation_quality))
    return tuple(dict.fromkeys(targets))


def missing_files_for_mode(
    mode: Optional[str] = None,
    *,
    device: Optional[str] = None,
    separation_quality: Optional[str] = None,
) -> list[str]:
    model_dir = get_model_dir()
    wanted = required_files_for_mode(mode, device=device, separation_quality=separation_quality)
    return [name for name in wanted if not (model_dir / name).is_file()]


def missing_files(full: bool) -> list[str]:
    """Backwards-compatible helper used by queue_manager and setup."""
    return missing_files_for_mode("full" if full else "basic")


def has_full_models() -> bool:
    """True when all resolved Full-mode models (primary + karaoke split + Demucs) exist on disk."""
    return not missing_files_for_mode("full")


def estimate_files_bytes(filenames: list[str] | tuple[str, ...]) -> int:
    return sum(MODEL_APPROX_BYTES.get(name, DEFAULT_MODEL_APPROX_BYTES) for name in filenames)


def mode_estimates(
    *,
    device: Optional[str] = None,
    separation_quality: Optional[str] = None,
) -> dict[str, dict[str, Any]]:
    """Per-mode readiness, required models, missing models, and estimated download bytes."""
    estimates: dict[str, dict[str, Any]] = {}
    for mode in OUTPUT_MODES:
        required = list(required_files_for_mode(mode, device=device, separation_quality=separation_quality))
        missing = missing_files_for_mode(mode, device=device, separation_quality=separation_quality)
        estimates[mode] = {
            "mode": mode,
            "ready": not missing,
            "required_files": required,
            "missing_files": missing,
            "missing_count": len(missing),
            "total_bytes": estimate_files_bytes(required),
            "missing_bytes": estimate_files_bytes(missing),
        }
    return estimates


def status(
    *,
    device: Optional[str] = None,
    separation_quality: Optional[str] = None,
    mode: Optional[str] = None,
) -> dict[str, Any]:
    active_device = device or get_inference_device()
    active_quality = separation_quality or get_separation_quality()
    active_mode = _normalize_mode(mode)

    estimates = mode_estimates(device=active_device, separation_quality=active_quality)
    active_missing = estimates[active_mode]["missing_files"]
    basic_missing = estimates["basic"]["missing_files"]
    karaoke_missing = estimates["karaoke"]["missing_files"]
    full_missing = estimates["full"]["missing_files"]

    with _lock:
        job = dict(_job)

    ffmpeg = ffmpeg_available()
    primary_plan = resolve_primary_separation(active_device, active_quality)
    return {
        "ffmpeg": ffmpeg,
        "ffmpeg_bytes": 0 if ffmpeg else SIZE_FFMPEG,
        "models": not active_missing,
        "models_basic": not basic_missing,
        "models_karaoke": not karaoke_missing,
        "models_full": not full_missing,
        "missing_models": active_missing,
        "missing_basic_models": basic_missing,
        "missing_karaoke_models": karaoke_missing,
        "missing_full_models": full_missing,
        "mode_estimates": estimates,
        "resolved_primary_model": primary_plan["display_name"],
        "resolved_karaoke_model": resolve_karaoke_split_model(active_device, active_quality),
        "resolved_demucs_model": resolve_demucs_model(active_quality),
        "ready": ffmpeg and not active_missing,
        "ffmpeg_downloadable": ffmpeg_downloadable(),
        "job": job,
    }


class _Progress:
    """Turns byte counts from several downloads into one 0-100 value for the UI."""

    def __init__(self, total_bytes: int) -> None:
        self.total = max(total_bytes, 1)
        self.done = 0

    def advance(self, amount: int, step: str) -> None:
        self.done += amount
        with _lock:
            _job.update(
                step=step,
                detail=f"{self.done / 1_000_000:.0f} MB of about {self.total / 1_000_000:.0f} MB",
                progress=min(99.0, self.done / self.total * 100),
            )


def _stream(url: str, on_chunk: Callable[[int], None]) -> bytes:
    buffer = io.BytesIO()
    request = urllib.request.Request(url, headers={"User-Agent": "Kanta"})
    with urllib.request.urlopen(request, timeout=60) as response:
        while chunk := response.read(256 * 1024):
            buffer.write(chunk)
            on_chunk(len(chunk))
    return buffer.getvalue()


def fetch_ffmpeg(on_chunk: Optional[Callable[[int], None]] = None) -> None:
    url = FFMPEG_URLS.get(sys.platform)
    if not url or not ffmpeg_downloadable():
        raise RuntimeError("ffmpeg can't be downloaded automatically on this system; please install it.")
    target_dir = get_data_dir() / "bin"
    target_dir.mkdir(parents=True, exist_ok=True)
    data = _stream(url, on_chunk or (lambda _n: None))
    wanted = {"ffmpeg", "ffprobe"}
    found = 0
    if url.endswith(".zip"):
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            for member in archive.namelist():
                if Path(member).stem in wanted and member.endswith(".exe"):
                    (target_dir / Path(member).name).write_bytes(archive.read(member))
                    found += 1
    else:
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:xz") as archive:
            for member in archive.getmembers():
                if member.isfile() and Path(member.name).name in wanted:
                    path = target_dir / Path(member.name).name
                    extracted = archive.extractfile(member)
                    if extracted is None:
                        continue
                    path.write_bytes(extracted.read())
                    path.chmod(path.stat().st_mode | stat.S_IEXEC)
                    found += 1
    if not found:
        raise RuntimeError("The ffmpeg download did not contain ffmpeg.")
    configure_environment()


def fetch_models(
    mode: str | bool = "karaoke",
    on_chunk: Optional[Callable[[int], None]] = None,
    *,
    on_model_start: Optional[Callable[[str, int, int], None]] = None,
    device: Optional[str] = None,
    separation_quality: Optional[str] = None,
) -> None:
    """Download active hardware/quality-resolved model files without loading weights into RAM/VRAM."""
    from audio_separator.separator import Separator

    resolved_mode = ("full" if mode else "basic") if isinstance(mode, bool) else _normalize_mode(mode)
    configure_environment()
    model_dir = get_model_dir()
    model_dir.mkdir(parents=True, exist_ok=True)
    seed_bundled_models(model_dir)
    separator = Separator(model_file_dir=str(model_dir))

    def download(url: str, output_path: str, verify_checksum: bool = False) -> None:
        _ = verify_checksum
        if os.path.isfile(output_path):
            return
        part = output_path + ".part"
        request = urllib.request.Request(url, headers={"User-Agent": "Kanta"})
        with urllib.request.urlopen(request, timeout=60) as response, open(part, "wb") as out:
            while chunk := response.read(256 * 1024):
                out.write(chunk)
                if on_chunk:
                    on_chunk(len(chunk))
        os.replace(part, output_path)

    separator.download_file_if_not_exists = download
    targets = download_targets_for_mode(
        resolved_mode, device=device, separation_quality=separation_quality
    )
    total_targets = len(targets)
    for idx, name in enumerate(targets, start=1):
        if on_model_start:
            on_model_start(name, idx, total_targets)
        separator.download_model_files(name)


def _run(mode: str, device: Optional[str], separation_quality: Optional[str]) -> None:
    resolved_mode = _normalize_mode(mode)
    want_ffmpeg = not ffmpeg_available()
    missing = missing_files_for_mode(
        resolved_mode, device=device, separation_quality=separation_quality
    )
    total = (SIZE_FFMPEG if want_ffmpeg else 0) + estimate_files_bytes(missing)
    progress = _Progress(total)

    with _lock:
        _job.update(
            running=True,
            finished=False,
            mode=resolved_mode,
            step="Starting",
            detail="",
            progress=0.0,
            error="",
        )
    try:
        if want_ffmpeg:
            with _lock:
                _job.update(step="Downloading ffmpeg")
            fetch_ffmpeg(lambda n: progress.advance(n, "Downloading ffmpeg"))

        if missing:
            current_label = {"step": "Downloading separation models"}

            def _on_model(name: str, idx: int, count: int) -> None:
                step = f"Downloading model {idx}/{count} ({name})"
                current_label["step"] = step
                with _lock:
                    _job.update(step=step)

            fetch_models(
                resolved_mode,
                on_chunk=lambda n: progress.advance(n, current_label["step"]),
                on_model_start=_on_model,
                device=device,
                separation_quality=separation_quality,
            )

        with _lock:
            _job.update(step="Done", detail="", progress=100.0, finished=True)
    except Exception as exc:
        with _lock:
            _job["error"] = str(exc) or exc.__class__.__name__
    finally:
        with _lock:
            _job["running"] = False


def start_install(
    full: bool = False,
    *,
    mode: Optional[str] = None,
    device: Optional[str] = None,
    separation_quality: Optional[str] = None,
) -> bool:
    """Start downloading missing ffmpeg + models for the requested mode. Returns False if busy."""
    resolved_mode = _normalize_mode(mode) if mode in OUTPUT_MODES else ("full" if full else get_output_mode())
    with _lock:
        if _job["running"]:
            return False
        _job.update(
            running=True,
            finished=False,
            mode=resolved_mode,
            error="",
            progress=0.0,
            step="Starting",
            detail="",
        )
    threading.Thread(
        target=_run,
        args=(resolved_mode, device, separation_quality),
        daemon=True,
        name="kanta-setup-install",
    ).start()
    return True