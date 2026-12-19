"""FastAPI application entrypoint, lifespan management, middleware, and router registration."""
import asyncio
from contextlib import asynccontextmanager
import logging
import mimetypes

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse

from app.routes.artists import router as artists_router
from app.routes.logs import router as logs_router
from app.routes.lyrics import blyrics_router, router as lyrics_router
from app.routes.media import router as media_router, shutdown_media_executor
from app.routes.models import router as models_router
from app.routes.party_remote import router as party_remote_router
from app.routes.performances import router as performances_router
from app.routes.playlists import router as playlists_router
from app.routes.profiles import router as profiles_router
from app.routes.queue import router as queue_router
from app.routes.settings import fs_router, router as settings_router
from app.routes.setup import router as setup_router
from app.routes.song_analysis import shutdown_song_analysis_executor
from app.routes.songs import search_router, songs_router
from app.routes.soundfonts import router as soundfonts_router
from app.routes.tasks import router as tasks_router
from app.services.analysis.batch.midi_archive import clear_midi_preview_cache
from app.services.catalog import db as catalog_db, service as catalog
from app.services.config.settings import warm_up_devices
from app.services.core import log_buffer
from app.services.core.paths import configure_environment
from app.services.core.power_guard import shutdown_heavy_executor
from app.services.lyrics.providers import close_http_client as close_lyrics_http_client
from app.services.media.cover_art import close_http_client as close_cover_http_client
from app.services.party.gateway import party_gateway
from app.services.separation.queue_manager import queue_manager

# Configure CPU thread env caps and FFmpeg PATH as early as possible.
configure_environment()

# Ensure audio, MIDI/KAR, and SoundFont MIME types resolve cleanly on Windows and Linux.
mimetypes.add_type("audio/ogg", ".opus")
mimetypes.add_type("audio/midi", ".mid")
mimetypes.add_type("audio/midi", ".midi")
mimetypes.add_type("audio/midi", ".kar")
mimetypes.add_type("application/octet-stream", ".sf2")
mimetypes.add_type("application/octet-stream", ".sf3")


def _checkpoint_catalog_db() -> None:
    """Flush SQLite WAL frames cleanly and close tracked connections on shutdown."""
    try:
        catalog_db.checkpoint_wal()
    except Exception:
        pass
    try:
        catalog_db.close_all_conns()
    except Exception:
        pass


@asynccontextmanager
async def lifespan(_app: FastAPI):
    log_buffer.install()
    warm_up_devices()
    catalog.warm_up()
    await queue_manager.start()
    try:
        yield
    finally:
        await party_gateway.stop()
        await queue_manager.stop()
        shutdown_media_executor()
        shutdown_song_analysis_executor()
        shutdown_heavy_executor()
        clear_midi_preview_cache()
        close_lyrics_http_client()
        close_cover_http_client()
        await asyncio.to_thread(_checkpoint_catalog_db)


class StreamSafeGZipMiddleware:
    """Compress JSON/API responses while bypassing SSE/NDJSON streams and binary media/SoundFonts."""

    def __init__(self, app, minimum_size: int = 1024) -> None:
        self.app = app
        self.gzip = GZipMiddleware(app, minimum_size=minimum_size)

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            path = scope.get("path", "")
            if path.endswith("/stream") or path.startswith(
                ("/media/", "/media-roots/", "/media-midi/", "/api/soundfonts/file/")
            ):
                await self.app(scope, receive, send)
                return
        await self.gzip(scope, receive, send)


app = FastAPI(title="Kanta API", lifespan=lifespan)
_sys_logger = logging.getLogger("uvicorn")


@app.exception_handler(PermissionError)
async def _permission_error_handler(_request: Request, exc: PermissionError):
    _sys_logger.warning("[FS] Permission denied: %s", exc.filename or exc)
    return JSONResponse(
        status_code=403,
        content={
            "detail": (
                f"Permission denied writing {exc.filename or 'file'}. "
                "Check file or folder permissions."
            )
        },
    )

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.add_middleware(StreamSafeGZipMiddleware, minimum_size=1024)

app.include_router(media_router)
app.include_router(tasks_router)
app.include_router(logs_router)
app.include_router(lyrics_router)
app.include_router(blyrics_router)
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
app.include_router(party_remote_router)
app.include_router(performances_router)


@app.get("/health")
def health_check():
    return {"status": "ok", "app": "Kanta Backend"}
