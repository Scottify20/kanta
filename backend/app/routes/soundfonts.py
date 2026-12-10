"""SoundFont (.sf2 / .sf3) inventory, download, upload, delete, and static streaming endpoints."""
from __future__ import annotations

import asyncio
import logging
import time
import uuid
from typing import Any

from fastapi import APIRouter, File, HTTPException, UploadFile
from fastapi.responses import FileResponse

from app.services.config import soundfonts as sf_service
from app.tasks import tasks_db

logger = logging.getLogger("uvicorn")
router = APIRouter(prefix="/api/soundfonts", tags=["SoundFonts"])

_download_lock = asyncio.Lock()
_active_downloads: dict[str, str] = {}


@router.get("")
def get_soundfonts() -> dict[str, Any]:
    return sf_service.list_soundfonts()


@router.get("/file/{filename}")
def serve_soundfont(filename: str) -> FileResponse:
    try:
        path = sf_service.resolve_soundfont_file(filename)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return FileResponse(
        path,
        media_type="application/octet-stream",
        filename=path.name,
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )


def _download_sf_sync(task_id: str, sf_id: str) -> None:
    task = tasks_db[task_id]
    try:
        task.update({"status": "processing", "progress": 15, "step": f"Downloading {sf_id}..."})
        sf_service.download_soundfont(sf_id)
        task.update({"status": "completed", "progress": 100, "step": f"Downloaded {sf_id}."})
    except Exception as exc:
        logger.warning("[SoundFonts] Download failed for %s: %s", sf_id, exc)
        task.update({"status": "failed", "step": "Download failed.", "error": str(exc)})
    finally:
        _active_downloads.pop(sf_id, None)


@router.post("/{sf_id}/download")
async def download_soundfont_endpoint(sf_id: str) -> dict[str, Any]:
    cleaned = sf_id.strip()
    if cleaned not in {item["id"] for item in sf_service.SOUNDFONT_CATALOG}:
        raise HTTPException(status_code=400, detail=f"Unknown SoundFont: '{cleaned}'")
    try:
        sf_service.resolve_soundfont_file(cleaned)
        return {"status": "already_installed", "soundfont_id": cleaned}
    except (FileNotFoundError, ValueError):
        pass

    async with _download_lock:
        existing = _active_downloads.get(cleaned)
        if existing and existing in tasks_db:
            return {"status": tasks_db[existing]["status"], "task_id": existing, "soundfont_id": cleaned}
        task_id = str(uuid.uuid4())
        tasks_db[task_id] = {
            "task_id": task_id,
            "kind": "soundfont_download",
            "soundfont_id": cleaned,
            "status": "pending",
            "progress": 0,
            "step": f"Starting download for {cleaned}...",
            "created_at": time.time(),
        }
        _active_downloads[cleaned] = task_id
        asyncio.create_task(asyncio.to_thread(_download_sf_sync, task_id, cleaned))
        return {"status": "pending", "task_id": task_id, "soundfont_id": cleaned}


@router.post("/upload")
async def upload_soundfont_endpoint(file: UploadFile = File(...)) -> dict[str, Any]:
    raw = await file.read(sf_service.MAX_SOUNDFONT_BYTES + 1)
    if len(raw) > sf_service.MAX_SOUNDFONT_BYTES:
        raise HTTPException(status_code=413, detail="SoundFont file exceeds 512 MB limit.")
    try:
        saved = await asyncio.to_thread(
            sf_service.save_uploaded_soundfont, file.filename or "custom.sf2", raw
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {
        "installed": saved.name,
        "size_bytes": saved.stat().st_size,
        "url": f"/api/soundfonts/file/{saved.name}",
    }


@router.delete("/{filename}")
def delete_soundfont_endpoint(filename: str) -> dict[str, Any]:
    try:
        return sf_service.delete_soundfont(filename)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc