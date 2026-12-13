"""On-demand LAN gateway (0.0.0.0:<port>) with strict allowlist FastAPI ASGI application."""
from __future__ import annotations

import asyncio
import errno
import json
import logging
import os
import socket
import sys
import time
import uuid
from pathlib import Path
from typing import Any, Literal, Optional
from urllib.parse import parse_qs, quote, urlparse

import uvicorn
from fastapi import FastAPI, HTTPException, Query, Request, Response
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, HTMLResponse, RedirectResponse, StreamingResponse
from pydantic import BaseModel, Field

from app.routes.media import _image_executor, _public_media_path
from app.routes.queue import _schedule_queue_enrichment, build_queue_snapshot
from app.services.catalog import service as library
from app.services.config.settings import (
    find_song_directory,
    get_midi_library_dir,
    get_output_dir,
    get_output_dirs,
)
from app.services.core.fsutil import safe_join
from app.services.core.image_cache import get_optimized_image, is_optimizable_image
from app.services.core.paths import BACKEND_DIR, is_frozen
from app.services.media.tagging import read_display_names, read_duration
from app.services.midi.karaoke import find_song_midi_file
from app.services.party.state import party_hub
from app.services.separation.queue_manager import QueueItem, QueuePriority, queue_manager

logger = logging.getLogger("uvicorn")

DEFAULT_LAN_PORT = 8040
LAN_PORT_SCAN_SPAN = 20
COOKIE_NAME = "kanta_party_token"
HEARTBEAT_SECONDS = 15.0
ALLOWED_COVER_WIDTHS = (64, 128, 256, 384)
_COVER_PREVIEW_CACHE: dict[str, bytes] = {}
_COVER_PREVIEW_CACHE_MAX = 64
_COVER_PREVIEW_MAX_BYTES = 1_500_000

_ALLOWED_SORTS = {
    "az",
    "za",
    "best-fit",
    "recent",
    "artist",
    "album",
    "year-new",
    "year-old",
    "longest",
    "shortest",
    "most-songs",
}

_SECURITY_CSP = (
    "default-src 'self'; "
    "img-src 'self' data: blob:; "
    "style-src 'self' 'unsafe-inline'; "
    "script-src 'self'; "
    "connect-src 'self'; "
    "font-src 'self'; "
    "frame-ancestors 'none'; "
    "base-uri 'self'"
)

_FALLBACK_REMOTE_HTML = """<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="theme-color" content="#12161d">
  <title>Kanta Party Remote</title>
  <style>
    html, body { margin: 0; min-height: 100dvh; background: #12161d; color: #f8fafc;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      display: grid; place-items: center; padding: 1.5rem; box-sizing: border-box; }
    .card { max-width: 24rem; padding: 1.5rem; border-radius: 1.25rem;
      background: rgba(26, 31, 39, 0.85); box-shadow: inset 0 1px 0 rgba(255,255,255,0.2), 0 20px 44px rgba(0,0,0,0.45);
      text-align: center; }
    h1 { margin: 0 0 0.5rem; font-size: 1.2rem; }
    p { margin: 0; color: rgba(255,255,255,0.72); font-size: 0.94rem; line-height: 1.45; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Kanta Party Remote</h1>
    <p>Mobile remote bundle is not built yet. Run <code>npm run build:remote</code> to serve the mobile app.</p>
  </main>
</body>
</html>
"""


def resolve_remote_dist_dir() -> Optional[Path]:
    env_dir = os.environ.get("KANTA_REMOTE_DIST_DIR", "").strip()
    if env_dir:
        candidate = Path(env_dir).expanduser().resolve()
        if (candidate / "index.html").is_file():
            return candidate

    candidates: list[Path] = []
    bundle = getattr(sys, "_MEIPASS", None)
    if bundle:
        candidates.append(Path(bundle) / "remote_web")
    if is_frozen():
        candidates.append(Path(sys.executable).resolve().parent / "remote_web")
    candidates.append(BACKEND_DIR.parent / "frontend" / "dist" / "remote" / "browser")

    for directory in candidates:
        if (directory / "index.html").is_file():
            return directory.resolve()
    return None


def _clamp_cover_width(width: Optional[int]) -> int:
    if width is None:
        return 128
    return min(ALLOWED_COVER_WIDTHS, key=lambda allowed: abs(allowed - width))


def rewrite_cover_url(raw_url: Optional[str], width: int = 128) -> Optional[str]:
    if not raw_url or not isinstance(raw_url, str):
        return None
    parsed = urlparse(raw_url.strip())
    path = parsed.path or ""
    query = parse_qs(parsed.query)
    version = query.get("v", [None])[0]
    clamped_w = _clamp_cover_width(width)

    scope: Optional[str] = None
    rel: Optional[str] = None

    if path.startswith(("/rapi/cover/", "/rapi/artist-photo/")):
        base_out = path
    elif path.startswith("/api/artists/photo/"):
        photo_id = path[len("/api/artists/photo/") :].strip("/")
        if not photo_id:
            return None
        base_out = f"/rapi/artist-photo/{photo_id}"
    else:
        if path.startswith("/media/"):
            scope = "default"
            rel = path[len("/media/") :]
        elif path.startswith("/media-midi/"):
            scope = "midi"
            rel = path[len("/media-midi/") :]
        elif path.startswith("/media-roots/"):
            rest = path[len("/media-roots/") :]
            if "/" in rest:
                idx_str, rel_part = rest.split("/", 1)
                if idx_str.isdigit():
                    scope = f"root-{idx_str}"
                    rel = rel_part
        if not scope or not rel:
            return None
        base_out = f"/rapi/cover/{scope}/{rel}"

    params = [f"w={clamped_w}"]
    if version:
        params.append(f"v={quote(str(version), safe='')}")
    return f"{base_out}?{'&'.join(params)}"


def _extract_token(request: Request) -> Optional[str]:
    header = request.headers.get("x-party-token")
    if header and header.strip():
        return header.strip()
    auth = request.headers.get("authorization")
    if auth and auth.lower().startswith("bearer "):
        tok = auth[7:].strip()
        if tok:
            return tok
    q = request.query_params.get("t")
    if q and q.strip():
        return q.strip()
    cookie = request.cookies.get(COOKIE_NAME)
    if cookie and cookie.strip():
        return cookie.strip()
    return None


def _require_token(request: Request) -> str:
    token = _extract_token(request)
    if not party_hub.verify_token(token):
        raise HTTPException(status_code=401, detail="session_revoked")
    assert token is not None
    return token


def _extract_client_id(request: Request, explicit: Optional[str] = None) -> str:
    candidate = (
        explicit
        or request.headers.get("x-party-client-id")
        or request.query_params.get("client_id")
        or ""
    ).strip()
    return candidate[:80] if candidate else ""


def _extract_singer_id(request: Request, explicit: Optional[str] = None) -> Optional[str]:
    candidate = (
        explicit
        or request.headers.get("x-party-singer-id")
        or request.query_params.get("singer_id")
        or ""
    ).strip()
    return candidate[:120] if candidate else None


def _sanitize_song_for_guest(item: dict[str, Any]) -> dict[str, Any]:
    stems = item.get("stems") if isinstance(item.get("stems"), dict) else {}
    has_vocal_stem = bool(stems.get("vocals") or item.get("has_vocal_stem"))
    return {
        "artist": item.get("artist") or "",
        "album": item.get("album") or "",
        "title": item.get("title") or "",
        "display_artist": item.get("display_artist") or item.get("artist") or "",
        "display_album": item.get("display_album") or item.get("album") or "",
        "display_title": item.get("display_title") or item.get("title") or "",
        "album_artist": item.get("album_artist"),
        "duration_seconds": item.get("duration_seconds"),
        "language": item.get("language"),
        "genre": item.get("genre"),
        "year": item.get("year"),
        "track_number": item.get("track_number"),
        "bpm": item.get("bpm"),
        "is_duet": bool(item.get("is_duet")),
        "lyrics_level": item.get("lyrics_level"),
        "is_midi_only": bool(item.get("is_midi_only")),
        "has_midi_karaoke": bool(item.get("has_midi_karaoke")),
        "has_audio_stems": bool(item.get("has_audio_stems")),
        "has_vocal_stem": has_vocal_stem,
        "musical_key": item.get("musical_key"),
        "vocal_min_hz": item.get("vocal_min_hz"),
        "vocal_max_hz": item.get("vocal_max_hz"),
        "vocal_median_hz": item.get("vocal_median_hz"),
        "vocal_tessitura_min_hz": item.get("vocal_tessitura_min_hz"),
        "vocal_tessitura_max_hz": item.get("vocal_tessitura_max_hz"),
        "vocal_min_note": item.get("vocal_min_note"),
        "vocal_max_note": item.get("vocal_max_note"),
        "vocal_voice_type": item.get("vocal_voice_type"),
        "duet_vocal_ranges": item.get("duet_vocal_ranges"),
        "cover_url": rewrite_cover_url(item.get("cover_url"), 128),
    }


class RemoteAuthRequest(BaseModel):
    token: str = Field(..., min_length=1, max_length=128)


class RemoteHostAuthRequest(BaseModel):
    pin: str = Field(..., min_length=1, max_length=64)
    client_id: Optional[str] = Field(default=None, max_length=80)


class RemoteAdminPermissionsPatch(BaseModel):
    permission_preset: Optional[Literal["queue_only", "basic", "full", "co_host", "custom"]] = None
    permissions: Optional[dict[str, bool]] = None
    user_permissions: Optional[dict[str, Any]] = None
    queue_limit_per_guest: Optional[int] = Field(default=None, ge=0, le=10)


class RemoteJoinRequest(BaseModel):
    client_id: Optional[str] = Field(default=None, max_length=80)
    profile_id: Optional[str] = Field(default=None, max_length=120)
    guest_name: Optional[str] = Field(default=None, max_length=48)
    voice_type: Optional[str] = Field(default=None, max_length=32)
    accent_color: Optional[str] = Field(default=None, max_length=16)


class RemoteRangeEditRequest(BaseModel):
    singer_id: str = Field(..., min_length=1, max_length=120)
    min_note: str = Field(..., min_length=2, max_length=8)
    max_note: str = Field(..., min_length=2, max_length=8)
    tessitura_min_note: Optional[str] = Field(default=None, max_length=8)
    tessitura_max_note: Optional[str] = Field(default=None, max_length=8)
    actor_name: Optional[str] = Field(default=None, max_length=48)


class RemoteProfilePatchRequest(BaseModel):
    singer_id: str = Field(..., min_length=1, max_length=120)
    name: Optional[str] = Field(default=None, max_length=48)
    accent_color: Optional[str] = Field(default=None, max_length=16)
    avatar: Optional[str] = Field(default=None, max_length=600_000)
    voice_character: Optional[Literal["auto", "male", "neutral", "female"]] = None
    actor_name: Optional[str] = Field(default=None, max_length=48)


class RemoteProfilePromoteRequest(BaseModel):
    singer_id: str = Field(..., min_length=1, max_length=120)
    actor_name: Optional[str] = Field(default=None, max_length=48)


class RemoteQueueReorderRequest(BaseModel):
    task_ids: list[str] = Field(..., min_length=1, max_length=500)
    actor_name: Optional[str] = Field(default=None, max_length=48)


class RemoteSongMetadataPatchRequest(BaseModel):
    target_artist: str = Field(..., min_length=1, max_length=256)
    target_album: str = Field(..., min_length=1, max_length=256)
    target_title: str = Field(..., min_length=1, max_length=256)
    artist: Optional[str] = Field(default=None, max_length=256)
    album: Optional[str] = Field(default=None, max_length=256)
    title: Optional[str] = Field(default=None, max_length=256)
    album_artist: Optional[str] = Field(default=None, max_length=256)
    year: Optional[int] = Field(default=None, ge=0, le=9999)
    genre: Optional[str] = Field(default=None, max_length=128)
    language: Optional[str] = Field(default=None, max_length=64)
    musical_key: Optional[str] = Field(default=None, max_length=32)
    bpm: Optional[float] = Field(default=None, ge=0, le=400)
    track_number: Optional[int] = Field(default=None, ge=0, le=9999)
    cover_url: Optional[str] = Field(default=None, max_length=2048)
    actor_name: Optional[str] = Field(default=None, max_length=48)


class RemoteSongMetadataSearchRequest(BaseModel):
    artist: str = Field(default="", max_length=256)
    album: str = Field(default="", max_length=256)
    title: str = Field(default="", max_length=256)
    duration_seconds: Optional[float] = Field(default=None, ge=0)
    limit: int = Field(default=8, ge=1, le=16)


class RemoteSongLyricsSearchRequest(BaseModel):
    target_artist: str = Field(..., min_length=1, max_length=256)
    target_album: str = Field(..., min_length=1, max_length=256)
    target_title: str = Field(..., min_length=1, max_length=256)
    mode: Literal["auto", "ttml", "lrc"] = "auto"


class RemoteSongLyricsApplyRequest(BaseModel):
    target_artist: str = Field(..., min_length=1, max_length=256)
    target_album: str = Field(..., min_length=1, max_length=256)
    target_title: str = Field(..., min_length=1, max_length=256)
    format: Literal["ttml", "lrc"]
    content: str = Field(..., min_length=1, max_length=600_000)
    actor_name: Optional[str] = Field(default=None, max_length=48)


class RemoteSongLyricsAutoSyncRequest(BaseModel):
    target_artist: str = Field(..., min_length=1, max_length=256)
    target_album: str = Field(..., min_length=1, max_length=256)
    target_title: str = Field(..., min_length=1, max_length=256)
    force: bool = True
    actor_name: Optional[str] = Field(default=None, max_length=48)


class RemoteSongMidiReconcileRequest(BaseModel):
    target_artist: str = Field(..., min_length=1, max_length=256)
    target_album: str = Field(..., min_length=1, max_length=256)
    target_title: str = Field(..., min_length=1, max_length=256)
    fetch_if_missing: bool = True
    actor_name: Optional[str] = Field(default=None, max_length=48)


class RemoteQueueAddRequest(BaseModel):
    artist: str = Field(..., min_length=1, max_length=256)
    album: str = Field(..., min_length=1, max_length=256)
    title: str = Field(..., min_length=1, max_length=256)
    singer_id: Optional[str] = Field(default=None, max_length=120)
    secondary_singer_id: Optional[str] = Field(default=None, max_length=120)
    actor_name: Optional[str] = Field(default=None, max_length=48)
    client_id: Optional[str] = Field(default=None, max_length=80)


class RemoteQueueAssignRequest(BaseModel):
    primary_singer_id: Optional[str] = Field(default=None, max_length=120)
    secondary_singer_id: Optional[str] = Field(default=None, max_length=120)
    priority_singer_id: Optional[str] = Field(default=None, max_length=120)
    actor_name: Optional[str] = Field(default=None, max_length=48)


class RemoteQueueMoveRequest(BaseModel):
    direction: Literal["up", "down", "play_next"]
    actor_name: Optional[str] = Field(default=None, max_length=48)


class RemoteCommandRequest(BaseModel):
    action: str = Field(..., min_length=1, max_length=48)
    actor_name: Optional[str] = Field(default=None, max_length=48)
    client_id: Optional[str] = Field(default=None, max_length=80)
    singer_id: Optional[str] = Field(default=None, max_length=120)
    payload: Optional[dict[str, Any]] = None


class _RemoteStreamSafeGZipMiddleware:
    def __init__(self, app, minimum_size: int = 1024) -> None:
        self.app = app
        self.gzip = GZipMiddleware(app, minimum_size=minimum_size)

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            path = scope.get("path", "")
            if path.startswith(("/rapi/stream", "/rapi/cover/")):
                await self.app(scope, receive, send)
                return
        await self.gzip(scope, receive, send)


class _RemoteSecurityHeadersMiddleware:
    def __init__(self, app) -> None:
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def send_with_headers(message):
            if message["type"] == "http.response.start":
                headers = list(message.get("headers") or [])
                existing = {k.lower() for k, _ in headers}
                defaults = [
                    (b"content-security-policy", _SECURITY_CSP.encode("ascii")),
                    (b"x-content-type-options", b"nosniff"),
                    (b"referrer-policy", b"no-referrer"),
                ]
                for key, val in defaults:
                    if key not in existing:
                        headers.append((key, val))
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_with_headers)


def create_remote_app() -> FastAPI:
    remote = FastAPI(
        title="Kanta Party Remote",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )
    remote.add_middleware(_RemoteSecurityHeadersMiddleware)
    remote.add_middleware(_RemoteStreamSafeGZipMiddleware, minimum_size=1024)

    @remote.get("/")
    async def root_redirect(request: Request) -> RedirectResponse:
        qs = request.url.query
        target = f"/remote/?{qs}" if qs else "/remote/"
        return RedirectResponse(url=target, status_code=307)

    @remote.get("/rapi/health")
    async def rapi_health() -> dict[str, Any]:
        return {"ok": True, "enabled": party_hub.enabled}

    @remote.post("/rapi/auth")
    async def rapi_auth(body: RemoteAuthRequest, response: Response) -> dict[str, Any]:
        if not party_hub.verify_token(body.token):
            raise HTTPException(status_code=401, detail="session_revoked")
        response.set_cookie(
            key=COOKIE_NAME,
            value=body.token.strip(),
            httponly=True,
            samesite="strict",
            path="/",
        )
        return {"authenticated": True}

    @remote.post("/rapi/host-auth")
    async def rapi_host_auth(request: Request, body: RemoteHostAuthRequest) -> dict[str, Any]:
        _require_token(request)
        client_id = _extract_client_id(request, body.client_id)
        ok, status_code, detail = await party_hub.unlock_host_client(client_id, body.pin)
        if not ok:
            raise HTTPException(status_code=status_code, detail=detail)
        return {
            "host_unlocked": True,
            "message": detail,
            "effective_permissions": party_hub.effective_permissions_for(client_id=client_id),
        }

    @remote.post("/rapi/host-lock")
    async def rapi_host_lock(request: Request) -> dict[str, Any]:
        _require_token(request)
        client_id = _extract_client_id(request)
        await party_hub.lock_host_client(client_id)
        return {"host_unlocked": False}

    @remote.patch("/rapi/admin/permissions")
    async def rapi_admin_permissions(
        request: Request,
        body: RemoteAdminPermissionsPatch,
    ) -> dict[str, Any]:
        _require_token(request)
        client_id = _extract_client_id(request)
        if not party_hub.has_host_pin:
            raise HTTPException(
                status_code=403,
                detail="No Host PIN is set. Permissions can only be changed on the host device.",
            )
        if not party_hub.is_client_host_unlocked(client_id):
            raise HTTPException(
                status_code=403,
                detail="Enter the Host PIN to change remote permissions.",
            )
        try:
            summary = await party_hub.update_config(
                permission_preset=body.permission_preset,
                permissions=body.permissions,
                user_permissions=body.user_permissions,
                queue_limit_per_guest=body.queue_limit_per_guest,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"ok": True, "config": summary}

    @remote.get("/rapi/session")
    async def rapi_session(
        request: Request,
        singer_id: Optional[str] = Query(default=None),
    ) -> dict[str, Any]:
        _require_token(request)
        client_id = _extract_client_id(request)
        eff_singer = _extract_singer_id(request, singer_id)
        q_snap = await build_queue_snapshot("")
        return await party_hub.get_state_snapshot_for_guest(
            karaoke_queue=q_snap.get("karaoke_queue") or [],
            client_id=client_id or None,
            singer_id=eff_singer,
            cover_rewriter=rewrite_cover_url,
        )

    @remote.post("/rapi/join")
    async def rapi_join(request: Request, body: RemoteJoinRequest) -> dict[str, Any]:
        _require_token(request)
        client_id = _extract_client_id(request, body.client_id) or f"guest-client-{uuid.uuid4().hex[:12]}"
        try:
            return await party_hub.join_guest(
                client_id=client_id,
                profile_id=body.profile_id,
                guest_name=body.guest_name,
                voice_type=body.voice_type,
                accent_color=body.accent_color,
                is_host_unlocked=party_hub.is_client_host_unlocked(client_id),
            )
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc

    @remote.patch("/rapi/profile/range")
    async def rapi_update_profile_range(
        request: Request,
        body: RemoteRangeEditRequest,
    ) -> dict[str, Any]:
        _require_token(request)
        client_id = _extract_client_id(request)
        caller_singer = _extract_singer_id(request)
        is_unlocked = party_hub.is_client_host_unlocked(client_id)
        perms = party_hub.effective_permissions_for(
            client_id=client_id,
            singer_id=caller_singer or body.singer_id,
        )
        is_self = not caller_singer or caller_singer == body.singer_id
        if is_self and not perms.get("singer_edit_range"):
            raise HTTPException(status_code=403, detail="Editing vocal range is disabled by the host.")
        if not is_self and not perms.get("party_manage"):
            raise HTTPException(status_code=403, detail="You can only edit your own vocal range.")
        try:
            updated = await party_hub.update_singer_vocal_range(
                singer_id=body.singer_id,
                min_note=body.min_note,
                max_note=body.max_note,
                tessitura_min_note=body.tessitura_min_note,
                tessitura_max_note=body.tessitura_max_note,
                actor_name=body.actor_name,
                is_host_unlocked=is_unlocked,
            )
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"singer": updated}

    @remote.patch("/rapi/profile")
    async def rapi_update_profile(
        request: Request,
        body: RemoteProfilePatchRequest,
    ) -> dict[str, Any]:
        _require_token(request)
        client_id = _extract_client_id(request)
        caller_singer = _extract_singer_id(request)
        is_unlocked = party_hub.is_client_host_unlocked(client_id)
        perms = party_hub.effective_permissions_for(
            client_id=client_id,
            singer_id=caller_singer or body.singer_id,
        )
        is_self = not caller_singer or caller_singer == body.singer_id
        if is_self and not perms.get("singer_edit_profile"):
            raise HTTPException(status_code=403, detail="Editing your profile is disabled by the host.")
        if not is_self and not perms.get("party_manage"):
            raise HTTPException(status_code=403, detail="You can only edit your own singer profile.")
        try:
            updated = await party_hub.update_singer_profile(
                singer_id=body.singer_id,
                name=body.name if "name" in body.model_fields_set else None,
                accent_color=body.accent_color if "accent_color" in body.model_fields_set else None,
                avatar=body.avatar if "avatar" in body.model_fields_set else None,
                voice_character=(
                    body.voice_character if "voice_character" in body.model_fields_set else None
                ),
                actor_name=body.actor_name,
                is_host_unlocked=is_unlocked,
            )
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"singer": updated}

    @remote.post("/rapi/profile/promote")
    async def rapi_promote_profile(
        request: Request,
        body: RemoteProfilePromoteRequest,
    ) -> dict[str, Any]:
        _require_token(request)
        client_id = _extract_client_id(request)
        if not party_hub.is_client_host_unlocked(client_id):
            raise HTTPException(
                status_code=403,
                detail="Only the PIN-unlocked Host can promote a guest into a household profile.",
            )
        try:
            promoted = await party_hub.promote_guest_to_profile(
                singer_id=body.singer_id,
                actor_name=body.actor_name,
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"singer": promoted}

    @remote.get("/rapi/languages")
    async def rapi_languages(request: Request) -> dict[str, Any]:
        _require_token(request)
        raw = await asyncio.to_thread(library.list_languages)
        normalized: list[dict[str, Any]] = []
        for entry in raw or []:
            if isinstance(entry, dict) and entry.get("language"):
                normalized.append(
                    {
                        "language": str(entry["language"]),
                        "count": int(entry.get("count") or 0),
                    }
                )
            elif isinstance(entry, str) and entry.strip():
                normalized.append({"language": entry.strip(), "count": 0})
        return {"languages": normalized}

    @remote.get("/rapi/artists")
    async def rapi_artists(
        request: Request,
        offset: int = Query(default=0, ge=0),
        limit: int = Query(default=40, ge=1, le=50),
        sort: str = Query(default="az"),
        q: str = Query(default="", max_length=120),
    ) -> dict[str, Any]:
        _require_token(request)
        safe_sort = sort if sort in ("az", "za", "most-songs", "recent") else "az"
        page = await asyncio.to_thread(
            library.get_artists_page,
            "",
            offset=offset,
            limit=limit,
            sort=safe_sort,
            query=q,
        )
        items = [
            {
                "key": item.get("key") or "",
                "artist": item.get("artist") or "",
                "display_artist": item.get("display_artist") or item.get("artist") or "",
                "cover_url": rewrite_cover_url(
                    item.get("artist_photo_url") or item.get("cover_url"),
                    384,
                ),
                "song_count": int(item.get("song_count") or 0),
                "album_count": int(item.get("album_count") or 0),
                "year": int(item.get("year") or 0),
            }
            for item in page.get("items") or []
        ]
        return {"items": items, "total": int(page.get("total") or 0), "offset": offset, "limit": limit}

    @remote.get("/rapi/albums")
    async def rapi_albums(
        request: Request,
        offset: int = Query(default=0, ge=0),
        limit: int = Query(default=40, ge=1, le=50),
        sort: str = Query(default="az"),
        q: str = Query(default="", max_length=120),
    ) -> dict[str, Any]:
        _require_token(request)
        safe_sort = (
            sort
            if sort in ("az", "za", "artist", "year-new", "year-old", "recent", "most-songs")
            else "az"
        )
        page = await asyncio.to_thread(
            library.get_albums_page,
            "",
            offset=offset,
            limit=limit,
            sort=safe_sort,
            query=q,
        )
        items = [
            {
                "key": item.get("key") or "",
                "artist": item.get("artist") or "",
                "album": item.get("album") or "",
                "display_artist": item.get("display_artist") or item.get("artist") or "",
                "display_album": item.get("display_album") or item.get("album") or "",
                "cover_url": rewrite_cover_url(item.get("cover_url"), 384),
                "song_count": int(item.get("song_count") or 0),
                "year": int(item.get("year") or 0),
            }
            for item in page.get("items") or []
        ]
        return {"items": items, "total": int(page.get("total") or 0), "offset": offset, "limit": limit}

    @remote.get("/rapi/genres")
    async def rapi_genres(
        request: Request,
        offset: int = Query(default=0, ge=0),
        limit: int = Query(default=40, ge=1, le=50),
        sort: str = Query(default="az"),
        q: str = Query(default="", max_length=120),
    ) -> dict[str, Any]:
        _require_token(request)
        safe_sort = (
            sort
            if sort in ("az", "za", "most-songs", "year-new", "year-old", "recent", "longest", "shortest")
            else "az"
        )
        page = await asyncio.to_thread(
            library.get_genres_page,
            "",
            offset=offset,
            limit=limit,
            sort=safe_sort,
            query=q,
        )
        items = []
        for item in page.get("items") or []:
            covers = [
                c
                for c in (rewrite_cover_url(raw_c, 384) for raw_c in (item.get("cover_urls") or []))
                if c
            ]
            items.append(
                {
                    "key": item.get("key") or "",
                    "display_genre": item.get("display_genre") or item.get("key") or "",
                    "song_count": int(item.get("song_count") or 0),
                    "year": int(item.get("year") or 0),
                    "cover_urls": covers[:4],
                }
            )
        return {"items": items, "total": int(page.get("total") or 0), "offset": offset, "limit": limit}

    @remote.get("/rapi/group-songs")
    async def rapi_group_songs(
        request: Request,
        kind: Literal["artist", "album", "genre"] = Query(...),
        key: Optional[str] = Query(default=None, max_length=512),
        artist: Optional[str] = Query(default=None, max_length=256),
        album: Optional[str] = Query(default=None, max_length=256),
    ) -> dict[str, Any]:
        _require_token(request)
        resolved_key = (key or "").strip()
        if not resolved_key and kind == "album" and artist and album:
            resolved_key = f"{artist.strip()}\u0000{album.strip()}"
        elif not resolved_key and kind == "artist" and artist:
            resolved_key = artist.strip()
        if not resolved_key:
            raise HTTPException(status_code=400, detail="A group key (or artist/album) is required.")
        records = await asyncio.to_thread(library.get_group_songs, "", kind=kind, key=resolved_key)
        display_name: Optional[str] = None
        if kind == "artist":
            from app.services.catalog.db.core import (
                canonical_artist_key,
                get_conn,
                resolve_preferred_artist_names,
                split_metadata_values,
            )
            from app.services.config.settings import get_artist_delimiters, get_protected_names

            def _resolve_artist_name() -> Optional[str]:
                conn = get_conn()
                cand_keys = [canonical_artist_key(resolved_key)]
                split_parts = split_metadata_values(
                    resolved_key,
                    get_artist_delimiters(),
                    mode="artist",
                    extra_protected=get_protected_names(),
                )
                for p in split_parts:
                    ck = canonical_artist_key(p)
                    if ck and ck not in cand_keys:
                        cand_keys.append(ck)
                pref = resolve_preferred_artist_names(conn, cand_keys)
                for ck in cand_keys:
                    if ck in pref:
                        return pref[ck]
                return split_parts[0] if split_parts else None

            display_name = await asyncio.to_thread(_resolve_artist_name)
        return {"items": [_sanitize_song_for_guest(r) for r in records], "display_name": display_name}

    @remote.get("/rapi/cover-preview")
    async def rapi_cover_preview(
        request: Request,
        url: str = Query(..., min_length=8, max_length=2048),
    ) -> Response:
        _require_token(request)
        from app.services.media import cover_art

        target_url = url.strip()
        if not cover_art.is_trusted_cover_url(target_url):
            raise HTTPException(status_code=400, detail="Unsupported cover preview URL.")

        cached = _COVER_PREVIEW_CACHE.get(target_url)
        if cached is None:
            jpeg = await asyncio.to_thread(cover_art.download_cover_jpeg, target_url)
            if not jpeg or len(jpeg) > _COVER_PREVIEW_MAX_BYTES:
                raise HTTPException(status_code=502, detail="Could not fetch preview artwork.")
            if len(_COVER_PREVIEW_CACHE) >= _COVER_PREVIEW_CACHE_MAX:
                _COVER_PREVIEW_CACHE.pop(next(iter(_COVER_PREVIEW_CACHE)), None)
            _COVER_PREVIEW_CACHE[target_url] = jpeg
            cached = jpeg

        return Response(
            content=cached,
            media_type="image/jpeg",
            headers={"Cache-Control": "private, max-age=600"},
        )

    @remote.post("/rapi/songs/metadata/search")
    async def rapi_song_metadata_search(
        request: Request,
        body: RemoteSongMetadataSearchRequest,
    ) -> dict[str, Any]:
        _require_token(request)
        client_id = _extract_client_id(request)
        caller_singer = _extract_singer_id(request)
        perms = party_hub.effective_permissions_for(client_id=client_id, singer_id=caller_singer)
        if not perms.get("catalog_edit_metadata"):
            raise HTTPException(status_code=403, detail="Metadata editing is disabled by the host.")
        from app.services.analysis.batch.metadata import search_metadata_candidates
        from app.services.media import cover_art

        candidates = await asyncio.to_thread(
            search_metadata_candidates,
            body.artist,
            body.title,
            body.album,
            duration_seconds=body.duration_seconds,
            limit=body.limit,
        )
        enriched: list[dict[str, Any]] = []
        for cand in candidates or []:
            item = dict(cand)
            raw_cov = item.get("cover_url")
            if isinstance(raw_cov, str) and cover_art.is_trusted_cover_url(raw_cov):
                item["preview_url"] = f"/rapi/cover-preview?url={quote(raw_cov, safe='')}"
            enriched.append(item)
        return {"candidates": enriched}

    @remote.patch("/rapi/songs/metadata")
    async def rapi_update_song_metadata(
        request: Request,
        body: RemoteSongMetadataPatchRequest,
    ) -> dict[str, Any]:
        _require_token(request)
        client_id = _extract_client_id(request)
        caller_singer = _extract_singer_id(request)
        perms = party_hub.effective_permissions_for(client_id=client_id, singer_id=caller_singer)
        if not perms.get("catalog_edit_metadata"):
            raise HTTPException(status_code=403, detail="Metadata editing is disabled by the host.")

        from app.routes._song_lookup import locate_song as _locate
        from app.routes.song_assets import _set_cover
        from app.routes.songs import _apply_metadata, _resolve_existing_display_names
        from app.services.config import playlists
        from app.services.media import cover_art
        from app.services.media.metadata import sanitize_filename
        from app.services.media.tagging import EXTENDED_FIELDS

        artist, album, title = body.target_artist, body.target_album, body.target_title
        old_song_dir, root, root_index = _locate(artist, album, title)

        new_artist = sanitize_filename(body.artist) if body.artist is not None else artist
        new_album = sanitize_filename(body.album) if body.album is not None else album
        new_title = sanitize_filename(body.title) if body.title is not None else title
        if not all((new_artist, new_album, new_title)):
            raise HTTPException(status_code=400, detail="Artist, album, and title are required")

        existing_artist, existing_album, existing_title = await asyncio.to_thread(
            _resolve_existing_display_names, old_song_dir, artist, album, title
        )
        has_language_update = "language" in body.model_fields_set
        extended: dict[str, Any] = {}
        for field in EXTENDED_FIELDS:
            if field not in body.model_fields_set:
                continue
            value = getattr(body, field)
            if isinstance(value, str):
                value = value.strip() or None
            extended[field] = value

        new_song_dir = await asyncio.to_thread(
            _apply_metadata,
            (artist, album, title),
            old_song_dir,
            root,
            root_index,
            (new_artist, new_album, new_title),
            extended,
            (
                body.artist.strip() if body.artist is not None else existing_artist,
                body.album.strip() if body.album is not None else existing_album,
                body.title.strip() if body.title is not None else existing_title,
            ),
            has_language_update=has_language_update,
            language_value=body.language,
        )
        await queue_manager.update_processed_song_metadata(
            artist,
            album,
            title,
            new_artist,
            new_album,
            new_title,
            old_song_dir,
            new_song_dir,
        )

        if body.cover_url and cover_art.is_trusted_cover_url(body.cover_url):
            jpeg = await asyncio.to_thread(cover_art.download_cover_jpeg, body.cover_url)
            if jpeg:
                await asyncio.to_thread(_set_cover, new_song_dir, jpeg)

        if (new_artist, new_album, new_title) != (artist, album, title):
            await asyncio.to_thread(
                playlists.rename_song, (artist, album, title), (new_artist, new_album, new_title)
            )
        if old_song_dir != new_song_dir:
            library.invalidate(old_song_dir)
        library.invalidate(new_song_dir)

        record = await asyncio.to_thread(
            lambda: library.get_indexed_song(new_artist, new_album, new_title, "")
            or library.get_song(new_artist, new_album, new_title, "")
        )
        if record is None:
            raise HTTPException(status_code=500, detail="Updated song record could not be loaded.")
        sanitized = _sanitize_song_for_guest(record)
        await party_hub.notify_metadata_updated(
            actor_name=body.actor_name,
            singer_id=caller_singer,
            client_id=client_id,
            song_title=sanitized["display_title"],
            cover_url=record.get("cover_url"),
        )
        return {"song": sanitized}

    @remote.post("/rapi/songs/lyrics/search")
    async def rapi_song_lyrics_search(
        request: Request,
        body: RemoteSongLyricsSearchRequest,
    ) -> dict[str, Any]:
        _require_token(request)
        client_id = _extract_client_id(request)
        caller_singer = _extract_singer_id(request)
        perms = party_hub.effective_permissions_for(client_id=client_id, singer_id=caller_singer)
        if not perms.get("catalog_edit_metadata"):
            raise HTTPException(status_code=403, detail="Lyrics editing is disabled by the host.")

        from app.routes._song_lookup import locate_song as _locate
        from app.services.lyrics.service import find_all_lyrics_candidates
        from app.services.media.enrichment import song_names_and_duration as _song_names

        song_dir, _, _ = _locate(body.target_artist, body.target_album, body.target_title)
        names, duration = await asyncio.to_thread(
            _song_names, song_dir, body.target_artist, body.target_album, body.target_title
        )
        candidates = await asyncio.to_thread(
            find_all_lyrics_candidates,
            names.get("artist") or body.target_artist,
            names.get("album") or body.target_album,
            names.get("title") or body.target_title,
            duration,
            body.mode,
        )
        return {"found": bool(candidates), "candidates": candidates or []}

    @remote.put("/rapi/songs/lyrics/apply")
    async def rapi_song_lyrics_apply(
        request: Request,
        body: RemoteSongLyricsApplyRequest,
    ) -> dict[str, Any]:
        _require_token(request)
        client_id = _extract_client_id(request)
        caller_singer = _extract_singer_id(request)
        perms = party_hub.effective_permissions_for(client_id=client_id, singer_id=caller_singer)
        if not perms.get("catalog_edit_metadata"):
            raise HTTPException(status_code=403, detail="Lyrics editing is disabled by the host.")

        import os
        import threading

        from app.routes._song_lookup import locate_song as _locate
        from app.routes.song_assets import _clear_lyrics_files
        from app.services.core.fsutil import ensure_marker_file, replace_with_retry
        from app.services.lyrics.service import LOCK_FILE, classify_lyrics_file, saved_lyrics_level
        from app.services.media.enrichment import MAX_LYRICS_BYTES, reconcile_midi_if_present
        from app.services.media.metadata import sanitize_filename

        song_dir, _, _ = _locate(body.target_artist, body.target_album, body.target_title)
        if len(body.content.encode("utf-8")) > MAX_LYRICS_BYTES:
            raise HTTPException(status_code=413, detail="Lyrics file is too large.")

        lyrics_dir = song_dir / "lyrics"
        lyrics_dir.mkdir(parents=True, exist_ok=True)
        suffix = f".{body.format}"
        target = lyrics_dir / f"{sanitize_filename(body.target_title)}{suffix}"
        staged = lyrics_dir / f".apply.{os.getpid()}.{threading.get_ident()}{suffix}"
        staged.write_text(body.content, encoding="utf-8")
        try:
            if classify_lyrics_file(staged) == "none":
                raise HTTPException(status_code=422, detail="No timed lyrics found in selection.")
            _clear_lyrics_files(lyrics_dir, keep=staged)
            replace_with_retry(staged, target)
        finally:
            staged.unlink(missing_ok=True)
        ensure_marker_file(lyrics_dir / LOCK_FILE)
        await asyncio.to_thread(reconcile_midi_if_present, song_dir, body.target_title)
        library.invalidate(song_dir)

        record = await asyncio.to_thread(
            lambda: library.get_indexed_song(body.target_artist, body.target_album, body.target_title, "")
            or library.get_song(body.target_artist, body.target_album, body.target_title, "")
        )
        if record is None:
            raise HTTPException(status_code=500, detail="Updated song record could not be loaded.")
        sanitized = _sanitize_song_for_guest(record)
        await party_hub.notify_metadata_updated(
            actor_name=body.actor_name,
            singer_id=caller_singer,
            client_id=client_id,
            song_title=sanitized["display_title"],
            cover_url=record.get("cover_url"),
        )
        return {"lyrics_level": saved_lyrics_level(lyrics_dir), "song": sanitized}

    @remote.post("/rapi/songs/lyrics/auto-sync")
    async def rapi_song_lyrics_auto_sync(
        request: Request,
        body: RemoteSongLyricsAutoSyncRequest,
    ) -> dict[str, Any]:
        _require_token(request)
        client_id = _extract_client_id(request)
        caller_singer = _extract_singer_id(request)
        perms = party_hub.effective_permissions_for(client_id=client_id, singer_id=caller_singer)
        if not perms.get("catalog_edit_metadata"):
            raise HTTPException(status_code=403, detail="Auto-syncing lyrics is disabled by the host.")

        from app.routes._song_lookup import locate_song as _locate
        from app.services.lyrics.sync import auto_sync_song_lyrics
        from app.services.media.enrichment import reconcile_midi_if_present

        song_dir, _, _ = _locate(body.target_artist, body.target_album, body.target_title)
        result = await asyncio.to_thread(auto_sync_song_lyrics, song_dir, apply=True, force=body.force)
        if result is None:
            raise HTTPException(
                status_code=409,
                detail="Song needs both timed lyrics and a vocal stem for auto-sync.",
            )
        out = dict(result)
        if out.get("applied"):
            await asyncio.to_thread(reconcile_midi_if_present, song_dir, body.target_title)
            library.invalidate(song_dir)
            record = await asyncio.to_thread(
                lambda: library.get_indexed_song(body.target_artist, body.target_album, body.target_title, "")
                or library.get_song(body.target_artist, body.target_album, body.target_title, "")
            )
            if record is not None:
                sanitized = _sanitize_song_for_guest(record)
                out["song"] = sanitized
                await party_hub.notify_metadata_updated(
                    actor_name=body.actor_name,
                    singer_id=caller_singer,
                    client_id=client_id,
                    song_title=sanitized["display_title"],
                    cover_url=record.get("cover_url"),
                )
        return out

    @remote.post("/rapi/songs/lyrics/reconcile-midi")
    async def rapi_song_lyrics_reconcile_midi(
        request: Request,
        body: RemoteSongMidiReconcileRequest,
    ) -> dict[str, Any]:
        _require_token(request)
        client_id = _extract_client_id(request)
        caller_singer = _extract_singer_id(request)
        perms = party_hub.effective_permissions_for(client_id=client_id, singer_id=caller_singer)
        if not perms.get("catalog_edit_metadata"):
            raise HTTPException(status_code=403, detail="Syncing MIDI lyrics is disabled by the host.")

        from app.routes._song_lookup import locate_song as _locate
        from app.services.media.enrichment import reconcile_midi_manual

        song_dir, _, _ = _locate(body.target_artist, body.target_album, body.target_title)
        midi_file = await asyncio.to_thread(find_song_midi_file, song_dir)
        if midi_file is None:
            raise HTTPException(status_code=409, detail="No MIDI/KAR file attached to this song.")

        result = await asyncio.to_thread(
            reconcile_midi_manual,
            song_dir,
            body.target_artist,
            body.target_album,
            body.target_title,
            fetch_if_missing=body.fetch_if_missing,
        )
        library.invalidate(song_dir)
        record = await asyncio.to_thread(
            lambda: library.get_indexed_song(body.target_artist, body.target_album, body.target_title, "")
            or library.get_song(body.target_artist, body.target_album, body.target_title, "")
        )
        out = dict(result)
        if record is not None:
            sanitized = _sanitize_song_for_guest(record)
            out["song"] = sanitized
            await party_hub.notify_metadata_updated(
                actor_name=body.actor_name,
                singer_id=caller_singer,
                client_id=client_id,
                song_title=sanitized["display_title"],
                cover_url=record.get("cover_url"),
            )
        return out

    @remote.get("/rapi/songs")
    async def rapi_songs(
        request: Request,
        offset: int = Query(default=0, ge=0),
        limit: int = Query(default=40, ge=1, le=50),
        sort: str = Query(default="az"),
        lyrics_filter: str = Query(default="all"),
        source_filter: str = Query(default="all"),
        natural_fit: bool = Query(default=False),
        language: str = Query(default="", max_length=64),
        q: str = Query(default="", max_length=120),
        singer_min_hz: Optional[float] = Query(default=None, gt=0),
        singer_max_hz: Optional[float] = Query(default=None, gt=0),
        singer_tessitura_max_hz: Optional[float] = Query(default=None, gt=0),
    ) -> dict[str, Any]:
        _require_token(request)
        normalized_sort = "best-fit" if sort == "voice_fit" else sort
        safe_sort = normalized_sort if normalized_sort in _ALLOWED_SORTS else "az"
        safe_lyrics = lyrics_filter if lyrics_filter in ("all", "word", "line", "duet") else "all"
        safe_source = source_filter if source_filter in ("all", "audio", "midi", "hybrid", "melody") else "all"
        page = await asyncio.to_thread(
            library.get_songs_page,
            "",
            offset=offset,
            limit=limit,
            sort=safe_sort,
            lyrics_filter=safe_lyrics,
            source_filter=safe_source,
            language=language,
            query=q,
            singer_min_hz=singer_min_hz,
            singer_max_hz=singer_max_hz,
            singer_tessitura_max_hz=singer_tessitura_max_hz,
            natural_fit_only=bool(natural_fit and singer_max_hz),
        )
        return {
            "items": [_sanitize_song_for_guest(item) for item in page.get("items") or []],
            "total": int(page.get("total") or 0),
            "offset": offset,
            "limit": limit,
        }

    @remote.get("/rapi/cover/{scope}/{file_path:path}")
    async def rapi_cover(
        scope: str,
        file_path: str,
        request: Request,
        w: Optional[int] = Query(default=128, ge=32, le=512),
    ) -> FileResponse:
        _require_token(request)

        candidate: Optional[Path] = None
        if scope == "default":
            candidate = _public_media_path(get_output_dir(), file_path)
        elif scope == "midi":
            candidate = _public_media_path(get_midi_library_dir(), file_path)
        elif scope.startswith("root-"):
            idx_str = scope[len("root-") :]
            if idx_str.isdigit():
                idx = int(idx_str)
                roots = get_output_dirs()
                if 0 <= idx < len(roots):
                    candidate = _public_media_path(roots[idx], file_path)

        if (
            candidate is None
            or not await asyncio.to_thread(candidate.is_file)
            or not is_optimizable_image(candidate)
        ):
            raise HTTPException(status_code=404, detail="Cover image not found")

        clamped_w = _clamp_cover_width(w)
        prefer_webp = "image/webp" in request.headers.get("accept", "").lower()
        loop = asyncio.get_running_loop()
        target, media_type = await loop.run_in_executor(
            _image_executor,
            get_optimized_image,
            candidate,
            clamped_w,
            prefer_webp,
        )
        has_version = bool(request.query_params.get("v"))
        headers = {
            "Vary": "Accept",
            "Cache-Control": (
                "private, max-age=31536000, immutable"
                if has_version
                else "private, max-age=3600"
            ),
        }
        return FileResponse(target, media_type=media_type, headers=headers)

    @remote.get("/rapi/artist-photo/{photo_id}")
    async def rapi_artist_photo(
        photo_id: str,
        request: Request,
        w: Optional[int] = Query(default=256, ge=32, le=512),
    ) -> FileResponse:
        _require_token(request)
        from app.services.media.artist_info import artist_photo_path

        photo = await asyncio.to_thread(artist_photo_path, photo_id)
        if photo is None or not is_optimizable_image(photo):
            raise HTTPException(status_code=404, detail="Artist photo not found")

        clamped_w = _clamp_cover_width(w)
        prefer_webp = "image/webp" in request.headers.get("accept", "").lower()
        loop = asyncio.get_running_loop()
        target, media_type = await loop.run_in_executor(
            _image_executor,
            get_optimized_image,
            photo,
            clamped_w,
            prefer_webp,
        )
        has_version = bool(request.query_params.get("v"))
        headers = {
            "Vary": "Accept",
            "Cache-Control": (
                "private, max-age=31536000, immutable"
                if has_version
                else "private, max-age=3600"
            ),
        }
        return FileResponse(target, media_type=media_type, headers=headers)

    @remote.post("/rapi/queue", status_code=202)
    async def rapi_queue_add(request: Request, body: RemoteQueueAddRequest) -> dict[str, Any]:
        _require_token(request)
        client_id = _extract_client_id(request, body.client_id) or f"guest-client-{uuid.uuid4().hex[:12]}"
        caller_singer = _extract_singer_id(request, body.singer_id)
        perms = party_hub.effective_permissions_for(client_id=client_id, singer_id=caller_singer)
        if not perms.get("queue_add"):
            raise HTTPException(status_code=403, detail="Queueing songs is disabled by the host.")

        # Host PIN-unlocked clients bypass guest queue flood limits
        limit = party_hub.queue_limit_per_guest
        if limit > 0 and not party_hub.is_client_host_unlocked(client_id):
            q_snap = await queue_manager.get_queue_snapshot()
            task_ids = [i["task_id"] for i in q_snap.get("karaoke_queue") or []]
            existing_count = await party_hub.count_unplayed_guest_songs(
                task_ids,
                client_id=client_id,
                singer_id=body.singer_id,
            )
            if existing_count >= limit:
                raise HTTPException(
                    status_code=429,
                    detail=f"Queue limit reached (max {limit} unplayed {'song' if limit == 1 else 'songs'} per guest).",
                )

        location = find_song_directory(body.artist, body.album, body.title)
        if location is None:
            raise HTTPException(status_code=404, detail="Song not found in library")
        song_dir, _, _ = location

        reference = await asyncio.to_thread(library.reference_audio, song_dir)
        midi_ref = await asyncio.to_thread(find_song_midi_file, song_dir) if reference is None else None
        if reference is None and midi_ref is None:
            raise HTTPException(status_code=409, detail="Song has no playable audio or MIDI track")

        is_midi_only = reference is None
        if reference is not None:
            names = await asyncio.to_thread(read_display_names, reference)
            duration = await asyncio.to_thread(read_duration, reference)
            playable_path = reference.resolve()
        else:
            indexed = await asyncio.to_thread(library.lookup, body.artist, body.album, body.title)
            names = {
                "title": str((indexed or {}).get("display_title") or body.title),
                "artist": str((indexed or {}).get("display_artist") or body.artist),
                "album": str((indexed or {}).get("display_album") or body.album),
            }
            raw_dur = (indexed or {}).get("duration_seconds")
            duration = float(raw_dur) if isinstance(raw_dur, (int, float)) and raw_dur > 0 else None
            assert midi_ref is not None
            playable_path = midi_ref.resolve()

        item = QueueItem(
            task_id=str(uuid.uuid4()),
            duration_seconds=duration,
            file_path=str(playable_path),
            raw_title=str(names.get("title") or body.title),
            raw_artist=str(names.get("artist") or body.artist),
            raw_album=str(names.get("album") or body.album),
            title=body.title,
            artist=body.artist,
            album=body.album,
            priority=QueuePriority.KARAOKE,
            status="completed",
            progress=100,
            step="Queued via Party Remote.",
            output_dir=str(song_dir.resolve()),
            source_type="processed",
        )
        added = await queue_manager.add_karaoke_item(item)
        _schedule_queue_enrichment(song_dir, body.artist, body.album, body.title, is_midi_only)

        assets_info = await asyncio.to_thread(
            library.queue_assets,
            body.artist,
            body.album,
            body.title,
            str(song_dir.resolve()),
        )
        raw_cover = assets_info[2] if len(assets_info) > 2 else None

        await party_hub.record_guest_queue_assignment(
            added.task_id,
            primary_singer_id=body.singer_id,
            secondary_singer_id=body.secondary_singer_id,
            client_id=client_id,
            actor_name=body.actor_name,
            song_title=added.raw_title or added.title,
            cover_url=raw_cover,
        )

        q_after = await queue_manager.get_queue_snapshot()
        task_ids_after = [i["task_id"] for i in q_after.get("karaoke_queue") or []]
        reordered = await party_hub.compute_round_robin_if_enabled(task_ids_after)
        if reordered:
            try:
                await queue_manager.reorder_karaoke(reordered)
            except ValueError:
                pass

        return {
            "message": "Added to queue",
            "task_id": added.task_id,
            "title": added.raw_title or added.title,
            "artist": added.raw_artist or added.artist,
        }

    @remote.patch("/rapi/queue/{task_id}/assignment")
    async def rapi_queue_reassign(
        task_id: str,
        request: Request,
        body: RemoteQueueAssignRequest,
    ) -> dict[str, Any]:
        _require_token(request)
        client_id = _extract_client_id(request)
        caller_singer = _extract_singer_id(request)
        perms = party_hub.effective_permissions_for(client_id=client_id, singer_id=caller_singer)
        if not perms.get("queue_reassign"):
            raise HTTPException(
                status_code=403,
                detail="Reassigning songs is restricted to the host.",
            )

        q_snap = await queue_manager.get_queue_snapshot()
        target_item = next(
            (i for i in q_snap.get("karaoke_queue") or [] if i.get("task_id") == task_id),
            None,
        )
        if target_item is None:
            raise HTTPException(status_code=404, detail="Queued song not found")

        updated = await party_hub.reassign_queue_item(
            task_id,
            primary_singer_id=body.primary_singer_id,
            secondary_singer_id=body.secondary_singer_id,
            priority_singer_id=body.priority_singer_id,
            actor_name=body.actor_name,
            song_title=target_item.get("raw_title") or target_item.get("title"),
        )
        return {"ok": True, "assignment": updated}

    @remote.post("/rapi/queue/{task_id}/move")
    async def rapi_queue_move(
        task_id: str,
        request: Request,
        body: RemoteQueueMoveRequest,
    ) -> dict[str, Any]:
        _require_token(request)
        client_id = _extract_client_id(request)
        caller_singer = _extract_singer_id(request)
        perms = party_hub.effective_permissions_for(client_id=client_id, singer_id=caller_singer)
        if not perms.get("queue_manage_all"):
            raise HTTPException(
                status_code=403,
                detail="Reordering the queue is restricted to the host.",
            )

        q_snap = await queue_manager.get_queue_snapshot()
        items = q_snap.get("karaoke_queue") or []
        task_ids = [i["task_id"] for i in items]
        if task_id not in task_ids:
            raise HTTPException(status_code=404, detail="Queued song not found")

        now_id = party_hub.now_playing.get("task_id")
        if now_id and task_id == now_id:
            raise HTTPException(status_code=409, detail="Cannot reorder the currently playing song")

        idx = task_ids.index(task_id)
        new_ids = list(task_ids)
        if body.direction == "play_next":
            new_ids.pop(idx)
            insert_at = (new_ids.index(now_id) + 1) if (now_id and now_id in new_ids) else 0
            new_ids.insert(insert_at, task_id)
        elif body.direction == "up" and idx > 0:
            swap_idx = idx - 1
            if now_id and new_ids[swap_idx] == now_id:
                swap_idx -= 1
            if swap_idx >= 0:
                moved = new_ids.pop(idx)
                new_ids.insert(swap_idx, moved)
        elif body.direction == "down" and idx < len(new_ids) - 1:
            swap_idx = idx + 1
            if now_id and new_ids[swap_idx] == now_id:
                swap_idx += 1
            if swap_idx < len(new_ids):
                moved = new_ids.pop(idx)
                new_ids.insert(swap_idx, moved)

        if new_ids != task_ids:
            await queue_manager.reorder_karaoke(new_ids)
            target_item = next((i for i in items if i["task_id"] == task_id), None)
            await party_hub.notify_queue_reordered(
                actor_name=body.actor_name,
                singer_id=caller_singer,
                client_id=client_id,
                song_title=(target_item.get("raw_title") or target_item.get("title")) if target_item else None,
            )
        return {"ok": True}

    @remote.patch("/rapi/queue/reorder")
    async def rapi_queue_reorder(
        request: Request,
        body: RemoteQueueReorderRequest,
    ) -> dict[str, Any]:
        _require_token(request)
        client_id = _extract_client_id(request)
        caller_singer = _extract_singer_id(request)
        perms = party_hub.effective_permissions_for(client_id=client_id, singer_id=caller_singer)
        if not perms.get("queue_manage_all"):
            raise HTTPException(
                status_code=403,
                detail="Reordering the queue is restricted to the host.",
            )

        q_snap = await queue_manager.get_queue_snapshot()
        items = q_snap.get("karaoke_queue") or []
        task_ids = [i["task_id"] for i in items]
        existing_set = set(task_ids)

        requested = [tid for tid in body.task_ids if tid in existing_set]
        seen: set[str] = set()
        final_ids: list[str] = []
        for tid in requested:
            if tid not in seen:
                seen.add(tid)
                final_ids.append(tid)
        # Preserve any newly queued items not yet in client's snapshot at the end
        for tid in task_ids:
            if tid not in seen:
                seen.add(tid)
                final_ids.append(tid)

        if final_ids != task_ids:
            await queue_manager.reorder_karaoke(final_ids)
            await party_hub.notify_queue_reordered(
                actor_name=body.actor_name,
                singer_id=caller_singer,
                client_id=client_id,
            )
        return {"ok": True}

    @remote.delete("/rapi/queue/{task_id}")
    async def rapi_queue_remove(
        task_id: str,
        request: Request,
        singer_id: Optional[str] = Query(default=None),
        actor_name: Optional[str] = Query(default=None),
    ) -> dict[str, Any]:
        _require_token(request)
        client_id = _extract_client_id(request)
        eff_singer = _extract_singer_id(request, singer_id)
        q_snap = await queue_manager.get_queue_snapshot()
        items = q_snap.get("karaoke_queue") or []
        task_ids = [i["task_id"] for i in items]

        allowed, status_code, reason = await party_hub.check_guest_can_remove(
            task_id,
            task_ids,
            client_id=client_id,
            singer_id=eff_singer,
        )
        if not allowed:
            raise HTTPException(status_code=status_code, detail=reason)

        target_item = next((i for i in items if i["task_id"] == task_id), None)
        await queue_manager.remove_karaoke_item(task_id)
        await party_hub.remove_queue_assignment(
            task_id,
            actor_name=actor_name,
            singer_id=eff_singer,
            client_id=client_id,
            song_title=(target_item.get("raw_title") or target_item.get("title")) if target_item else None,
        )
        return {"removed": True, "task_id": task_id}

    @remote.post("/rapi/command", status_code=202)
    async def rapi_command(request: Request, body: RemoteCommandRequest) -> dict[str, Any]:
        _require_token(request)
        client_id = _extract_client_id(request, body.client_id) or "guest"
        eff_singer = _extract_singer_id(request, body.singer_id)
        try:
            cmd = await party_hub.dispatch_remote_command(
                action=body.action,
                client_id=client_id,
                singer_id=eff_singer,
                actor_name=body.actor_name,
                payload=body.payload,
            )
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"accepted": True, "command": cmd}

    @remote.get("/rapi/stream")
    async def rapi_stream(
        request: Request,
        client_id: Optional[str] = Query(default=None),
        singer_id: Optional[str] = Query(default=None),
        singer_name: Optional[str] = Query(default=None),
    ) -> StreamingResponse:
        _require_token(request)
        cid = _extract_client_id(request, client_id) or f"guest-sse-{uuid.uuid4().hex[:10]}"

        async def event_generator():
            party_event: Optional[asyncio.Event] = None
            queue_event: Optional[asyncio.Event] = None
            registered = False
            last_payload: Optional[str] = None
            last_sent = 0.0
            try:
                party_event, start_gen = party_hub.subscribe_guest()
                queue_event = queue_manager.subscribe()
                await party_hub.register_client_connection(
                    cid,
                    singer_id=singer_id,
                    singer_name=singer_name,
                )
                registered = True
                while not await request.is_disconnected():
                    if not party_hub.enabled or party_hub.token_generation != start_gen:
                        yield 'event: revoked\ndata: {"reason":"session_revoked"}\n\n'
                        return

                    party_event.clear()
                    queue_event.clear()
                    q_snap = await build_queue_snapshot("")
                    snapshot = await party_hub.get_state_snapshot_for_guest(
                        karaoke_queue=q_snap.get("karaoke_queue") or [],
                        client_id=cid,
                        singer_id=singer_id,
                        cover_rewriter=rewrite_cover_url,
                    )
                    payload = json.dumps(snapshot)
                    now = time.monotonic()
                    if payload != last_payload:
                        last_payload = payload
                        last_sent = now
                        yield f"event: state\ndata: {payload}\n\n"
                    elif now - last_sent >= HEARTBEAT_SECONDS:
                        last_sent = now
                        yield ": heartbeat\n\n"

                    t_party = asyncio.create_task(party_event.wait())
                    t_queue = asyncio.create_task(queue_event.wait())
                    try:
                        _done, pending = await asyncio.wait(
                            {t_party, t_queue},
                            timeout=HEARTBEAT_SECONDS,
                            return_when=asyncio.FIRST_COMPLETED,
                        )
                        for task in pending:
                            task.cancel()
                        if pending:
                            await asyncio.gather(*pending, return_exceptions=True)
                    except asyncio.CancelledError:
                        t_party.cancel()
                        t_queue.cancel()
                        raise
            finally:
                if party_event is not None:
                    party_hub.unsubscribe_guest(party_event)
                if queue_event is not None:
                    queue_manager.unsubscribe(queue_event)
                if registered:
                    try:
                        await asyncio.shield(party_hub.unregister_client_connection(cid))
                    except (asyncio.CancelledError, Exception):
                        pass

        return StreamingResponse(
            event_generator(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    def _serve_remote_static(asset_path: str) -> Response:
        dist_dir = resolve_remote_dist_dir()
        if dist_dir is None:
            return HTMLResponse(
                content=_FALLBACK_REMOTE_HTML,
                headers={"Cache-Control": "no-store"},
            )

        clean = (asset_path or "").lstrip("/")
        if clean:
            candidate = safe_join(dist_dir, clean)
            if candidate is not None and candidate.is_file():
                is_html = candidate.suffix.lower() in (".html", ".htm")
                cache_control = "no-cache" if is_html else "public, max-age=31536000, immutable"
                return FileResponse(candidate, headers={"Cache-Control": cache_control})

        index_file = dist_dir / "index.html"
        return FileResponse(index_file, headers={"Cache-Control": "no-cache"})

    @remote.get("/remote")
    async def remote_entry(request: Request) -> Response:
        token = request.query_params.get("t")
        resp = _serve_remote_static("")
        if token and party_hub.verify_token(token):
            resp.set_cookie(
                key=COOKIE_NAME,
                value=token.strip(),
                httponly=True,
                samesite="strict",
                path="/",
            )
        return resp

    @remote.get("/remote/{asset_path:path}")
    async def remote_asset(asset_path: str, request: Request) -> Response:
        token = request.query_params.get("t")
        resp = _serve_remote_static(asset_path)
        if not asset_path and token and party_hub.verify_token(token):
            resp.set_cookie(
                key=COOKIE_NAME,
                value=token.strip(),
                httponly=True,
                samesite="strict",
                path="/",
            )
        return resp

    return remote


def _bind_lan_socket(preferred_port: int = DEFAULT_LAN_PORT) -> socket.socket:
    def _try_bind(port: int) -> socket.socket:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            if sys.platform == "win32":
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            else:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("0.0.0.0", port))
            return sock
        except OSError:
            sock.close()
            raise

    candidates = list(range(preferred_port, preferred_port + LAN_PORT_SCAN_SPAN)) + [0]
    last_exc: Optional[OSError] = None
    for candidate in candidates:
        try:
            return _try_bind(candidate)
        except OSError as exc:
            last_exc = exc
            if exc.errno not in (errno.EADDRINUSE, errno.EACCES, 10013, 10048):
                raise
    assert last_exc is not None
    raise last_exc


class PartyGatewayManager:
    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._remote_app = create_remote_app()
        self._server: Optional[uvicorn.Server] = None
        self._task: Optional[asyncio.Task[None]] = None
        self._socket: Optional[socket.socket] = None

    @property
    def remote_app(self) -> FastAPI:
        return self._remote_app

    @property
    def is_running(self) -> bool:
        return self._task is not None and not self._task.done()

    async def start(self, preferred_port: int = DEFAULT_LAN_PORT) -> int:
        async with self._lock:
            if self.is_running and party_hub.port is not None:
                return party_hub.port

            sock = _bind_lan_socket(preferred_port)
            bound_port = int(sock.getsockname()[1])

            config = uvicorn.Config(
                self._remote_app,
                host="0.0.0.0",
                port=bound_port,
                log_level="warning",
                access_log=False,
                lifespan="off",
                timeout_graceful_shutdown=2,
            )
            server = uvicorn.Server(config)
            server.install_signal_handlers = lambda: None  # type: ignore[method-assign]

            task = asyncio.create_task(
                server.serve(sockets=[sock]),
                name=f"kanta-party-lan-{bound_port}",
            )

            deadline = time.monotonic() + 5.0
            while not server.started and not task.done() and time.monotonic() < deadline:
                await asyncio.sleep(0.02)

            if task.done():
                sock.close()
                exc = task.exception()
                raise RuntimeError(f"Party Remote LAN server failed to start: {exc}")

            self._socket = sock
            self._server = server
            self._task = task
            await party_hub.activate(bound_port)
            logger.info("[PartyRemote] On-demand LAN gateway listening on 0.0.0.0:%d", bound_port)
            return bound_port

    async def stop(self) -> None:
        async with self._lock:
            await party_hub.deactivate()
            _COVER_PREVIEW_CACHE.clear()
            server = self._server
            task = self._task
            sock = self._socket
            self._server = None
            self._task = None
            self._socket = None

            if server is not None:
                server.should_exit = True
            if task is not None:
                try:
                    await asyncio.wait_for(task, timeout=3.0)
                except asyncio.TimeoutError:
                    task.cancel()
                    try:
                        await task
                    except (asyncio.CancelledError, Exception):
                        pass
                except Exception:
                    pass
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass
            if server is not None:
                logger.info("[PartyRemote] On-demand LAN gateway stopped.")


party_gateway = PartyGatewayManager()
