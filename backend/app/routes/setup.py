"""First-run onboarding status and hardware-aware asset installation routes."""
from __future__ import annotations

from typing import Any, Literal, Optional

from fastapi import APIRouter, Query
from pydantic import BaseModel

from app.services.config import assets
from app.services.core.hardware import INFERENCE_DEVICES, device_capabilities, system_resources
from app.services.config.settings import (
    DEFAULT_MIDI_LIBRARY_DIR,
    OUTPUT_MODES,
    SEPARATION_QUALITIES,
    get_default_output_dir,
    get_inference_device,
    get_midi_library_dir,
    get_output_mode,
    get_output_quality,
    get_separation_quality,
    get_ui_defaults,
    get_vocal_model,
    is_output_configured,
    list_separation_qualities,
    suggested_output_dir,
)

router = APIRouter(prefix="/api/setup", tags=["Setup"])


class SetupInstallRequest(BaseModel):
    full: Optional[bool] = None
    mode: Optional[Literal["basic", "karaoke", "full"]] = None
    separation_quality: Optional[Literal["fast", "balanced", "studio"]] = None
    device: Optional[Literal["cuda", "mps", "directml", "vulkan", "cpu"]] = None


def _setup_payload(
    *,
    device: Optional[str] = None,
    separation_quality: Optional[str] = None,
    mode: Optional[str] = None,
) -> dict[str, Any]:
    active_device = device if device in INFERENCE_DEVICES else get_inference_device()
    active_quality = (
        separation_quality if separation_quality in SEPARATION_QUALITIES else get_separation_quality()
    )
    active_mode = mode if mode in OUTPUT_MODES else get_output_mode()

    asset_state = assets.status(
        device=active_device,
        separation_quality=active_quality,
        mode=active_mode,
    )
    return {
        **asset_state,
        "output_configured": is_output_configured(),
        "output_dir": str(get_default_output_dir()),
        "suggested_output_dir": str(suggested_output_dir()),
        "midi_library_dir": str(get_midi_library_dir()),
        "default_midi_library_dir": str(DEFAULT_MIDI_LIBRARY_DIR.resolve()),
        "output_mode": active_mode,
        "output_quality": get_output_quality(),
        "separation_quality": active_quality,
        "separation_qualities": list_separation_qualities(active_device),
        "vocal_model": get_vocal_model(),
        "inference_device": active_device,
        "device_capabilities": device_capabilities(),
        "system_resources": system_resources(active_device),
        "ui_defaults": get_ui_defaults(),
    }


@router.get("/status")
def get_setup_status(
    device: Optional[str] = Query(default=None),
    quality: Optional[str] = Query(default=None),
    mode: Optional[str] = Query(default=None),
) -> dict[str, Any]:
    return _setup_payload(device=device, separation_quality=quality, mode=mode)


@router.post("/install")
def start_setup_install(request: SetupInstallRequest | None = None) -> dict[str, Any]:
    req = request or SetupInstallRequest()
    if req.mode in OUTPUT_MODES:
        target_mode = req.mode
    elif req.full is True:
        target_mode = "full"
    elif req.full is False:
        target_mode = "basic"
    else:
        target_mode = get_output_mode()

    target_device = req.device if req.device in INFERENCE_DEVICES else get_inference_device()
    target_quality = (
        req.separation_quality
        if req.separation_quality in SEPARATION_QUALITIES
        else get_separation_quality()
    )

    assets.start_install(
        full=(target_mode == "full"),
        mode=target_mode,
        device=target_device,
        separation_quality=target_quality,
    )
    return _setup_payload(
        device=target_device,
        separation_quality=target_quality,
        mode=target_mode,
    )