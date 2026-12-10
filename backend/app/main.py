import asyncio
from concurrent.futures import ThreadPoolExecutor
import mimetypes
import shutil
import sqlite3
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path, PurePosixPath
from typing import Optional

from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
import httpx

from app.tasks import tasks_db, TaskCancelledException
from app.routes.artists import router as artists_router
from app.routes.logs import router as logs_router
from app.routes.lyrics import router as lyrics_router
from app.routes.models import router as models_router
from app.routes.playlists import router as playlists_router
from app.routes.profiles import router as profiles_router
from app.routes.queue import router as queue_router, search_router, songs_router
from app.routes.settings import fs_router, router as settings_router
from app.routes.setup import router as setup_router
from app.routes.soundfonts import router as soundfonts_router
from app.services import library, log_buffer
from app.services.fsutil import safe_join, safe_upload_name
from app.services.image_cache import get_optimized_image, is_optimizable_image
from app.services.lyrics import (
    classify_lyrics_file,
    lyrics_locked,
    save_lyrics_result,
    saved_lyrics_files,
)
from app.services.metadata import sanitize_filename
from app.services.paths import configure_environment, output_work_dir, upload_dir
from app.services.queue_manager import queue_manager
from app.services.separator import (
    run_basic_pipeline,
    run_karaoke_3stem_pipeline,
    run_karaoke_pipeline,
)
from app.services.settings import (
    find_song_directory,
    get_midi_library_dir,
    get_output_dir,
    get_output_dirs,
    warm_up_devices,
)
from app.services.storage import ensure_output_root_available

# Configure CPU thread env caps and FFmpeg PATH as early as possible.
configure_environment()

# Ensure audio, MIDI/KAR, and SoundFont MIME types resolve cleanly on Windows and Linux.
mimetypes.add_type("audio/ogg", ".opus")
mimetypes.add_type("audio/midi", ".mid")
mimetypes.add_type("audio/midi", ".midi")
mimetypes.add_type("audio/midi", ".kar")
mimetypes.add_type("application/octet-stream", ".sf2")
mimetypes.add_type("application/octet-stream", ".sf3")

# Isolate Pillow cover resizing so fast grid scrolling never starves audio streaming or search.
_image_executor = ThreadPoolExecutor(max_workers=3, thread_name_prefix="kanta-img")


def _checkpoint_library_db() -> None:
    """Flush SQLite WAL frames cleanly on shutdown so kanta.db-wal stays compact."""
    try:
        from app.services import library_db

        checkpoint_fn = getattr(library_db, "checkpoint_wal", None)
        if callable(checkpoint_fn):
            checkpoint_fn()
            return

        conn_getter = getattr(library_db, "get_conn", None) or getattr(library_db, "_get_conn", None)
        if callable(conn_getter):
            conn = conn_getter()
            if isinstance(conn, sqlite3.Connection):
                conn.execute("PRAGMA wal_checkpoint(PASSIVE)")
                return

        db_path = getattr(library_db, "DB_PATH", None)
        if isinstance(db_path, (str, Path)) and Path(db_path).is_file():
            with sqlite3.connect(str(db_path), timeout=2.0) as conn:
                conn.execute("PRAGMA wal_checkpoint(PASSIVE)")
    except Exception:
        pass


@asynccontextmanager
async def lifespan(_app: FastAPI):
    log_buffer.install()
    warm_up_devices()
    library.warm_up()
    await queue_manager.start()
    try:
        yield
    finally:
        await queue_manager.stop()
        _image_executor.shutdown(wait=False)
        await asyncio.to_thread(_checkpoint_library_db)


class StreamSafeGZipMiddleware:
    """Compress JSON/API responses while bypassing SSE/NDJSON streams and binary media/SoundFonts."""

    def __init__(self, app, minimum_size: int = 1024) -> None:
        self.app = app
        self.gzip = GZipMiddleware(app, minimum_size=minimum_size)

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            path = scope.get("path", "")
            if path.endswith("/stream") or path.startswith(
                ("/media/", "/media-roots/", "/media-midi/", "/separated/", "/api/soundfonts/file/")
            ):
                await self.app(scope, receive, send)
                return
        await self.gzip(scope, receive, send)


app = FastAPI(title="Kanta API", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.add_middleware(StreamSafeGZipMiddleware, minimum_size=1024)


def _public_media_path(root: Path, relative: str) -> Optional[Path]:
    parts = PurePosixPath(relative.replace("\\", "/")).parts
    if any(part.casefold() == ".kanta" for part in parts):
        return None
    candidate = safe_join(root, relative)
    if candidate is None or any(
        part.casefold() == ".kanta" for part in candidate.relative_to(root.resolve()).parts
    ) or candidate.is_relative_to(output_work_dir(root).resolve()):
        return None
    return candidate


class PublicMediaFiles(StaticFiles):
    async def get_response(self, path, scope):
        if self.directory is None:
            raise HTTPException(status_code=404, detail="Media file not found")
        root = Path(self.directory)
        if _public_media_path(root, path) is None:
            raise HTTPException(status_code=404, detail="Media file not found")
        response = await super().get_response(path, scope)
        response.headers.setdefault("Access-Control-Allow-Origin", "*")
        response.headers.setdefault("Cross-Origin-Resource-Policy", "cross-origin")
        return response


# check_dir=False: the default folder may live on a drive that is currently unplugged.
app.mount(
    "/separated",
    PublicMediaFiles(directory=get_output_dir(), check_dir=False),
    name="separated",
)
app.include_router(logs_router)
app.include_router(lyrics_router)
app.include_router(queue_router)
app.include_router(songs_router)
app.include_router(settings_router)
app.include_router(models_router)
app.include_router(soundfonts_router)
app.include_router(profiles_router)
app.include_router(fs_router)
app.include_router(setup_router)
app.include_router(playlists_router)
app.include_router(artists_router)
app.include_router(search_router)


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


@app.get("/media/{file_path:path}")
async def get_media(
    file_path: str,
    request: Request,
    w: Optional[int] = Query(default=None, ge=32, le=2048),
) -> FileResponse:
    candidate = _public_media_path(get_output_dir(), file_path)
    return await _serve_media_file(candidate, request, w)


@app.get("/media-roots/{root_index}/{file_path:path}")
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


@app.get("/media-midi/{file_path:path}")
async def get_media_from_midi_root(
    file_path: str,
    request: Request,
    w: Optional[int] = Query(default=None, ge=32, le=2048),
) -> FileResponse:
    candidate = _public_media_path(get_midi_library_dir(), file_path)
    return await _serve_media_file(candidate, request, w)


async def process_audio_input(file: Optional[UploadFile], url: Optional[str]) -> Path:
    if not (file and file.filename) and not url:
        raise HTTPException(status_code=400, detail="Must provide a file with a filename or a url.")

    root = get_output_dir()
    try:
        await asyncio.to_thread(ensure_output_root_available, root)
        uploads = upload_dir(root)
        uploads.mkdir(parents=True, exist_ok=True)
    except (OSError, RuntimeError) as exc:
        raise HTTPException(status_code=503, detail=f"Output folder is unavailable: {exc}") from exc

    if file and file.filename:
        input_path = uploads / f"{uuid.uuid4()}_{safe_upload_name(file.filename)}"
        try:
            with input_path.open("wb") as buffer:
                await asyncio.to_thread(shutil.copyfileobj, file.file, buffer)
        except (OSError, ValueError) as exc:
            input_path.unlink(missing_ok=True)
            raise HTTPException(status_code=400, detail=f"Failed to save audio: {exc}") from exc
        return input_path

    if url:
        filename = safe_upload_name(url.split("?")[0].rsplit("/", 1)[-1], "downloaded_track.flac")
        input_path = uploads / f"{uuid.uuid4()}_{filename}"
        try:
            async with httpx.AsyncClient(follow_redirects=True, timeout=60.0) as client:
                resp = await client.get(url)
                resp.raise_for_status()
                await asyncio.to_thread(input_path.write_bytes, resp.content)
            return input_path
        except (httpx.HTTPError, OSError, ValueError) as exc:
            input_path.unlink(missing_ok=True)
            raise HTTPException(status_code=400, detail=f"Failed to download audio: {exc}") from exc
    raise HTTPException(status_code=400, detail="Must provide a file with a filename or a url.")


def _output_http_base_url(output_song_dir: Path, output_root: Path, base_url: str) -> Optional[str]:
    relative = output_song_dir.relative_to(output_root).as_posix()
    if output_root == get_output_dir():
        return f"{base_url.rstrip('/')}/media/{relative}"
    roots = get_output_dirs()
    if output_root in roots:
        return f"{base_url.rstrip('/')}/media-roots/{roots.index(output_root)}/{relative}"
    return None


@app.get("/health")
def health_check():
    return {"status": "ok", "app": "Kanta Backend"}


def _inspect_local_lyrics(artist: str, album: str, title: str):
    song_location = find_song_directory(artist, album, title)
    song_dir = song_location[0] if song_location else None
    local_lyrics_dir = song_dir / "lyrics" if song_dir else None
    local_files = saved_lyrics_files(local_lyrics_dir) if local_lyrics_dir else []
    word_ttml = next(
        (
            path
            for path in local_files
            if path.suffix.lower() == ".ttml" and classify_lyrics_file(path) == "word"
        ),
        None,
    )
    if word_ttml:
        return ("hit", {"ttml": word_ttml.read_text(encoding="utf-8"), "lrc": None}, song_dir, None)
    if local_lyrics_dir is not None and lyrics_locked(local_lyrics_dir):
        local_line = next(iter(local_files), None)
        if local_line is None:
            return ("locked_empty", None, song_dir, None)
        payload: dict[str, Optional[str]] = {"ttml": None, "lrc": None}
        payload["ttml" if local_line.suffix.lower() == ".ttml" else "lrc"] = (
            local_line.read_text(encoding="utf-8")
        )
        return ("hit", payload, song_dir, None)
    saved_line = next((path for path in local_files if classify_lyrics_file(path) == "line"), None)
    return ("fetch", None, song_dir, saved_line)


@app.get("/api/blyrics/getLyrics")
async def get_better_lyrics(
    s: str,
    a: str,
    d: int = 1,
    al: Optional[str] = None,
):
    artist = sanitize_filename(a)
    album = sanitize_filename(al or "Unknown Album")
    title = sanitize_filename(s)
    state, local_payload, song_dir, saved_line = await asyncio.to_thread(
        _inspect_local_lyrics, artist, album, title
    )
    if state == "hit" and local_payload is not None:
        return local_payload
    if state == "locked_empty":
        raise HTTPException(status_code=404, detail="No lyrics available")

    params = {"s": s, "a": a, "d": d}
    if al:
        params["al"] = al
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            response = await client.get("https://lyrics-api.boidu.dev/getLyrics", params=params)
        data = response.json()
        saved_result = None
        if response.status_code == 200 and isinstance(data, dict) and song_dir is not None:
            def _persist():
                ldir = song_dir / "lyrics"
                ldir.mkdir(parents=True, exist_ok=True)
                res = save_lyrics_result(ldir, title, data.get("ttml"), data.get("lrc"))
                if res:
                    library.invalidate(song_dir)
                return res

            saved_result = await asyncio.to_thread(_persist)
        if saved_result:
            return JSONResponse(content=saved_result, status_code=response.status_code)
        if saved_line:
            text = await asyncio.to_thread(saved_line.read_text, "utf-8")
            payload: dict[str, Optional[str]] = {"ttml": None, "lrc": None}
            payload["ttml" if saved_line.suffix.lower() == ".ttml" else "lrc"] = text
            return JSONResponse(content=payload, status_code=response.status_code)
        return JSONResponse(content=data, status_code=response.status_code)
    except (httpx.HTTPError, ValueError) as exc:
        if saved_line:
            text = await asyncio.to_thread(saved_line.read_text, "utf-8")
            payload = {"ttml": None, "lrc": None}
            payload["ttml" if saved_line.suffix.lower() == ".ttml" else "lrc"] = text
            return payload
        raise HTTPException(status_code=502, detail=f"Lyrics provider request failed: {exc}") from exc


@app.get("/api/status/{task_id}")
def get_task_status(task_id: str):
    if task_id not in tasks_db:
        raise HTTPException(status_code=404, detail="Task ID not found")
    return tasks_db[task_id]


@app.post("/api/cancel/{task_id}")
def cancel_task(task_id: str):
    if task_id not in tasks_db:
        raise HTTPException(status_code=404, detail="Task ID not found")
    task = tasks_db[task_id]
    if task["status"] in ["completed", "failed", "cancelled"]:
        return {"status": task["status"], "message": f"Task already {task['status']}"}
    task["cancel_requested"] = True
    task["status"] = "cancelling"
    task["step"] = "Abortion requested..."
    return {"status": "cancelling", "task_id": task_id}


@app.post("/api/separate-basic")
async def separate_basic_endpoint(
    request: Request,
    file: Optional[UploadFile] = File(None),
    url: Optional[str] = Form(None),
    task_id: Optional[str] = Form(None),
):
    active_task_id = task_id or str(uuid.uuid4())
    tasks_db[active_task_id] = {
        "task_id": active_task_id,
        "status": "pending",
        "progress": 0,
        "step": "Initializing...",
        "cancel_requested": False,
        "created_at": time.time(),
    }

    input_path = await process_audio_input(file, url)
    try:
        output_song_dir = await queue_manager.run_exclusive(
            run_basic_pipeline, input_path, active_task_id
        )
        library.invalidate(output_song_dir)
        output_root = input_path.parent.parent.parent
        result = {
            "status": "success",
            "task_id": active_task_id,
            "type": "basic",
            "folder_path": str(output_song_dir.resolve()),
            "http_base_url": _output_http_base_url(output_song_dir, output_root, str(request.base_url)),
        }
        tasks_db[active_task_id].update({"status": "completed", "progress": 100, "step": "Completed.", "result": result})
        return result
    except TaskCancelledException as e:
        tasks_db[active_task_id].update({"status": "cancelled", "step": "Cancelled by user.", "error": str(e)})
        raise HTTPException(status_code=499, detail="Task cancelled.")
    except Exception as e:
        tasks_db[active_task_id].update({"status": "failed", "step": "Error.", "error": str(e)})
        raise HTTPException(status_code=500, detail=f"Separation failed: {str(e)}")
    finally:
        if input_path.exists():
            input_path.unlink()


@app.post("/api/separate-karaoke")
async def separate_karaoke_endpoint(
    request: Request,
    file: Optional[UploadFile] = File(None),
    url: Optional[str] = Form(None),
    task_id: Optional[str] = Form(None),
):
    active_task_id = task_id or str(uuid.uuid4())
    tasks_db[active_task_id] = {
        "task_id": active_task_id,
        "status": "pending",
        "progress": 0,
        "step": "Initializing...",
        "cancel_requested": False,
        "created_at": time.time(),
    }

    input_path = await process_audio_input(file, url)
    try:
        output_song_dir = await queue_manager.run_exclusive(
            run_karaoke_3stem_pipeline, input_path, active_task_id
        )
        library.invalidate(output_song_dir)
        output_root = input_path.parent.parent.parent
        result = {
            "status": "success",
            "task_id": active_task_id,
            "type": "karaoke",
            "folder_path": str(output_song_dir.resolve()),
            "http_base_url": _output_http_base_url(output_song_dir, output_root, str(request.base_url)),
        }
        tasks_db[active_task_id].update({"status": "completed", "progress": 100, "step": "Completed.", "result": result})
        return result
    except TaskCancelledException as e:
        tasks_db[active_task_id].update({"status": "cancelled", "step": "Cancelled by user.", "error": str(e)})
        raise HTTPException(status_code=499, detail="Task cancelled.")
    except Exception as e:
        tasks_db[active_task_id].update({"status": "failed", "step": "Error.", "error": str(e)})
        raise HTTPException(status_code=500, detail=f"Separation failed: {str(e)}")
    finally:
        if input_path.exists():
            input_path.unlink()


@app.post("/api/separate-full")
async def separate_full_endpoint(
    request: Request,
    file: Optional[UploadFile] = File(None),
    url: Optional[str] = Form(None),
    task_id: Optional[str] = Form(None),
):
    active_task_id = task_id or str(uuid.uuid4())
    tasks_db[active_task_id] = {
        "task_id": active_task_id,
        "status": "pending",
        "progress": 0,
        "step": "Initializing...",
        "cancel_requested": False,
        "created_at": time.time(),
    }

    input_path = await process_audio_input(file, url)
    try:
        output_song_dir = await queue_manager.run_exclusive(
            run_karaoke_pipeline, input_path, active_task_id
        )
        library.invalidate(output_song_dir)
        output_root = input_path.parent.parent.parent
        result = {
            "status": "success",
            "task_id": active_task_id,
            "type": "full",
            "folder_path": str(output_song_dir.resolve()),
            "http_base_url": _output_http_base_url(output_song_dir, output_root, str(request.base_url)),
        }
        tasks_db[active_task_id].update({"status": "completed", "progress": 100, "step": "Completed.", "result": result})
        return result
    except TaskCancelledException as e:
        tasks_db[active_task_id].update({"status": "cancelled", "step": "Cancelled by user.", "error": str(e)})
        raise HTTPException(status_code=499, detail="Task cancelled.")
    except Exception as e:
        tasks_db[active_task_id].update({"status": "failed", "step": "Error.", "error": str(e)})
        raise HTTPException(status_code=500, detail=f"Separation failed: {str(e)}")
    finally:
        if input_path.exists():
            input_path.unlink()