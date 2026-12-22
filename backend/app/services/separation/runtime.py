"""Low-level audio-separator runtime, device tuning, warm model cache, GPU handoff, and telemetry."""
from __future__ import annotations

from contextlib import contextmanager
import gc
import inspect
import json
import logging
import os
import shutil
import stat
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable, Optional
import tqdm

if TYPE_CHECKING:
    from audio_separator.separator import Separator

from app.services.core.hardware import device_availability, device_capabilities
from app.services.core.paths import (
    configure_environment,
    ffprobe_path,
    run_ffmpeg,
    seed_bundled_models,
    subprocess_kwargs,
)
from app.services.core.power_guard import configure_worker_cpu_threads
from app.services.config.model_registry import KARAOKE_MDX_MODEL
from app.services.config.settings import (
    get_inference_device,
    get_model_dir,
    get_separation_quality,
    resolve_karaoke_split_model,
)
from app.tasks import TaskCancelledException, check_cancellation_and_update, tasks_db

logger = logging.getLogger(__name__)

LONG_TRACK_CHUNK_SECONDS = 600


class SeparationYieldException(Exception):
    """Raised mid-chunk inside background batch GPU work to yield VRAM immediately to Queue separation."""


# Coordination gate: pauses background batch jobs and flushes their CUDA VRAM before separation loads.
_sep_state_lock = threading.Lock()
_active_separations = 0
_sep_idle_event = threading.Event()
_sep_idle_event.set()

# Tracks active Batch Analysis GPU calls so Queue Separation never collides in VRAM.
_batch_gpu_lock = threading.Lock()
_active_batch_gpu = 0
_batch_gpu_idle_event = threading.Event()
_batch_gpu_idle_event.set()
_batch_gpu_cleanups: set[Callable[[], None]] = set()

# Warm model cache: retains 1 heavy checkpoint, or 1 ONNX on low-VRAM (<=6.5GB) / 2 ONNX on larger GPUs.
_warm_lock = threading.Lock()
_warm_entries: dict[tuple[str, str, str, str], "Separator"] = {}


def set_pipeline_telemetry(task_id: Optional[str], **fields: Any) -> None:
    """Update structured real-time pipeline telemetry on tasks_db[task_id]['pipeline']."""
    if not task_id:
        return
    record = tasks_db.get(task_id)
    if record is None:
        return
    pipeline = dict(record.get("pipeline") or {})
    for key, value in fields.items():
        if value is not None:
            pipeline[key] = value
    pipeline["updated_at"] = time.time()
    record["pipeline"] = pipeline


def is_separation_active() -> bool:
    return not _sep_idle_event.is_set()


def wait_while_separating(
    check_cancel: Optional[Callable[[], None]] = None,
    poll_seconds: float = 0.4,
) -> None:
    """Pause background batch work while an interactive stem separation holds GPU/CPU."""
    while not _sep_idle_event.wait(timeout=poll_seconds):
        if check_cancel is not None:
            check_cancel()


def register_batch_gpu_cleanup(callback: Callable[[], None]) -> None:
    with _batch_gpu_lock:
        _batch_gpu_cleanups.add(callback)


def unregister_batch_gpu_cleanup(callback: Callable[[], None]) -> None:
    with _batch_gpu_lock:
        _batch_gpu_cleanups.discard(callback)


@contextmanager
def batch_gpu_use():
    """Mark an active Batch Analysis GPU call so Queue Separation waits for it to release VRAM."""
    global _active_batch_gpu
    with _batch_gpu_lock:
        _active_batch_gpu += 1
        _batch_gpu_idle_event.clear()
    try:
        yield
    finally:
        with _batch_gpu_lock:
            _active_batch_gpu = max(0, _active_batch_gpu - 1)
            if _active_batch_gpu == 0:
                _batch_gpu_idle_event.set()


def _quiesce_batch_gpu(task_id: Optional[str] = None, timeout_seconds: float = 120.0) -> None:
    """Wait for any in-flight Batch Analysis GPU call to yield/finish, then release its GPU sessions."""
    if not _batch_gpu_idle_event.is_set():
        logger.info("[Separator] Waiting for active batch analysis GPU pass to yield before loading model...")
        deadline = time.monotonic() + timeout_seconds
        while not _batch_gpu_idle_event.wait(timeout=0.25):
            if task_id:
                set_pipeline_telemetry(task_id, stage="loading_model")
                check_cancellation_and_update(
                    task_id, "Waiting for batch analysis to release GPU...", 2
                )
            if time.monotonic() >= deadline:
                logger.warning("[Separator] Timed out waiting for batch GPU release; continuing.")
                break

    with _batch_gpu_lock:
        callbacks = list(_batch_gpu_cleanups)
    for cb in callbacks:
        try:
            cb()
        except Exception as exc:
            logger.debug("[Separator] Batch GPU cleanup callback warning: %s", exc)
    release_separator_memory(None)


@contextmanager
def mark_separation_active(task_id: Optional[str] = None):
    global _active_separations
    with _sep_state_lock:
        _active_separations += 1
        _sep_idle_event.clear()
    try:
        _quiesce_batch_gpu(task_id=task_id)
        yield
    finally:
        with _sep_state_lock:
            _active_separations = max(0, _active_separations - 1)
            if _active_separations == 0:
                _sep_idle_event.set()


def release_separator_memory(separator: Optional["Separator"] = None) -> None:
    """Explicitly tear down ONNX InferenceSession / PyTorch model handles and flush CUDA cache."""
    if separator is not None:
        try:
            inst = getattr(separator, "model_instance", None)
            if inst is not None:
                for attr in ("model_run", "model", "ort_session", "session", "onnx_session"):
                    if hasattr(inst, attr):
                        try:
                            setattr(inst, attr, None)
                        except Exception:
                            pass
            if hasattr(separator, "model_instance"):
                separator.model_instance = None
        except Exception:
            pass
    gc.collect()
    torch = sys.modules.get("torch")
    if torch is not None:
        try:
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
                torch.cuda.ipc_collect()
        except Exception:
            pass


def flush_separator_cache() -> None:
    """Release all warm cached Separator weights and VRAM."""
    with _warm_lock:
        old = list(_warm_entries.values())
        _warm_entries.clear()
    for sep in old:
        release_separator_memory(sep)


def retarget_output_dir(separator: "Separator", temp_dir: Path) -> None:
    temp_dir.mkdir(parents=True, exist_ok=True)
    target = str(temp_dir)
    separator.output_dir = target
    inst = getattr(separator, "model_instance", None)
    if inst is not None and hasattr(inst, "output_dir"):
        inst.output_dir = target


def rmtree_safe(target: Path) -> None:
    """Remove a directory tree on Linux/WSL2/Windows while preserving directory execute bits."""
    if not target.exists():
        return
    try:
        os.chmod(target, stat.S_IRWXU)
    except OSError:
        pass
    for root, dirs, files in os.walk(target):
        for name in dirs:
            try:
                os.chmod(os.path.join(root, name), stat.S_IRWXU)
            except OSError:
                pass
        for name in files:
            try:
                os.chmod(os.path.join(root, name), stat.S_IWRITE | stat.S_IREAD)
            except OSError:
                pass
    shutil.rmtree(target)


class TaskProgressTqdm(tqdm.tqdm):
    """Thread-local tqdm hook supporting live queue progress and instant batch cancellation/yielding."""

    _tls = threading.local()

    @classmethod
    def set_task_context(cls, task_id: Optional[str], start_pct: int, end_pct: int, prefix: str):
        cls._tls.task_id = task_id
        cls._tls.start_pct = start_pct
        cls._tls.end_pct = end_pct
        cls._tls.step_prefix = prefix
        cls._tls.last_log = 0.0

    @classmethod
    def set_cancel_check(cls, fn: Optional[Callable[[], None]]) -> None:
        cls._tls.cancel_check = fn

    def update(self, n=1):
        cancel_check: Optional[Callable[[], None]] = getattr(type(self)._tls, "cancel_check", None)
        if callable(cancel_check):
            cancel_check()

        displayed = super().update(n)
        task_id: Optional[str] = getattr(type(self)._tls, "task_id", None)
        if not task_id or not self.total:
            return displayed

        start_pct: int = getattr(type(self)._tls, "start_pct", 0)
        end_pct: int = getattr(type(self)._tls, "end_pct", 100)
        step_prefix: str = getattr(type(self)._tls, "step_prefix", "Processing")
        last_log: float = getattr(type(self)._tls, "last_log", 0.0)

        rate = self.format_dict.get("rate")
        now = time.monotonic()
        is_byte_bar = (
            getattr(self, "unit", "it") in ("B", "iB", "bytes")
            or bool(getattr(self, "unit_scale", False))
            or self.total >= 500_000
        )

        if is_byte_bar:
            done_mb = self.n / (1024 * 1024)
            total_mb = self.total / (1024 * 1024)
            step_text = f"Downloading model ({done_mb:.0f}/{total_mb:.0f} MB)"
            set_pipeline_telemetry(
                task_id,
                stage="downloading_model",
                download_done_mb=round(done_mb, 1),
                download_total_mb=round(total_mb, 1),
                download_mb_per_s=round(rate / (1024 * 1024), 2) if rate else None,
            )
            check_cancellation_and_update(task_id, step_text, start_pct)
            if rate and (now - last_log >= 5 or self.n >= self.total):
                logger.info(
                    "Task %s: %s (%.1f MB/s)",
                    task_id,
                    step_text,
                    rate / (1024 * 1024),
                )
                type(self)._tls.last_log = now
            return displayed

        fraction = self.n / self.total
        scaled_pct = int(start_pct + fraction * (end_pct - start_pct))
        remaining = (self.total - self.n) / rate if rate else None
        eta_str = f" - ~{int(remaining)}s left" if remaining and remaining > 0 else ""

        step_text = f"{step_prefix} [{self.n}/{self.total} chunks]{eta_str}"
        set_pipeline_telemetry(
            task_id,
            stage="separating",
            chunk_current=int(self.n),
            chunk_total=int(self.total),
            eta_seconds=int(remaining) if remaining and remaining > 0 else 0,
            sec_per_iter=round(1.0 / rate, 2) if rate else None,
        )
        check_cancellation_and_update(task_id, step_text, scaled_pct)
        if rate and (now - last_log >= 5 or self.n >= self.total):
            logger.info(
                "Task %s: %s, %.2f s/it",
                task_id,
                step_text,
                1 / rate,
            )
            type(self)._tls.last_log = now
        return displayed


tqdm.tqdm = TaskProgressTqdm


def _patch_librosa_compat() -> None:
    import librosa

    if getattr(librosa.get_duration, "_kanta_patched", False):
        return
    if "filename" in inspect.signature(librosa.get_duration).parameters:
        return
    original = librosa.get_duration

    def get_duration(*args, filename=None, **kwargs):
        if filename is not None:
            kwargs.setdefault("path", filename)
        return original(*args, **kwargs)

    get_duration._kanta_patched = True  # type: ignore[attr-defined]
    librosa.get_duration = get_duration


def separate_files(
    separator: "Separator",
    input_path: Path,
    expected: int,
    temp_dir: Path,
) -> list[Path]:
    retarget_output_dir(separator, temp_dir)
    try:
        names = separator.separate(str(input_path))
    finally:
        TaskProgressTqdm.set_task_context(None, 0, 100, "Processing")
    paths: list[Path] = []
    for n in names or []:
        p = Path(n)
        if not p.is_absolute():
            candidate = temp_dir / n
            p = candidate if candidate.is_file() else Path(separator.output_dir) / n
        paths.append(p)
    missing = [p for p in paths if not p.is_file()]
    if len(paths) < expected or missing:
        raise RuntimeError(
            f"Stem separation produced no usable output for {input_path.name} "
            f"(got {len(paths)} of {expected} files); see the backend log for the cause."
        )
    return paths


def pick_stem(
    paths: list[Path],
    tokens: tuple[str, ...],
    fallback_index: int,
    *,
    exclude: Optional[Path] = None,
) -> Path:
    candidates = [p for p in paths if p != exclude] if exclude is not None else list(paths)
    if not candidates:
        candidates = list(paths)
    for path in candidates:
        lower = path.name.casefold()
        if any(token in lower for token in tokens):
            return path
    return candidates[min(fallback_index, len(candidates) - 1)]


def separator_input_path(input_path: Path, temp_dir: Path) -> Path:
    """Normalize non-stereo or uncommon audio formats into stereo 44.1 kHz WAV."""
    try:
        probe = subprocess.run(
            [
                ffprobe_path(),
                "-v",
                "error",
                "-select_streams",
                "a:0",
                "-show_entries",
                "stream=codec_name,channels",
                "-of",
                "json",
                str(input_path),
            ],
            check=True,
            capture_output=True,
            text=True,
            **subprocess_kwargs(low_priority=True),
        )
        streams = json.loads(probe.stdout).get("streams", [])
    except (OSError, subprocess.CalledProcessError, json.JSONDecodeError) as exc:
        detail = getattr(exc, "stderr", None) or str(exc)
        raise RuntimeError(f"Could not inspect audio file {input_path.name}: {detail.strip()}") from exc

    stream = streams[0] if streams else {}
    codec = stream.get("codec_name")
    channels = stream.get("channels")
    if not codec:
        raise RuntimeError(f"No readable audio stream was found in {input_path.name}.")

    suffix = input_path.suffix.casefold()
    if channels == 2 and (
        (suffix == ".flac" and codec == "flac")
        or (suffix == ".mp3" and codec == "mp3")
        or (suffix == ".wav" and codec.startswith("pcm_"))
    ):
        return input_path

    normalized = temp_dir / "separator_input.wav"
    try:
        run_ffmpeg(
            [
                "-v",
                "error",
                "-y",
                "-i",
                str(input_path),
                "-map",
                "0:a:0",
                "-vn",
                "-ac",
                "2",
                "-c:a",
                "pcm_s16le",
                "-ar",
                "44100",
                str(normalized),
            ],
            capture_output=True,
            text=True,
        )
    except (OSError, subprocess.CalledProcessError) as exc:
        detail = getattr(exc, "stderr", None) or str(exc)
        raise RuntimeError(f"Could not decode audio file {input_path.name}: {detail.strip()}") from exc
    if not normalized.is_file() or normalized.stat().st_size == 0:
        raise RuntimeError(f"FFmpeg produced no decoded audio for {input_path.name}.")
    return normalized


def resolve_runtime_tuning(device: str, separation_quality: str) -> dict[str, Any]:
    """Tune overlap, batch size, Demucs shifts, and precision for the active hardware tier."""
    caps = device_capabilities().get(device, {})
    tier = caps.get("tier", "cpu")
    vram_mb = caps.get("vram_mb") or 0
    rec_batch = int(caps.get("recommended_batch_size") or 1)

    if device == "cuda":
        if tier == "high":
            presets = {
                "fast": (2, 0.25, 1, "native_fp16", rec_batch),
                "balanced": (4, 0.5, 1, "native_fp16", rec_batch),
                "studio": (8, 0.5, 2, "fp32", min(2, rec_batch)),
            }
        elif tier == "mid":
            presets = {
                "fast": (2, 0.25, 1, "native_fp16", rec_batch),
                "balanced": (4, 0.5, 1, "native_fp16", rec_batch),
                "studio": (6, 0.5, 2, "native_fp16", 1),
            }
        else:  # Entry CUDA (4 GB / non-Tensor Turing like T1200 or GTX 1650)
            presets = {
                "fast": (2, 0.25, 1, "native_fp16", 1),
                "balanced": (2, 0.5, 1, "native_fp16", 1),
                "studio": (4, 0.5, 2, "native_fp16", 1),
            }
    elif device == "mps":
        presets = {
            "fast": (2, 0.25, 1, "native_fp16", rec_batch),
            "balanced": (4, 0.5, 1, "native_fp16", rec_batch),
            "studio": (8, 0.5, 2, "fp32", 1),
        }
    elif device == "directml":
        presets = {
            "fast": (2, 0.25, 1, "fp32", 1),
            "balanced": (2, 0.5, 1, "fp32", 1),
            "studio": (4, 0.5, 2, "fp32", 1),
        }
    else:  # cpu / vulkan
        presets = {
            "fast": (2, 0.25, 1, "fp32", 1),
            "balanced": (2, 0.25, 1, "fp32", 1),
            "studio": (4, 0.5, 2, "fp32", 1),
        }

    mdxc_overlap, mdx_overlap, demucs_shifts, precision, batch_size = presets.get(
        separation_quality, presets["balanced"]
    )
    return {
        "mdxc_overlap": mdxc_overlap,
        "mdx_overlap": mdx_overlap,
        "demucs_shifts": demucs_shifts,
        "precision": precision,
        "batch_size": batch_size,
        "low_vram": device == "cuda" and (0 < vram_mb <= 6500),
    }


def _apply_inference_device(separator: "Separator") -> None:
    device = get_inference_device()
    if device == "cpu":
        separator.torch_device = separator.torch_device_cpu
        separator.onnx_execution_provider = ["CPUExecutionProvider"]
    elif device == "mps" and device_availability().get("mps"):
        import torch

        separator.torch_device = torch.device("mps")
        separator.onnx_execution_provider = ["CoreMLExecutionProvider", "CPUExecutionProvider"]
    elif device == "directml" and device_availability().get("directml"):
        separator.torch_device = separator.torch_device_cpu
        separator.onnx_execution_provider = ["DmlExecutionProvider", "CPUExecutionProvider"]
    elif device == "vulkan" and device_availability().get("vulkan"):
        import torch

        separator.torch_device = torch.device("vulkan")
        separator.onnx_execution_provider = ["CPUExecutionProvider"]


def create_separator(
    temp_dir: Path,
    separation_quality: str,
    *,
    force_fp32: bool = False,
    mdxc_overlap_override: Optional[int] = None,
    mdx_overlap_override: Optional[float] = None,
) -> "Separator":
    configure_environment()
    from audio_separator.separator import Separator

    # Cap PyTorch CPU threads right after torch is guaranteed to be imported.
    configure_worker_cpu_threads()
    _patch_librosa_compat()
    temp_dir.mkdir(parents=True, exist_ok=True)
    seed_bundled_models(get_model_dir())

    device = get_inference_device()
    tuning = resolve_runtime_tuning(device, separation_quality)
    precision = "fp32" if force_fp32 else tuning["precision"]
    batch_size = 1 if force_fp32 else tuning["batch_size"]
    mdxc_overlap = mdxc_overlap_override if mdxc_overlap_override is not None else tuning["mdxc_overlap"]
    mdx_overlap = mdx_overlap_override if mdx_overlap_override is not None else tuning["mdx_overlap"]
    sig_params = inspect.signature(Separator.__init__).parameters

    kwargs: dict[str, Any] = {
        "model_file_dir": str(get_model_dir()),
        "output_dir": str(temp_dir),
        "output_format": "wav",
    }
    if "chunk_duration" in sig_params:
        kwargs["chunk_duration"] = LONG_TRACK_CHUNK_SECONDS
    if "mdxc_params" in sig_params:
        kwargs["mdxc_params"] = {
            "segment_size": 256,
            "override_model_segment_size": False,
            "batch_size": batch_size,
            "overlap": mdxc_overlap,
            "pitch_shift": 0,
        }
    if "mdx_params" in sig_params:
        kwargs["mdx_params"] = {
            "hop_length": 1024,
            "segment_size": 256,
            "overlap": mdx_overlap,
            "batch_size": batch_size,
            "enable_denoise": False,
        }
    if "demucs_params" in sig_params:
        kwargs["demucs_params"] = {
            "segment_size": "Default",
            "shifts": tuning["demucs_shifts"],
            "overlap": 0.25,
            "segments_enabled": True,
        }

    if device == "directml" and "use_directml" in sig_params and device_availability().get("directml"):
        kwargs["use_directml"] = True

    if device in ("cuda", "mps"):
        if precision == "native_fp16" and "use_native_fp16" in sig_params:
            kwargs["use_native_fp16"] = True
        elif precision == "autocast" and "use_autocast" in sig_params:
            kwargs["use_autocast"] = True
        elif precision == "native_fp16" and "use_autocast" in sig_params:
            kwargs["use_autocast"] = True

    separator = Separator(**kwargs)
    _apply_inference_device(separator)
    return separator


def log_loaded_model(
    separator: "Separator",
    model_name: str,
    separation_quality: str,
    *,
    task_id: Optional[str] = None,
) -> None:
    eff_prec = getattr(separator, "effective_precision", None) or "fp32"
    t_dev = getattr(separator, "torch_device", "unknown")
    onnx_ep = getattr(separator, "onnx_execution_provider", None)
    logger.info(
        "[Separator] Loaded %s | quality=%s | torch=%s | onnx=%s | precision=%s",
        model_name,
        separation_quality,
        t_dev,
        onnx_ep,
        eff_prec,
    )
    if task_id:
        set_pipeline_telemetry(
            task_id,
            active_model=model_name,
            separation_quality=separation_quality,
            device=get_inference_device(),
            torch_device=str(t_dev),
            onnx_providers=list(onnx_ep) if isinstance(onnx_ep, (list, tuple)) else onnx_ep,
            precision=str(eff_prec),
        )


def acquire_warm_separator(
    temp_dir: Path,
    separation_quality: str,
    model_name: str,
    *,
    force_fp32: bool = False,
    task_id: Optional[str] = None,
) -> "Separator":
    """
    Reuse loaded model weights across consecutive tracks.
    On low-VRAM GPUs (<= 6.5 GB), keep at most 1 model resident in VRAM to prevent PCIe spillover.
    """
    device = get_inference_device()
    tuning = resolve_runtime_tuning(device, separation_quality)
    is_onnx = model_name.casefold().endswith(".onnx")
    max_warm_onnx = 1 if tuning["low_vram"] else 2
    desired_key = (device, separation_quality, str(get_model_dir()), model_name)

    with _warm_lock:
        hit = _warm_entries.get(desired_key)
        if hit is not None:
            retarget_output_dir(hit, temp_dir)
            logger.info("[Separator] Reusing warm model %s (%s)", model_name, device)
            if task_id:
                eff_prec = getattr(hit, "effective_precision", None) or "fp32"
                t_dev = getattr(hit, "torch_device", "unknown")
                onnx_ep = getattr(hit, "onnx_execution_provider", None)
                set_pipeline_telemetry(
                    task_id,
                    active_model=model_name,
                    separation_quality=separation_quality,
                    device=device,
                    torch_device=str(t_dev),
                    onnx_providers=list(onnx_ep) if isinstance(onnx_ep, (list, tuple)) else onnx_ep,
                    precision=str(eff_prec),
                    model_warm_hit=True,
                )
            return hit

        evicted: list["Separator"] = []
        if not is_onnx or max_warm_onnx <= 1:
            evicted = list(_warm_entries.values())
            _warm_entries.clear()
        else:
            for k in list(_warm_entries.keys()):
                if not k[3].casefold().endswith(".onnx"):
                    evicted.append(_warm_entries.pop(k))
            while len(_warm_entries) >= max_warm_onnx:
                oldest_key = next(iter(_warm_entries))
                evicted.append(_warm_entries.pop(oldest_key))

    for old in evicted:
        release_separator_memory(old)

    if task_id:
        set_pipeline_telemetry(
            task_id,
            stage="loading_model",
            active_model=model_name,
            device=device,
            model_warm_hit=False,
        )

    mdx_ov = 0.5 if (is_onnx and "kara" in model_name.casefold()) else None
    sep = create_separator(
        temp_dir,
        separation_quality,
        force_fp32=(force_fp32 or is_onnx),
        mdx_overlap_override=mdx_ov,
    )
    sep.load_model(model_name)
    log_loaded_model(sep, model_name, separation_quality, task_id=task_id)

    with _warm_lock:
        _warm_entries[desired_key] = sep
    return sep


def create_analysis_karaoke_separator(
    temp_dir: Path,
    *,
    model_name: Optional[str] = None,
    separation_quality: Optional[str] = None,
) -> "Separator":
    """Create a separator for transient analysis-only lead/backing splits (defaults to fast ONNX MDX-Net)."""
    quality = separation_quality or get_separation_quality()
    resolved_model = model_name or KARAOKE_MDX_MODEL
    is_onnx = resolved_model.casefold().endswith(".onnx")
    sep = create_separator(
        temp_dir,
        "fast" if is_onnx else quality,
        force_fp32=is_onnx,
        mdx_overlap_override=(0.5 if is_onnx else None),
    )
    sep.load_model(resolved_model)
    setattr(sep, "_kanta_model_name", resolved_model)
    log_loaded_model(sep, resolved_model, f"karaoke-{'fast' if is_onnx else quality}")
    return sep


def separate_lead_backing_temp(
    vocal_audio_path: Path,
    temp_dir: Path,
    *,
    shared_separator: Optional["Separator"] = None,
    task_id: Optional[str] = None,
    start_pct: int = 80,
    end_pct: int = 88,
    cancel_check: Optional[Callable[[], None]] = None,
) -> tuple[Optional[Path], Optional[Path]]:
    """Run lead/backing vocal split into temp_dir; aborts mid-chunk if cancel_check raises."""
    owns_separator = shared_separator is None
    sep = shared_separator
    try:
        if cancel_check is not None:
            cancel_check()
            TaskProgressTqdm.set_cancel_check(cancel_check)
        split_input = separator_input_path(vocal_audio_path, temp_dir)
        if sep is None:
            sep = create_analysis_karaoke_separator(temp_dir)
            if cancel_check is not None:
                cancel_check()
        active_model = str(getattr(sep, "_kanta_model_name", None) or KARAOKE_MDX_MODEL)
        if task_id:
            set_pipeline_telemetry(task_id, stage="analyzing_lead_split", active_model=active_model)
            TaskProgressTqdm.set_task_context(task_id, start_pct, end_pct, "Splitting lead & backing vocals")
        files = separate_files(sep, split_input, 2, temp_dir)
        backing = pick_stem(
            files,
            ("(instrumental)", "(backing", "(no vocals)", "(no karaoke)", "(other)"),
            0,
        )
        lead = pick_stem(
            files,
            ("(lead", "(karaoke)", "(vocals)"),
            1,
            exclude=backing,
        )
        return lead, backing
    except (TaskCancelledException, SeparationYieldException):
        raise
    except Exception as exc:
        logger.warning(
            "[Separator] Analysis-only karaoke split failed for %s (%s); falling back to full vocals.",
            vocal_audio_path.name,
            exc,
        )
        return None, None
    finally:
        if cancel_check is not None:
            TaskProgressTqdm.set_cancel_check(None)
        if owns_separator and sep is not None:
            release_separator_memory(sep)