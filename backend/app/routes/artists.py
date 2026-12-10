import asyncio
from typing import Any, Dict, Optional

from fastapi import APIRouter, Body, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from app.services.media.artist_info import (
    MAX_PHOTO_BYTES,
    apply_artist_photo_url,
    artist_photo_path,
    clear_artist_photo,
    get_artist_info,
    save_artist_photo_bytes,
    search_artist_photo_candidates,
)
from app.services.core.image_cache import get_optimized_image, is_optimizable_image

router = APIRouter(prefix="/api/artists", tags=["Artists"])


class ArtistPhotoSearchRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=200)
    sources: Optional[list[str]] = None
    limit: int = Field(default=12, ge=1, le=24)


class ArtistPhotoApplyRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=200)
    url: str = Field(..., min_length=1, max_length=2048)


@router.get("/photo/{photo_id}")
async def artist_photo(
    photo_id: str,
    request: Request,
    w: Optional[int] = Query(default=None, ge=32, le=2048),
) -> FileResponse:
    photo = await asyncio.to_thread(artist_photo_path, photo_id)
    if not photo:
        raise HTTPException(status_code=404, detail="Artist photo not found")

    has_version = bool(request.query_params.get("v"))
    headers: dict[str, str] = {
        "Access-Control-Allow-Origin": "*",
        "Cross-Origin-Resource-Policy": "cross-origin",
        "Cache-Control": (
            "public, max-age=31536000, immutable"
            if has_version
            else "public, max-age=3600, stale-while-revalidate=86400"
        ),
    }
    if w is not None and is_optimizable_image(photo):
        prefer_webp = "image/webp" in request.headers.get("accept", "").lower()
        target, media_type = await asyncio.to_thread(get_optimized_image, photo, w, prefer_webp)
        headers["Vary"] = "Accept"
        return FileResponse(target, media_type=media_type, headers=headers)

    media_type = {
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".png": "image/png",
        ".webp": "image/webp",
        ".gif": "image/gif",
    }.get(photo.suffix.lower(), "application/octet-stream")
    return FileResponse(photo, media_type=media_type, headers=headers)


@router.get("/info")
async def artist_info(
    request: Request,
    name: str = Query(..., min_length=1, max_length=200),
    folder: str | None = Query(None, min_length=1, max_length=255),
) -> Dict[str, Any]:
    if not name.strip():
        raise HTTPException(status_code=422, detail="name must not be empty")
    if folder and (folder in {".", ".."} or any(char in folder for char in ("/", "\\", "\x00"))):
        raise HTTPException(status_code=422, detail="Invalid artist folder")
    return await asyncio.to_thread(get_artist_info, name.strip(), folder, str(request.base_url))


@router.post("/photo/search")
async def search_artist_photos(
    body: ArtistPhotoSearchRequest = Body(...),
) -> Dict[str, Any]:
    candidates = await asyncio.to_thread(
        search_artist_photo_candidates,
        body.name.strip(),
        sources=body.sources,
        limit=body.limit,
    )
    return {"candidates": candidates}


@router.put("/photo/apply")
async def apply_artist_photo(
    request: Request,
    body: ArtistPhotoApplyRequest = Body(...),
) -> Dict[str, Any]:
    try:
        return await asyncio.to_thread(
            apply_artist_photo_url,
            body.name.strip(),
            body.url.strip(),
            str(request.base_url),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Could not download artist photo: {exc}") from exc


@router.post("/photo/upload")
async def upload_artist_photo(
    request: Request,
    name: str = Form(..., min_length=1, max_length=200),
    file: UploadFile = File(...),
) -> Dict[str, Any]:
    raw = await file.read(MAX_PHOTO_BYTES + 1)
    if len(raw) > MAX_PHOTO_BYTES:
        raise HTTPException(status_code=413, detail="Artist photo must be 15 MB or smaller")
    try:
        return await asyncio.to_thread(
            save_artist_photo_bytes,
            name.strip(),
            raw,
            str(request.base_url),
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.delete("/photo")
async def delete_artist_photo(
    name: str = Query(..., min_length=1, max_length=200),
) -> Dict[str, Any]:
    try:
        return await asyncio.to_thread(clear_artist_photo, name.strip())
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc