"""AI model catalog, device/quality-aware preset resolution, disk inventory, and safe deletion."""
from __future__ import annotations

from pathlib import Path
from typing import Any

from app.services.core.hardware import INFERENCE_DEVICES, device_capabilities

DEFAULT_VOCAL_MODEL = "auto"
DEFAULT_KARAOKE_MODEL = "auto"
DUAL_ONNX_MODEL = "dual_onnx"

# Verified audio-separator model filenames
BS_ROFORMER_1296_MODEL = "model_bs_roformer_ep_368_sdr_12.9628.ckpt"
BS_ROFORMER_MODEL = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"
MEL_ROFORMER_KIM_MODEL = "vocals_mel_band_roformer.ckpt"
MEL_ROFORMER_MODEL = "model_mel_band_roformer_ep_3005_sdr_11.4360.ckpt"
MDX23C_HQ_MODEL = "MDX23C-8KFFT-InstVoc_HQ.ckpt"
KIM_VOCAL_2_MODEL = "Kim_Vocal_2.onnx"
MDX_VOC_FT_MODEL = "UVR-MDX-NET-Voc_FT.onnx"
MDX_HQ4_MODEL = "UVR-MDX-NET-Inst_HQ_4.onnx"
MDX_HQ3_MODEL = "UVR-MDX-NET-Inst_HQ_3.onnx"

KARAOKE_MDX_MODEL = "UVR_MDXNET_KARA_2.onnx"
KARAOKE_ROFORMER_MODEL = "mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt"
KARAOKE_GABOX_V2_MODEL = "mel_band_roformer_karaoke_gabox_v2.ckpt"
KARAOKE_GABOX_MODEL = "mel_band_roformer_karaoke_gabox.ckpt"
KARAOKE_BECRUILY_MODEL = "mel_band_roformer_karaoke_becruily.ckpt"

DEMUCS_6S_MODEL = "htdemucs_6s.yaml"
DEMUCS_4S_MODEL = "htdemucs.yaml"

MODEL_FILE_SUFFIXES = {".ckpt", ".onnx", ".pth", ".th", ".bin", ".safetensors"}
VIRTUAL_MODEL_IDS = {
    DEFAULT_VOCAL_MODEL,
    DEFAULT_KARAOKE_MODEL,
    DUAL_ONNX_MODEL,
}

VOCAL_MODEL_CATALOG: list[dict[str, Any]] = [
    {
        "id": DEFAULT_VOCAL_MODEL,
        "label": "Automatic",
        "description": "Adapts to your GPU/CPU and Quality preset: Dual-ONNX Fast on 4 GB/DirectML/CPU, Mel-Band RoFormer on Balanced, and BS-RoFormer 1296 on Studio.",
        "arch": "auto",
        "role": "primary_vocal",
        "used_for": "Adaptive Vocals / Instrumental preset",
        "speed": "Optimal",
        "quality": "Adaptive",
        "best_for": ["cuda", "mps", "directml", "vulkan", "cpu"],
    },
    {
        "id": DUAL_ONNX_MODEL,
        "label": "Dual-ONNX (Kim Vocal 2 + Inst HQ 3)",
        "description": "Runs Kim Vocal 2 for clean vocals and Inst HQ 3 for clean instrumentals. Eliminates single-pass ONNX bleed at 1–3 min GPU speed.",
        "arch": "mdx",
        "role": "primary_vocal",
        "used_for": "Fast bleed-free Vocals + Instrumental on CUDA, DirectML, or CPU",
        "speed": "Fast",
        "quality": "Very High",
        "best_for": ["cuda", "directml", "vulkan", "cpu"],
        "requires_files": [KIM_VOCAL_2_MODEL, MDX_HQ3_MODEL],
    },
    {
        "id": MEL_ROFORMER_KIM_MODEL,
        "label": "Mel-Band RoFormer (Kim)",
        "description": "Balanced transformer (~12.6 dB vocal SDR) with clean vocals, smooth reverb tails, and lower compute cost than BS-RoFormer.",
        "arch": "mdxc",
        "role": "primary_vocal",
        "used_for": "Balanced Vocals + Instrumental separation on NVIDIA CUDA / Apple Silicon",
        "speed": "Medium",
        "quality": "Very High",
        "best_for": ["cuda", "mps"],
    },
    {
        "id": BS_ROFORMER_1296_MODEL,
        "label": "BS-RoFormer 1296",
        "description": "Studio reference vocal separator (ep 368, ~12.96 SDR) with top-tier vocal isolation and minimal bleed.",
        "arch": "mdxc",
        "role": "primary_vocal",
        "used_for": "Studio-grade Vocals + Instrumental separation on NVIDIA CUDA / Apple Silicon",
        "speed": "Slow",
        "quality": "Highest",
        "best_for": ["cuda", "mps"],
    },
    {
        "id": BS_ROFORMER_MODEL,
        "label": "BS-RoFormer 1297 (Inst Priority)",
        "description": "Archival transformer (ep 317, ~12.98 SDR) slightly favoring instrumental cleanliness.",
        "arch": "mdxc",
        "role": "primary_vocal",
        "used_for": "Studio-grade Instrumental-priority separation on NVIDIA CUDA / Apple Silicon",
        "speed": "Slow",
        "quality": "Highest",
        "best_for": ["cuda", "mps"],
    },
    {
        "id": MDX23C_HQ_MODEL,
        "label": "MDX23C InstVoc HQ",
        "description": "Balanced middle-ground checkpoint cleaner than single ONNX models and much lighter than BS-RoFormer.",
        "arch": "mdxc",
        "role": "primary_vocal",
        "used_for": "Mid-weight Vocals + Instrumental separation",
        "speed": "Medium-Fast",
        "quality": "High",
        "best_for": ["cuda", "mps"],
    },
    {
        "id": KIM_VOCAL_2_MODEL,
        "label": "Kim Vocal 2 (ONNX)",
        "description": "Fast single-pass ONNX model trained for clean vocals (~10.2 vocal SDR) — great for guide vocals and pitch/FX analysis.",
        "arch": "mdx",
        "role": "primary_vocal",
        "used_for": "Fast clean-vocal extraction on CUDA, DirectML, or CPU",
        "speed": "Fastest",
        "quality": "High",
        "best_for": ["cuda", "directml", "vulkan", "cpu"],
    },
    {
        "id": MDX_VOC_FT_MODEL,
        "label": "MDX-Net Vocals FT (ONNX)",
        "description": "Vocal-focused ONNX model tuned for clean acapella extraction on DirectML or CPU.",
        "arch": "mdx",
        "role": "primary_vocal",
        "used_for": "Fast acapella / vocal-focused extraction",
        "speed": "Fast",
        "quality": "High",
        "best_for": ["directml", "cpu", "cuda"],
    },
    {
        "id": MDX_HQ4_MODEL,
        "label": "MDX-Net Inst HQ 4 (ONNX)",
        "description": "Fast ONNX model favoring crisp instrumentals (may leave mild instrumental bleed in the vocals stem).",
        "arch": "mdx",
        "role": "primary_vocal",
        "used_for": "Fast instrumental-focused extraction",
        "speed": "Fast",
        "quality": "Good",
        "best_for": ["directml", "cpu", "vulkan"],
    },
    {
        "id": MDX_HQ3_MODEL,
        "label": "MDX-Net Inst HQ 3 (ONNX)",
        "description": "Lightweight ONNX instrumental extractor — also paired with Kim Vocal 2 in Dual-ONNX mode.",
        "arch": "mdx",
        "role": "primary_vocal",
        "used_for": "Lightweight instrumental extraction & Dual-ONNX companion",
        "speed": "Fastest",
        "quality": "Good",
        "best_for": ["cpu", "directml", "vulkan", "cuda"],
    },
]

KARAOKE_MODEL_CATALOG: list[dict[str, Any]] = [
    {
        "id": DEFAULT_KARAOKE_MODEL,
        "label": "Automatic",
        "description": "Uses Mel-Band RoFormer Karaoke (ViperX) on Balanced & Studio CUDA/MPS for clean lead preservation, and UVR MDX-Net Karaoke 2 on Fast/DirectML/CPU.",
        "arch": "auto",
        "role": "karaoke_split",
        "used_for": "Adaptive Lead vs. Backing vocal split",
        "speed": "Optimal",
        "quality": "Adaptive",
        "best_for": ["cuda", "mps", "directml", "vulkan", "cpu"],
    },
    {
        "id": KARAOKE_ROFORMER_MODEL,
        "label": "Mel-Band RoFormer Karaoke (ViperX)",
        "description": "All-around transformer (10.20 SDR) that preserves doubled lead vocals and isolates backing harmonies cleanly under native FP16.",
        "arch": "mdxc",
        "role": "karaoke_split",
        "used_for": "Balanced & Studio Lead vs. Backing vocal split on CUDA / Apple Silicon",
        "speed": "Medium",
        "quality": "Highest",
        "best_for": ["cuda", "mps"],
    },
    {
        "id": KARAOKE_GABOX_V2_MODEL,
        "label": "Mel-Band RoFormer Karaoke (Gabox v2)",
        "description": "Updated Gabox transformer tuned for crisp harmony isolation and low backing-vocal bleed into lead stems.",
        "arch": "mdxc",
        "role": "karaoke_split",
        "used_for": "Alternative studio Lead vs. Backing vocal split on CUDA / Apple Silicon",
        "speed": "Medium",
        "quality": "Highest",
        "best_for": ["cuda", "mps"],
    },
    {
        "id": KARAOKE_GABOX_MODEL,
        "label": "Mel-Band RoFormer Karaoke (Gabox v1)",
        "description": "Original Gabox karaoke transformer; gentle on double-tracked choruses with minimal vocal artifacts.",
        "arch": "mdxc",
        "role": "karaoke_split",
        "used_for": "Lead vs. Backing vocal split on CUDA / Apple Silicon",
        "speed": "Medium",
        "quality": "Very High",
        "best_for": ["cuda", "mps"],
    },
    {
        "id": KARAOKE_BECRUILY_MODEL,
        "label": "Mel-Band RoFormer Karaoke (Becruily)",
        "description": "Heavyweight studio karaoke checkpoint (~1.72 GB) with strong lead retention on dense pop/rock mixes.",
        "arch": "mdxc",
        "role": "karaoke_split",
        "used_for": "Archival Lead vs. Backing vocal split on CUDA / Apple Silicon",
        "speed": "Slow",
        "quality": "Highest",
        "best_for": ["cuda", "mps"],
    },
    {
        "id": KARAOKE_MDX_MODEL,
        "label": "UVR MDX-Net Karaoke 2 (ONNX)",
        "description": "Lightweight ONNX lead-vs-backing vocal separator (~31 MB). Runs in seconds on GPU/DirectML/CPU, though doubled lead choruses may thin out.",
        "arch": "mdx",
        "role": "karaoke_split",
        "used_for": "Fast Lead vs. Backing vocal split (Fast mode, DirectML, CPU)",
        "speed": "Fastest",
        "quality": "Good",
        "best_for": ["cuda", "mps", "directml", "vulkan", "cpu"],
    },
]

ALL_TRACKED_MODELS: list[dict[str, Any]] = [
    *(m for m in VOCAL_MODEL_CATALOG if m["id"] not in VIRTUAL_MODEL_IDS),
    {
        "id": MEL_ROFORMER_MODEL,
        "label": "Mel-Band RoFormer (ep 3005 · Legacy)",
        "description": "Older 1.01 GB Mel-Band RoFormer checkpoint superseded by Mel-Band RoFormer (Kim). Safe to delete if unused.",
        "arch": "mdxc",
        "role": "primary_vocal",
        "used_for": "Legacy vocal separation (superseded by vocals_mel_band_roformer.ckpt)",
        "speed": "Medium",
        "quality": "High",
        "best_for": ["cuda", "mps"],
        "legacy": True,
    },
    *(m for m in KARAOKE_MODEL_CATALOG if m["id"] not in VIRTUAL_MODEL_IDS),
    {
        "id": DEMUCS_6S_MODEL,
        "label": "HTDemucs 6-Stem",
        "description": "Meta Demucs v4 6-stem instrument separator producing Drums, Bass, Guitar, Piano, and Other stems.",
        "arch": "demucs",
        "role": "multi_stem",
        "used_for": "Full mode multi-instrument separation (Drums, Bass, Guitar, Piano, Other)",
        "speed": "Medium",
        "quality": "High",
        "best_for": ["cuda", "mps", "cpu"],
    },
    {
        "id": DEMUCS_4S_MODEL,
        "label": "HTDemucs 4-Stem (Fast)",
        "description": "Faster Meta Demucs v4 4-stem separator (Drums, Bass, Other) used for Fast Full-mode runs.",
        "arch": "demucs",
        "role": "multi_stem",
        "used_for": "Fast Full-mode instrument separation (Drums, Bass, Other)",
        "speed": "Fast",
        "quality": "High",
        "best_for": ["cuda", "mps", "cpu"],
    },
]

_TRACKED_BY_ID: dict[str, dict[str, Any]] = {m["id"]: m for m in ALL_TRACKED_MODELS}
_KARAOKE_BY_ID: dict[str, dict[str, Any]] = {m["id"]: m for m in KARAOKE_MODEL_CATALOG}


def resolve_primary_separation(
    device: str,
    separation_quality: str = "balanced",
    configured_vocal_model: str = DEFAULT_VOCAL_MODEL,
) -> dict[str, Any]:
    if configured_vocal_model == DUAL_ONNX_MODEL:
        return {
            "kind": "dual_onnx",
            "vocal_model": KIM_VOCAL_2_MODEL,
            "inst_model": MDX_HQ3_MODEL,
            "display_name": "Dual-ONNX (Kim Vocal 2 + Inst HQ 3)",
        }

    if configured_vocal_model != DEFAULT_VOCAL_MODEL:
        entry = _TRACKED_BY_ID.get(configured_vocal_model)
        return {
            "kind": "single",
            "vocal_model": configured_vocal_model,
            "inst_model": None,
            "display_name": entry["label"] if entry else configured_vocal_model,
        }

    caps = device_capabilities().get(device, {})
    tier = caps.get("tier", "cpu")

    if device == "cuda":
        if tier in ("high", "mid"):
            if separation_quality == "studio":
                return {
                    "kind": "single",
                    "vocal_model": BS_ROFORMER_1296_MODEL,
                    "inst_model": None,
                    "display_name": "BS-RoFormer 1296",
                }
            return {
                "kind": "single",
                "vocal_model": MEL_ROFORMER_KIM_MODEL,
                "inst_model": None,
                "display_name": "Mel-Band RoFormer (Kim)",
            }
        if separation_quality == "fast":
            return {
                "kind": "dual_onnx",
                "vocal_model": KIM_VOCAL_2_MODEL,
                "inst_model": MDX_HQ3_MODEL,
                "display_name": "Dual-ONNX (Kim Vocal 2 + Inst HQ 3)",
            }
        if separation_quality == "balanced":
            return {
                "kind": "single",
                "vocal_model": MEL_ROFORMER_KIM_MODEL,
                "inst_model": None,
                "display_name": "Mel-Band RoFormer (Kim)",
            }
        return {
            "kind": "single",
            "vocal_model": BS_ROFORMER_1296_MODEL,
            "inst_model": None,
            "display_name": "BS-RoFormer 1296",
        }

    if device == "mps":
        if separation_quality == "fast":
            return {
                "kind": "single",
                "vocal_model": MDX23C_HQ_MODEL,
                "inst_model": None,
                "display_name": "MDX23C InstVoc HQ",
            }
        if separation_quality == "studio":
            return {
                "kind": "single",
                "vocal_model": BS_ROFORMER_1296_MODEL,
                "inst_model": None,
                "display_name": "BS-RoFormer 1296",
            }
        return {
            "kind": "single",
            "vocal_model": MEL_ROFORMER_KIM_MODEL,
            "inst_model": None,
            "display_name": "Mel-Band RoFormer (Kim)",
        }

    if separation_quality == "fast":
        return {
            "kind": "single",
            "vocal_model": KIM_VOCAL_2_MODEL,
            "inst_model": None,
            "display_name": "Kim Vocal 2 (ONNX)",
        }
    if separation_quality == "balanced":
        return {
            "kind": "dual_onnx",
            "vocal_model": KIM_VOCAL_2_MODEL,
            "inst_model": MDX_HQ3_MODEL,
            "display_name": "Dual-ONNX (Kim Vocal 2 + Inst HQ 3)",
        }
    return {
        "kind": "single",
        "vocal_model": MDX23C_HQ_MODEL,
        "inst_model": None,
        "display_name": "MDX23C InstVoc HQ",
    }


def resolve_vocal_model(
    device: str,
    separation_quality: str = "balanced",
    configured_vocal_model: str = DEFAULT_VOCAL_MODEL,
) -> str:
    plan = resolve_primary_separation(device, separation_quality, configured_vocal_model)
    if plan["kind"] == "dual_onnx":
        return DUAL_ONNX_MODEL
    return str(plan["vocal_model"])


def resolve_karaoke_split_model(
    device: str,
    separation_quality: str = "balanced",
    configured_karaoke_model: str = DEFAULT_KARAOKE_MODEL,
) -> str:
    if configured_karaoke_model and configured_karaoke_model != DEFAULT_KARAOKE_MODEL:
        return configured_karaoke_model
    if device in ("cuda", "mps") and separation_quality in ("balanced", "studio"):
        return KARAOKE_ROFORMER_MODEL
    return KARAOKE_MDX_MODEL


def resolve_demucs_model(separation_quality: str = "balanced") -> str:
    return DEMUCS_4S_MODEL if separation_quality == "fast" else DEMUCS_6S_MODEL


def list_separation_qualities(device: str) -> list[dict[str, Any]]:
    active_device = device if device in INFERENCE_DEVICES else "cpu"
    caps = device_capabilities().get(active_device, {})
    tier = caps.get("tier", "cpu")
    recommended_id = caps.get("recommended_quality") or "balanced"

    if active_device == "cuda" and tier == "entry":
        fast_sub = "Dual-ONNX + KARA 2 · Quickest"
        bal_sub = "Mel-Band RoFormer + RoFormer Karaoke (FP16)"
        studio_sub = "BS-RoFormer 1296 + RoFormer Karaoke"
    elif active_device == "cuda" and tier in ("high", "mid"):
        fast_sub = "Mel-Band RoFormer + KARA 2"
        bal_sub = "Mel-Band RoFormer + RoFormer Karaoke (FP16)"
        studio_sub = "BS-RoFormer 1296 + RoFormer Karaoke"
    elif active_device == "mps":
        fast_sub = "MDX23C HQ + KARA 2"
        bal_sub = "Mel-Band RoFormer + RoFormer Karaoke"
        studio_sub = "BS-RoFormer 1296 + RoFormer Karaoke"
    elif active_device == "directml":
        fast_sub = "Kim Vocal 2 + KARA 2 · GPU fast"
        bal_sub = "Dual-ONNX + KARA 2 · Cleanest ONNX"
        studio_sub = "MDX23C HQ + KARA 2 · Slow"
    else:
        fast_sub = "Kim Vocal 2 + KARA 2 · Best for CPU"
        bal_sub = "Dual-ONNX + KARA 2"
        studio_sub = "MDX23C HQ + KARA 2 · Very slow"

    return [
        {
            "id": "fast",
            "label": "Fast",
            "summary": fast_sub,
            "description": "Quickest karaoke turnaround using lightweight ONNX models—ideal for 4 GB VRAM laptops, CPU, DirectML, or bulk queues.",
            "recommended": recommended_id == "fast",
        },
        {
            "id": "balanced",
            "label": "Balanced",
            "summary": bal_sub,
            "description": "Best daily blend of clean 3-stem Karaoke isolation (Mel-Band RoFormer + RoFormer Karaoke in Native FP16) and turnaround speed.",
            "recommended": recommended_id == "balanced",
        },
        {
            "id": "studio",
            "label": "Studio",
            "summary": studio_sub,
            "description": "Archival vocal/instrumental isolation (BS-RoFormer 1296 + RoFormer Karaoke) with higher window overlap and Demucs shifts (~2× slower).",
            "recommended": recommended_id == "studio",
        },
    ]


def _companion_files(model_dir: Path, filename: str) -> list[Path]:
    stem = Path(filename).stem
    found: list[Path] = []
    primary = model_dir / filename
    if primary.is_file():
        found.append(primary)
    for ext in (".yaml", ".yml", ".json"):
        cand = model_dir / f"{stem}{ext}"
        if cand.is_file() and cand != primary:
            found.append(cand)
    return found


def _model_disk_size(model_dir: Path, filename: str) -> tuple[bool, int, list[str]]:
    files = _companion_files(model_dir, filename)
    primary = model_dir / filename
    if not primary.is_file():
        return False, 0, []
    total = 0
    names: list[str] = []
    for f in files:
        try:
            total += f.stat().st_size
            names.append(f.name)
        except OSError:
            pass
    return True, total, names


def list_vocal_models(
    model_dir: Path,
    device: str,
    separation_quality: str = "balanced",
) -> list[dict[str, Any]]:
    active_device = device if device in INFERENCE_DEVICES else "cpu"
    caps = device_capabilities().get(active_device, {})
    tier = caps.get("tier", "cpu")
    auto_plan = resolve_primary_separation(active_device, separation_quality, DEFAULT_VOCAL_MODEL)

    result: list[dict[str, Any]] = []
    for entry in VOCAL_MODEL_CATALOG:
        mid = entry["id"]
        arch = entry["arch"]
        if mid == DEFAULT_VOCAL_MODEL:
            installed = True
            size_bytes = 0
        elif mid == DUAL_ONNX_MODEL:
            req = entry.get("requires_files", [])
            statuses = [_model_disk_size(model_dir, f) for f in req]
            installed = all(s[0] for s in statuses)
            size_bytes = sum(s[1] for s in statuses)
        else:
            installed, size_bytes, _ = _model_disk_size(model_dir, mid)

        warning: str | None = None
        if active_device == "directml" and arch == "mdxc":
            warning = "PyTorch checkpoints run on CPU under DirectML. Pick Automatic or an ONNX model for GPU speed."
        elif active_device == "cpu" and arch == "mdxc":
            warning = "Transformer models are very slow on CPU; ONNX models are 5–10× faster."
        elif active_device == "cuda" and tier == "entry" and mid in (BS_ROFORMER_1296_MODEL, BS_ROFORMER_MODEL):
            warning = "Heavy on 4 GB / non-Tensor-Core GPUs (~20+ min/song). Pick Mel-Band RoFormer (Kim) or Dual-ONNX for faster runs."

        result.append({
            **{k: v for k, v in entry.items() if k != "requires_files"},
            "installed": installed,
            "size_bytes": size_bytes,
            "recommended": mid == DEFAULT_VOCAL_MODEL or active_device in entry["best_for"],
            "is_primary_recommended": mid == DEFAULT_VOCAL_MODEL,
            "resolved_model": auto_plan["display_name"] if mid == DEFAULT_VOCAL_MODEL else mid,
            "warning": warning,
        })
    return result


def list_karaoke_models(
    model_dir: Path,
    device: str,
    separation_quality: str = "balanced",
) -> list[dict[str, Any]]:
    active_device = device if device in INFERENCE_DEVICES else "cpu"
    caps = device_capabilities().get(active_device, {})
    tier = caps.get("tier", "cpu")
    auto_resolved = resolve_karaoke_split_model(active_device, separation_quality, DEFAULT_KARAOKE_MODEL)
    auto_entry = _KARAOKE_BY_ID.get(auto_resolved)

    result: list[dict[str, Any]] = []
    for entry in KARAOKE_MODEL_CATALOG:
        mid = entry["id"]
        arch = entry["arch"]
        if mid == DEFAULT_KARAOKE_MODEL:
            installed = True
            size_bytes = 0
        else:
            installed, size_bytes, _ = _model_disk_size(model_dir, mid)

        warning: str | None = None
        if active_device == "directml" and arch == "mdxc":
            warning = "PyTorch checkpoints run on CPU under DirectML. Pick Automatic or UVR MDX-Net Karaoke 2 for GPU speed."
        elif active_device == "cpu" and arch == "mdxc":
            warning = "Transformer karaoke models are slow on CPU; UVR MDX-Net Karaoke 2 is much faster."
        elif active_device == "cuda" and tier == "entry" and mid == KARAOKE_BECRUILY_MODEL:
            warning = "Large 1.72 GB checkpoint; ViperX or Gabox v2 runs faster on 4 GB GPUs."

        result.append({
            **entry,
            "installed": installed,
            "size_bytes": size_bytes,
            "recommended": mid == DEFAULT_KARAOKE_MODEL or active_device in entry["best_for"],
            "is_primary_recommended": mid == DEFAULT_KARAOKE_MODEL,
            "resolved_model": (auto_entry["label"] if auto_entry else auto_resolved)
            if mid == DEFAULT_KARAOKE_MODEL
            else mid,
            "warning": warning,
        })
    return result


def list_all_models(
    model_dir: Path,
    device: str,
    separation_quality: str = "balanced",
    configured_vocal_model: str = DEFAULT_VOCAL_MODEL,
    configured_karaoke_model: str = DEFAULT_KARAOKE_MODEL,
) -> dict[str, Any]:
    active_plan = resolve_primary_separation(device, separation_quality, configured_vocal_model)
    active_karaoke = resolve_karaoke_split_model(device, separation_quality, configured_karaoke_model)
    active_demucs = resolve_demucs_model(separation_quality)
    active_files = {
        f
        for f in (
            active_plan["vocal_model"],
            active_plan["inst_model"],
            active_karaoke,
            active_demucs,
        )
        if f
    }

    tracked_filenames: set[str] = set()
    models: list[dict[str, Any]] = []
    total_bytes = 0

    for entry in ALL_TRACKED_MODELS:
        mid = entry["id"]
        installed, size_bytes, files = _model_disk_size(model_dir, mid)
        tracked_filenames.add(mid)
        tracked_filenames.update(files)
        total_bytes += size_bytes
        models.append({
            "id": mid,
            "label": entry["label"],
            "description": entry["description"],
            "arch": entry["arch"],
            "role": entry["role"],
            "used_for": entry["used_for"],
            "speed": entry["speed"],
            "quality": entry["quality"],
            "best_for": entry["best_for"],
            "legacy": bool(entry.get("legacy", False)),
            "installed": installed,
            "in_active_preset": mid in active_files,
            "size_bytes": size_bytes,
            "files": files,
        })

    untracked: list[dict[str, Any]] = []
    if model_dir.is_dir():
        for entry in sorted(model_dir.iterdir(), key=lambda p: p.name.casefold()):
            if not entry.is_file() or entry.name in tracked_filenames:
                continue
            if entry.suffix.casefold() not in MODEL_FILE_SUFFIXES:
                continue
            try:
                size = entry.stat().st_size
            except OSError:
                size = 0
            total_bytes += size
            untracked.append({
                "id": entry.name,
                "label": entry.name,
                "description": "Cached model file in your models folder (not part of the active catalog).",
                "arch": entry.suffix.lstrip(".").lower(),
                "role": "other",
                "used_for": "Cached Demucs weight or custom/untracked checkpoint",
                "installed": True,
                "in_active_preset": False,
                "legacy": False,
                "size_bytes": size,
                "files": [entry.name],
            })

    return {
        "model_dir": str(model_dir),
        "total_bytes": total_bytes,
        "installed_count": sum(1 for m in models if m["installed"]) + len(untracked),
        "models": models,
        "untracked_files": untracked,
    }


def delete_model_files(model_dir: Path, model_id: str) -> dict[str, Any]:
    cleaned = model_id.strip()
    if (
        not cleaned
        or cleaned in VIRTUAL_MODEL_IDS
        or "/" in cleaned
        or "\\" in cleaned
        or ".." in cleaned
    ):
        raise ValueError("Invalid model identifier.")

    root = model_dir.resolve()
    target = (root / cleaned).resolve()
    if not target.is_relative_to(root) or target == root:
        raise ValueError("Invalid model path.")

    candidates = _companion_files(root, cleaned)
    if not candidates:
        raise FileNotFoundError(f"Model '{cleaned}' is not installed in {root}.")

    freed = 0
    removed: list[str] = []
    for path in candidates:
        resolved = path.resolve()
        if not resolved.is_relative_to(root) or not resolved.is_file():
            continue
        try:
            size = resolved.stat().st_size
            resolved.unlink()
            freed += size
            removed.append(resolved.name)
        except OSError as exc:
            raise OSError(f"Could not delete '{resolved.name}': {exc}") from exc

    return {"deleted": cleaned, "freed_bytes": freed, "removed_files": removed}