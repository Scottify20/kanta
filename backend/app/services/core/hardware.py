"""Hardware capability detection (CPU, RAM, CUDA/MPS/DirectML/Vulkan) and worker budgets."""
from __future__ import annotations

import copy
import ctypes
import logging
import os
import platform
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

INFERENCE_DEVICES = ("cuda", "mps", "directml", "vulkan", "cpu")

_NON_TENSOR_TURING_TOKENS = (
    "1630",
    "1650",
    "1660",
    "t400",
    "t500",
    "t550",
    "t600",
    "t1000",
    "t1200",
    "t2000",
)

_lock = threading.RLock()
_device_caps_cache: dict[str, dict[str, Any]] | None = None
_torch_probe_done = False
_torch_module: Any = None
_torch_import_error: str | None = None


def import_torch_safe() -> Any:
    """Import PyTorch at most once under a lock and preserve the original error if it fails."""
    global _torch_probe_done, _torch_module, _torch_import_error
    with _lock:
        if _torch_probe_done:
            return _torch_module
        _torch_probe_done = True
        try:
            import torch  # type: ignore[import-not-found]

            _torch_module = torch
            _torch_import_error = None
            if getattr(sys, "frozen", False):
                logger.info(
                    "PyTorch ready: %s (CUDA build: %s, CUDA available: %s)",
                    getattr(torch, "__version__", "unknown"),
                    getattr(getattr(torch, "version", None), "cuda", None) or "none",
                    bool(torch.cuda.is_available()),
                )
        except Exception as exc:
            _torch_module = None
            _torch_import_error = f"{type(exc).__name__}: {exc}"
            logger.exception("Initial `import torch` failed; recording root cause.")
        return _torch_module


def get_torch_import_error() -> str | None:
    with _lock:
        return _torch_import_error


def is_wsl() -> bool:
    if sys.platform != "linux":
        return False
    release = platform.release().casefold()
    return "microsoft" in release or "wsl" in release


def is_wsl_windows_mount(path: Path) -> bool:
    if not is_wsl():
        return False
    posix = path.as_posix()
    return posix.startswith("/mnt/") and len(path.parts) >= 3 and len(path.parts[2]) == 1


def probe_system_memory_mb() -> tuple[int, int]:
    """Return (total_mb, available_mb) using native OS APIs without extra dependencies."""
    if sys.platform == "linux":
        total_kb = 0
        avail_kb = 0
        free_kb = 0
        cached_kb = 0
        try:
            with open("/proc/meminfo", encoding="utf-8") as fh:
                for line in fh:
                    if line.startswith("MemTotal:"):
                        total_kb = int(line.split()[1])
                    elif line.startswith("MemAvailable:"):
                        avail_kb = int(line.split()[1])
                    elif line.startswith("MemFree:"):
                        free_kb = int(line.split()[1])
                    elif line.startswith("Cached:"):
                        cached_kb = int(line.split()[1])
        except OSError:
            return 0, 0
        if avail_kb <= 0:
            avail_kb = free_kb + cached_kb
        return total_kb // 1024, avail_kb // 1024

    if sys.platform == "win32":
        class _MEMORYSTATUSEX(ctypes.Structure):
            _fields_ = [
                ("dwLength", ctypes.c_ulong),
                ("dwMemoryLoad", ctypes.c_ulong),
                ("ullTotalPhys", ctypes.c_ulonglong),
                ("ullAvailPhys", ctypes.c_ulonglong),
                ("ullTotalPageFile", ctypes.c_ulonglong),
                ("ullAvailPageFile", ctypes.c_ulonglong),
                ("ullTotalVirtual", ctypes.c_ulonglong),
                ("ullAvailVirtual", ctypes.c_ulonglong),
                ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
            ]

        stat = _MEMORYSTATUSEX()
        stat.dwLength = ctypes.sizeof(_MEMORYSTATUSEX)
        try:
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):  # type: ignore[attr-defined]
                return int(stat.ullTotalPhys // (1024 * 1024)), int(stat.ullAvailPhys // (1024 * 1024))
        except Exception:
            pass
        return 0, 0

    if sys.platform == "darwin":
        total_mb = 0
        avail_mb = 0
        try:
            out = subprocess.check_output(["sysctl", "-n", "hw.memsize"], text=True).strip()
            total_mb = int(out) // (1024 * 1024)
        except Exception:
            pass
        try:
            vm = subprocess.check_output(["vm_stat"], text=True)
            page_size = 4096
            pages_free = 0
            for line in vm.splitlines():
                if "page size of" in line:
                    tokens = [t for t in line.split() if t.isdigit()]
                    if tokens:
                        page_size = int(tokens[0])
                elif line.startswith(("Pages free:", "Pages inactive:", "Pages speculative:")):
                    val = line.split(":")[1].strip().rstrip(".")
                    if val.isdigit():
                        pages_free += int(val)
            avail_mb = (pages_free * page_size) // (1024 * 1024)
        except Exception:
            avail_mb = int(total_mb * 0.5)
        return total_mb, avail_mb

    return 0, 0


def _probe_cuda_info(torch_mod: Any) -> dict[str, Any]:
    info: dict[str, Any] = {
        "available": False,
        "name": None,
        "vram_mb": None,
        "compute_capability": None,
        "has_tensor_cores": False,
        "tier": "none",
        "recommended_batch_size": 1,
    }
    if torch_mod is None:
        return info
    try:
        if not torch_mod.cuda.is_available():
            return info
        props = torch_mod.cuda.get_device_properties(0)
        name = str(getattr(props, "name", "") or "NVIDIA GPU")
        vram_mb = int(round(getattr(props, "total_memory", 0) / (1024 * 1024)))
        major = int(getattr(props, "major", 0))
        minor = int(getattr(props, "minor", 0))
        low_name = name.casefold()
        non_tensor_turing = major == 7 and minor == 5 and any(
            tok in low_name for tok in _NON_TENSOR_TURING_TOKENS
        )
        has_tensor = major >= 8 or (major == 7 and not non_tensor_turing)

        if vram_mb >= 10000 and has_tensor:
            tier = "high"
            batch_size = 4
        elif vram_mb >= 6000 and has_tensor:
            tier = "mid"
            batch_size = 2
        else:
            tier = "entry"
            batch_size = 1

        info.update({
            "available": True,
            "name": name,
            "vram_mb": vram_mb,
            "compute_capability": f"{major}.{minor}",
            "has_tensor_cores": has_tensor,
            "tier": tier,
            "recommended_batch_size": batch_size,
        })
    except Exception:
        logger.exception("CUDA device property probe failed.")
    return info


def device_capabilities(*, force_refresh: bool = False) -> dict[str, dict[str, Any]]:
    global _device_caps_cache
    with _lock:
        if _device_caps_cache is not None and not force_refresh:
            return copy.deepcopy(_device_caps_cache)

        torch_mod = import_torch_safe()
        torch_err = get_torch_import_error()
        cuda_info = _probe_cuda_info(torch_mod)
        vulkan = mps = directml = onnx_cuda = False
        if torch_mod is not None:
            try:
                vulkan_check = getattr(torch_mod, "is_vulkan_available", None)
                vulkan = bool(vulkan_check()) if callable(vulkan_check) else False
                mps_backend = getattr(torch_mod.backends, "mps", None)
                mps = bool(mps_backend and mps_backend.is_available())
            except Exception:
                logger.exception("PyTorch Vulkan/MPS capability check failed.")
        try:
            import onnxruntime

            providers = onnxruntime.get_available_providers()
            directml = "DmlExecutionProvider" in providers
            onnx_cuda = "CUDAExecutionProvider" in providers
        except Exception:
            logger.exception("ONNX Runtime provider probe failed.")

        cpu_threads = os.cpu_count() or 1
        ram_total_mb, _ = probe_system_memory_mb()
        cuda_vram = cuda_info["vram_mb"] or 0
        cuda_tier = cuda_info["tier"]
        cuda_entry = cuda_info["available"] and cuda_tier == "entry"
        mps_batch = 2 if ram_total_mb >= 16000 else 1

        if cuda_info["available"]:
            cuda_note = f"{cuda_info['name']} · {round(cuda_vram / 1024, 1)} GB VRAM"
            if cuda_entry:
                cuda_note += " · Entry GPU (Balanced Native FP16 recommended; Fast Dual-ONNX for speed)"
            elif cuda_info["has_tensor_cores"]:
                cuda_note += " · Tensor Cores (Balanced / Studio Native FP16)"
            if not onnx_cuda:
                cuda_note += " · ONNX GPU provider missing"
        elif torch_err:
            cuda_note = f"PyTorch failed to initialize: {torch_err}"
        else:
            cuda_note = "No CUDA-capable NVIDIA GPU detected."

        caps: dict[str, dict[str, Any]] = {
            "cuda": {
                "id": "cuda",
                "label": "NVIDIA GPU (CUDA)",
                "available": cuda_info["available"],
                "name": cuda_info["name"] or "NVIDIA CUDA GPU",
                "vram_mb": cuda_info["vram_mb"],
                "compute_capability": cuda_info["compute_capability"],
                "has_tensor_cores": cuda_info["has_tensor_cores"],
                "tier": cuda_tier,
                "supports_pytorch": True,
                "supports_onnx": onnx_cuda,
                "recommended_batch_size": cuda_info["recommended_batch_size"],
                "recommended_quality": "balanced",
                "note": cuda_note,
            },
            "mps": {
                "id": "mps",
                "label": "Apple GPU (Metal)",
                "available": mps and sys.platform == "darwin",
                "name": "Apple Silicon GPU",
                "vram_mb": None,
                "compute_capability": None,
                "has_tensor_cores": True,
                "tier": "mid" if ram_total_mb >= 16000 else "entry",
                "supports_pytorch": True,
                "supports_onnx": True,
                "recommended_batch_size": mps_batch,
                "recommended_quality": "balanced",
                "note": (
                    "Metal + CoreML hardware acceleration."
                    if (mps and sys.platform == "darwin")
                    else "Requires Apple Silicon macOS."
                ),
            },
            "directml": {
                "id": "directml",
                "label": "DirectML GPU",
                "available": directml and sys.platform == "win32",
                "name": "Windows DirectML GPU",
                "vram_mb": None,
                "compute_capability": None,
                "has_tensor_cores": False,
                "tier": "entry",
                "supports_pytorch": False,
                "supports_onnx": True,
                "recommended_batch_size": 1,
                "recommended_quality": "fast",
                "note": (
                    "Accelerates ONNX models (Kim Vocal 2 / Dual-ONNX / KARA 2). PyTorch RoFormer models fall back to CPU."
                    if (directml and sys.platform == "win32")
                    else "onnxruntime-directml unavailable."
                ),
            },
            "vulkan": {
                "id": "vulkan",
                "label": "Vulkan GPU",
                "available": vulkan,
                "name": "Vulkan GPU",
                "vram_mb": None,
                "compute_capability": None,
                "has_tensor_cores": False,
                "tier": "entry",
                "supports_pytorch": True,
                "supports_onnx": False,
                "recommended_batch_size": 1,
                "recommended_quality": "fast",
                "note": "Experimental PyTorch Vulkan backend." if vulkan else "PyTorch Vulkan backend unavailable.",
            },
            "cpu": {
                "id": "cpu",
                "label": "CPU",
                "available": True,
                "name": f"CPU ({cpu_threads} threads)",
                "vram_mb": None,
                "compute_capability": None,
                "has_tensor_cores": False,
                "tier": "cpu",
                "supports_pytorch": True,
                "supports_onnx": True,
                "recommended_batch_size": 1,
                "recommended_quality": "fast",
                "note": f"Runs on {cpu_threads} CPU threads. Use Fast + ONNX models for practical turnaround.",
            },
        }

        _device_caps_cache = caps
        return copy.deepcopy(caps)


def device_availability() -> dict[str, bool]:
    caps = device_capabilities()
    return {k: bool(v["available"]) for k, v in caps.items()}


def default_inference_device() -> str:
    avail = device_availability()
    for dev in INFERENCE_DEVICES:
        if avail.get(dev):
            return dev
    return "cpu"


def warm_up_devices() -> None:
    threading.Thread(target=device_capabilities, name="device-probe", daemon=True).start()


def system_resources(active_device: str | None = None) -> dict[str, Any]:
    """Live snapshot of CPU threads, RAM, GPU tier, and recommended batch analysis concurrency."""
    cpu_threads = os.cpu_count() or 1
    ram_total_mb, ram_avail_mb = probe_system_memory_mb()
    caps = device_capabilities()
    dev = active_device if active_device in caps else default_inference_device()
    dev_cap = caps.get(dev, {})
    idle_budget = batch_analysis_budget(active_device=dev, is_separating=False)
    return {
        "cpu_threads": cpu_threads,
        "ram_total_mb": ram_total_mb,
        "ram_available_mb": ram_avail_mb,
        "active_device": dev,
        "gpu_name": dev_cap.get("name"),
        "gpu_vram_mb": dev_cap.get("vram_mb"),
        "gpu_tier": dev_cap.get("tier", "cpu"),
        "has_tensor_cores": bool(dev_cap.get("has_tensor_cores")),
        "is_wsl": is_wsl(),
        "batch_cpu_workers_idle": idle_budget["cpu_workers"],
        "batch_gpu_workers_idle": idle_budget["gpu_workers"],
    }


def batch_analysis_budget(
    *,
    active_device: str | None = None,
    is_separating: bool = False,
) -> dict[str, int]:
    """Compute safe parallel worker counts for batch audio analysis given live RAM/CPU/VRAM & queue state."""
    if is_separating:
        return {"cpu_workers": 1, "gpu_workers": 0}

    cpu_threads = os.cpu_count() or 1
    ram_total_mb, ram_avail_mb = probe_system_memory_mb()
    effective_ram_mb = ram_avail_mb if ram_avail_mb > 0 else (ram_total_mb // 2 if ram_total_mb > 0 else 4096)

    by_cpu = max(1, cpu_threads // 2)
    by_ram = max(1, int(effective_ram_mb // 1400))
    cpu_workers = max(1, min(6, by_cpu, by_ram))

    caps = device_capabilities()
    dev = active_device if active_device in caps else default_inference_device()
    dev_cap = caps.get(dev, {})
    vram_mb = dev_cap.get("vram_mb") or 0

    if dev == "cuda" and dev_cap.get("supports_onnx") and vram_mb >= 10000:
        gpu_workers = 2
    else:
        gpu_workers = 1

    return {"cpu_workers": cpu_workers, "gpu_workers": gpu_workers}