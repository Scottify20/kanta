"""Media file serving routes with isolated Pillow resizing and CORS/CORP headers."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PurePosixPath
from typing import Optional

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import FileResponse

from app.services.config.settings import (
    get_midi_library_dir,
    get_output_dir,
    get_output_dirs,
)
from app.services.core.fsutil import safe_join
from app.services.core.image_cache import get_optimized_image, is_optimizable_image
from app.services.core.paths import output_work_dir

router = APIRouter(tags=["Media"])

# Isolate Pillow cover resizing so fast grid scrolling never starves audio streaming or search.
_image_executor = ThreadPoolExecutor(max_workers=3, thread_name_prefix="kanta-img")


def shutdown_media_executor() -> None:
    _image_executor.shutdown(wait=False)


def _public_media_path(root: Path, relative: str) -> Optional[Path]:
    parts = PurePosixPath(relative.replace("\\", "/")).parts
    if any(part.casefold() == ".kanta" for part in parts):
        return None
    candidate = safe_join(root, relative)
    if (
        candidate is None
        or any(part.casefold() == ".kanta" for part in candidate.relative_to(root.resolve()).parts)
        or candidate.is_relative_to(output_work_dir(root).resolve())
    ):
        return None
    return candidate


async def _serve_media_file(
    candidate: Optional[Path],
    request: Request,
    width: Optional[int],
) -> FileResponse:
    if candidate is None or not await asyncio.to_thread(candidate.is_file):
        raise HTTPException(status_code=404, detail="Media file not found")

    # Always attach CORS headers so cached non-CORS <img> loads never poison canvas/colorthief requests.
    headers: dict[str, str] = {
        "Access-Control-Allow-Origin": "*",
        "Cross-Origin-Resource-Policy": "cross-origin",
    }
    has_version = bool(request.query_params.get("v"))

    if width is not None and is_optimizable_image(candidate):
        prefer_webp = "image/webp" in request.headers.get("accept", "").lower()
        loop = asyncio.get_running_loop()
        target, media_type = await loop.run_in_executor(
            _image_executor,
            get_optimized_image,
            candidate,
            width,
            prefer_webp,
        )
        headers["Vary"] = "Accept"
        headers["Cache-Control"] = (
            "public, max-age=31536000, immutable"
            if has_version
            else "public, max-age=86400, stale-while-revalidate=604800"
        )
        return FileResponse(target, media_type=media_type, headers=headers)

    if is_optimizable_image(candidate):
        headers["Cache-Control"] = (
            "public, max-age=31536000, immutable"
            if has_version
            else "public, max-age=86400, stale-while-revalidate=604800"
        )
    elif has_version:
        # Versioned audio stems, MIDI/KAR, lyrics, and melody files can safely cache immutably.
        headers["Cache-Control"] = "public, max-age=31536000, immutable"
    return FileResponse(candidate, headers=headers)


@router.get("/media/{file_path:path}")
async def get_media(
    file_path: str,
    request: Request,
    w: Optional[int] = Query(default=None, ge=32, le=2048),
) -> FileResponse:
    candidate = _public_media_path(get_output_dir(), file_path)
    return await _serve_media_file(candidate, request, w)


@router.get("/media-roots/{root_index}/{file_path:path}")
async def get_media_from_root(
    root_index: int,
    file_path: str,
    request: Request,
    w: Optional[int] = Query(default=None, ge=32, le=2048),
) -> FileResponse:
    roots = get_output_dirs()
    if root_index < 0 or root_index >= len(roots):
        raise HTTPException(status_code=404, detail="Media file not found")
    candidate = _public_media_path(roots[root_index], file_path)
    return await _serve_media_file(candidate, request, w)


@router.get("/media-midi/{file_path:path}")
async def get_media_from_midi_root(
    file_path: str,
    request: Request,
    w: Optional[int] = Query(default=None, ge=32, le=2048),
) -> FileResponse:
    candidate = _public_media_path(get_midi_library_dir(), file_path)
    return await _serve_media_file(candidate, request, w)
