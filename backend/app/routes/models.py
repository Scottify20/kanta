"""AI model inventory, descriptions, pre-download, and safe deletion endpoints."""
from __future__ import annotations

import asyncio
import logging
import time
import uuid
from typing import Any

from fastapi import APIRouter, HTTPException

from app.services.config import model_registry
from app.services.separation import pipeline as separator_service
from app.services.core.hardware import get_torch_import_error, system_resources
from app.services.config.settings import (
    get_inference_device,
    get_karaoke_model,
    get_model_dir,
    get_separation_quality,
    get_vocal_model,
)
from app.tasks import tasks_db

logger = logging.getLogger("uvicorn")
router = APIRouter(prefix="/api/models", tags=["Models"])

_download_lock = asyncio.Lock()
_active_downloads: dict[str, str] = {}


@router.get("")
def list_models_inventory() -> dict[str, Any]:
    inventory = model_registry.list_all_models(
        get_model_dir(),
        get_inference_device(),
        get_separation_quality(),
        get_vocal_model(),
        get_karaoke_model(),
    )
    return {
        **inventory,
        "separation_active": separator_service.is_separation_active(),
        "system_resources": system_resources(get_inference_device()),
    }


@router.delete("/{model_id}")
def delete_model(model_id: str) -> dict[str, Any]:
    if separator_service.is_separation_active():
        raise HTTPException(
            status_code=409,
            detail="Cannot delete models while stem separation is running. Pause or finish the queue first.",
        )
    separator_service.flush_separator_cache()
    try:
        result = model_registry.delete_model_files(get_model_dir(), model_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return result


def _download_model_sync(task_id: str, model_id: str) -> None:
    task = tasks_db[task_id]
    try:
        root_torch_err = get_torch_import_error()
        if root_torch_err:
            raise RuntimeError(f"PyTorch failed to initialize at startup: {root_torch_err}")

        task.update({"status": "processing", "progress": 10, "step": f"Downloading {model_id}..."})
        model_dir = get_model_dir()
        model_dir.mkdir(parents=True, exist_ok=True)
        from audio_separator.separator import Separator

        sep = Separator(model_file_dir=str(model_dir))
        sep.download_model_files(model_id)
        task.update({
            "status": "completed",
            "progress": 100,
            "step": f"Downloaded {model_id}.",
        })
    except Exception as exc:
        root_torch_err = get_torch_import_error()
        err_msg = str(exc)
        if root_torch_err and "only be initialized once" in err_msg:
            err_msg = f"PyTorch failed to initialize at startup: {root_torch_err}"
        logger.exception("[Models] Failed to download %s: %s", model_id, err_msg)
        task.update({"status": "failed", "step": "Download failed.", "error": err_msg})
    finally:
        _active_downloads.pop(model_id, None)


@router.post("/{model_id}/download")
async def download_model(model_id: str) -> dict[str, Any]:
    cleaned = model_id.strip()
    if cleaned not in {m["id"] for m in model_registry.ALL_TRACKED_MODELS}:
        raise HTTPException(status_code=400, detail=f"Unknown tracked model: '{cleaned}'")

    model_dir = get_model_dir()
    if (model_dir / cleaned).is_file():
        return {"status": "already_installed", "model_id": cleaned}

    async with _download_lock:
        existing_tid = _active_downloads.get(cleaned)
        if existing_tid and existing_tid in tasks_db:
            return {"status": tasks_db[existing_tid]["status"], "task_id": existing_tid, "model_id": cleaned}

        task_id = str(uuid.uuid4())
        tasks_db[task_id] = {
            "task_id": task_id,
            "kind": "model_download",
            "model_id": cleaned,
            "status": "pending",
            "progress": 0,
            "step": f"Starting download for {cleaned}...",
            "created_at": time.time(),
        }
        _active_downloads[cleaned] = task_id
        asyncio.create_task(asyncio.to_thread(_download_model_sync, task_id, cleaned))
        return {"status": "pending", "task_id": task_id, "model_id": cleaned}