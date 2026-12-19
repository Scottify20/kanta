"""Loopback-only host API for managing the on-demand Party Remote LAN gateway and host↔backend sync."""
from __future__ import annotations

import asyncio
import json
import logging
from typing import Any, Literal, Optional

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from app.services.party.gateway import DEFAULT_LAN_PORT, party_gateway
from app.services.party.network import discover_lan_interfaces
from app.services.party.state import party_hub

logger = logging.getLogger("uvicorn")
router = APIRouter(prefix="/api/party-remote", tags=["Party Remote"])

HOST_STREAM_HEARTBEAT_SECONDS = 15.0


class EnablePartyRemoteRequest(BaseModel):
    port: Optional[int] = Field(default=None, ge=1024, le=65535)
    selected_ip: Optional[str] = Field(default=None, max_length=64)


class PartyRemoteConfigPatch(BaseModel):
    permission_mode: Optional[Literal["queue_only", "full"]] = None
    permission_preset: Optional[Literal["queue_only", "basic", "full", "co_host", "custom"]] = None
    permissions: Optional[dict[str, bool]] = None
    user_permissions: Optional[dict[str, Any]] = None
    host_profile_id: Optional[str] = Field(default=None, max_length=120)
    queue_limit_per_guest: Optional[int] = Field(default=None, ge=0, le=10)
    selected_ip: Optional[str] = Field(default=None, max_length=64)


class HostPinRequest(BaseModel):
    pin: str = Field(default="", max_length=64)


class HostPartyStateRequest(BaseModel):
    roster: Optional[list[dict[str, Any]]] = None
    active_singer_id: Optional[str] = None
    duet_singer_id: Optional[str] = None
    queue_assignments: Optional[dict[str, dict[str, Any]]] = None
    round_robin_enabled: Optional[bool] = None
    auto_adjust_key: Optional[bool] = None


class HostNowPlayingRequest(BaseModel):
    task_id: Optional[str] = None
    artist: Optional[str] = None
    album: Optional[str] = None
    title: Optional[str] = None
    display_title: Optional[str] = None
    display_artist: Optional[str] = None
    cover_url: Optional[str] = None
    is_duet: Optional[bool] = None
    is_playing: Optional[bool] = None
    current_seconds: Optional[float] = Field(default=None, ge=0)
    duration_seconds: Optional[float] = Field(default=None, ge=0)
    semitone_shift: Optional[int] = Field(default=None, ge=-6, le=6)
    tempo: Optional[float] = Field(default=None, ge=0.5, le=2.0)
    can_adjust_tempo: Optional[bool] = None
    min_tempo: Optional[float] = Field(default=None, ge=0.5, le=1.0)
    max_tempo: Optional[float] = Field(default=None, ge=1.0, le=2.0)
    guide_vocal_active: Optional[bool] = None
    guide_vocal_available: Optional[bool] = None
    guide_vocal_volume: Optional[float] = Field(default=None, ge=0, le=1.5)
    guide_auto_duck: Optional[bool] = None
    melody_guide_available: Optional[bool] = None
    melody_guide_active: Optional[bool] = None
    melody_guide_volume: Optional[float] = Field(default=None, ge=0, le=1.5)
    vocals_volume: Optional[float] = Field(default=None, ge=0, le=1.5)
    backing_volume: Optional[float] = Field(default=None, ge=0, le=1.5)
    instrumental_volume: Optional[float] = Field(default=None, ge=0, le=1.5)
    has_backing_vocals: Optional[bool] = None
    has_audio: Optional[bool] = None
    has_midi: Optional[bool] = None
    can_switch_playback_mode: Optional[bool] = None
    volume_boost_db: Optional[float] = Field(default=None, ge=0, le=12)
    vocal_pocket_depth: Optional[float] = Field(default=None, ge=0, le=1)
    vocal_timbre_mode: Optional[str] = Field(default=None, max_length=24)
    vocal_formant_semitones: Optional[float] = Field(default=None, ge=-6.0, le=6.0)
    mic_muted: Optional[bool] = None
    mic_active: Optional[bool] = None
    mic_monitor_enabled: Optional[bool] = None
    mic_monitor_volume: Optional[float] = Field(default=None, ge=0, le=2.0)
    voice_fx_enabled: Optional[bool] = None
    voice_fx_auto_follow: Optional[bool] = None
    voice_fx_has_song_profile: Optional[bool] = None
    voice_fx_preset: Optional[str] = Field(default=None, max_length=24)
    instrument_stems: Optional[list[dict[str, Any]]] = None
    lyrics_display_mode: Optional[Literal["original", "transliteration"]] = None
    lyrics_color_mode: Optional[Literal["white", "automatic", "custom", "singer"]] = None
    lyrics_scale: Optional[float] = Field(default=None, ge=0.6, le=2.0)
    pitch_guide_mode: Optional[Literal["off", "ribbon", "dot", "practice"]] = None
    scoring_enabled: Optional[bool] = None
    scoring_difficulty: Optional[Literal["casual", "standard", "studio"]] = None
    host_ui_scale: Optional[float] = Field(default=None, ge=0.8, le=2.0)
    has_next: Optional[bool] = None
    has_previous: Optional[bool] = None
    playback_mode: Optional[Literal["audio", "midi"]] = None
    singer_names: Optional[list[str]] = None
    primary_singer_id: Optional[str] = None
    secondary_singer_id: Optional[str] = None


async def _build_status() -> dict[str, Any]:
    interfaces_info = await asyncio.to_thread(discover_lan_interfaces)
    return await party_hub.get_host_status(interfaces_info=interfaces_info)


@router.get("/status")
async def get_party_remote_status() -> dict[str, Any]:
    return await _build_status()


@router.post("/enable")
async def enable_party_remote(body: Optional[EnablePartyRemoteRequest] = None) -> dict[str, Any]:
    preferred_port = body.port if (body and body.port) else DEFAULT_LAN_PORT
    if body and body.selected_ip is not None:
        await party_hub.update_config(selected_ip=body.selected_ip)
    try:
        await party_gateway.start(preferred_port=preferred_port)
    except OSError as exc:
        logger.error("[PartyRemote] Could not bind LAN listener: %s", exc)
        raise HTTPException(
            status_code=503,
            detail=f"Could not start Party Remote LAN listener: {exc}",
        ) from exc
    except RuntimeError as exc:
        logger.error("[PartyRemote] LAN listener startup failed: %s", exc)
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return await _build_status()


@router.post("/disable")
async def disable_party_remote() -> dict[str, Any]:
    await party_gateway.stop()
    return await _build_status()


@router.post("/rotate")
async def rotate_party_remote_token() -> dict[str, Any]:
    if not party_hub.enabled:
        raise HTTPException(status_code=409, detail="Party Remote is not enabled.")
    await party_hub.rotate_token()
    return await _build_status()


@router.patch("/config")
async def patch_party_remote_config(body: PartyRemoteConfigPatch) -> dict[str, Any]:
    try:
        await party_hub.update_config(
            permission_mode=body.permission_mode,
            permission_preset=body.permission_preset,
            permissions=body.permissions,
            user_permissions=body.user_permissions,
            host_profile_id=body.host_profile_id,
            clear_host_profile=(body.host_profile_id is not None and not body.host_profile_id.strip()),
            queue_limit_per_guest=body.queue_limit_per_guest,
            selected_ip=body.selected_ip,
            clear_selected_ip=(body.selected_ip is not None and not body.selected_ip.strip()),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return await _build_status()


@router.put("/host-pin")
async def put_party_remote_host_pin(body: HostPinRequest) -> dict[str, Any]:
    """Host desktop-only endpoint to set, change, or clear the optional Host PIN."""
    try:
        await party_hub.set_host_pin(body.pin)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return await _build_status()


@router.put("/host-state")
async def put_host_party_state(body: HostPartyStateRequest) -> dict[str, Any]:
    await party_hub.update_host_state(body.model_dump(exclude_unset=True))
    return {"ok": True, "revision": party_hub.revision}


class HostRecapRequest(BaseModel):
    recap: Optional[dict[str, Any]] = None


@router.put("/now-playing")
async def put_host_now_playing(body: HostNowPlayingRequest) -> dict[str, Any]:
    await party_hub.update_now_playing(body.model_dump(exclude_unset=True))
    return {"ok": True, "revision": party_hub.revision}


@router.put("/recap")
async def put_host_active_recap(body: HostRecapRequest) -> dict[str, Any]:
    await party_hub.set_active_recap(body.recap)
    return {"ok": True, "revision": party_hub.revision}


@router.get("/host-stream")
async def stream_host_party_events(request: Request) -> StreamingResponse:
    async def events():
        q = party_hub.subscribe_host()
        try:
            initial = await _build_status()
            yield f"event: status_changed\ndata: {json.dumps(initial)}\n\n"
            while not await request.is_disconnected():
                try:
                    msg = await asyncio.wait_for(q.get(), timeout=HOST_STREAM_HEARTBEAT_SECONDS)
                except asyncio.TimeoutError:
                    yield ": heartbeat\n\n"
                    continue
                event_type = str(msg.get("type") or "message")
                payload = msg.get("payload") or {}
                if event_type == "status_changed":
                    payload = await _build_status()
                yield f"event: {event_type}\ndata: {json.dumps(payload)}\n\n"
        finally:
            party_hub.unsubscribe_host(q)

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
