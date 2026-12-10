import asyncio
import json
from typing import Any, Optional

from fastapi import APIRouter, Body, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from app.services.core import log_buffer

router = APIRouter(prefix="/api/logs", tags=["Logs"])

POLL_SECONDS = 0.25
HEARTBEAT_SECONDS = 15.0


class ClientLogEntry(BaseModel):
    level: str = Field(default="INFO", max_length=16)
    source: str = Field(default="frontend", max_length=80)
    category: Optional[str] = Field(default=None, max_length=32)
    message: str = Field(..., min_length=1, max_length=8000)
    ts: Optional[float] = None


class ClientLogBatchRequest(BaseModel):
    entries: list[ClientLogEntry] = Field(default_factory=list, max_length=50)


class LogMarkerRequest(BaseModel):
    label: str = Field(default="", max_length=120)


@router.get("")
def get_logs(after: int = Query(0, ge=0), limit: int = Query(1000, ge=1, le=4000)) -> list[dict[str, Any]]:
    return log_buffer.read(after, limit)


@router.post("/client")
def ingest_client_logs(body: ClientLogBatchRequest = Body(...)) -> dict[str, int]:
    accepted = log_buffer.add_client_entries(entry.model_dump() for entry in body.entries)
    return {"accepted": accepted}


@router.post("/marker")
def create_log_marker(body: LogMarkerRequest = Body(default=LogMarkerRequest())) -> dict[str, Any]:
    return log_buffer.add_marker(body.label)


@router.delete("")
def clear_logs() -> dict[str, bool]:
    log_buffer.clear()
    return {"ok": True}


@router.get("/stream")
async def stream_logs(request: Request, after: int = Query(0, ge=0)) -> StreamingResponse:
    async def events():
        last_id = after
        idle = 0.0
        while not await request.is_disconnected():
            entries = log_buffer.read(last_id)
            if entries:
                last_id = entries[-1]["id"]
                idle = 0.0
                yield f"data: {json.dumps(entries)}\n\n"
            else:
                idle += POLL_SECONDS
                if idle >= HEARTBEAT_SECONDS:
                    idle = 0.0
                    yield ": heartbeat\n\n"
            await asyncio.sleep(POLL_SECONDS)

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )