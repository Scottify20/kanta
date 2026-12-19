"""Per-singer performance history and learned tessitura endpoints."""
from __future__ import annotations

import asyncio
from typing import Any, Literal, Optional

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field

from app.services.catalog.db.performances import (
    compute_singer_learned_tessitura,
    get_singer_song_bests,
    insert_performance,
    list_singer_performances,
)

router = APIRouter(prefix="/api/performances", tags=["Performances"])


class SemitoneBinPayload(BaseModel):
    midi: int = Field(..., ge=33, le=96)
    ms: int = Field(..., gt=0, le=600_000)
    acc: float = Field(..., ge=0.0, le=100.0)
    stab: float = Field(..., ge=0.0, le=100.0)
    confidence: Optional[float] = Field(default=None, ge=0.0, le=1.0)
    high_confidence: Optional[bool] = None
    recovered: bool = False
    harmony: bool = False


class PerformanceCreateRequest(BaseModel):
    singer_id: str = Field(..., min_length=1, max_length=120)
    song_key: str = Field(..., min_length=1, max_length=512)
    display_title: Optional[str] = Field(default=None, max_length=256)
    display_artist: Optional[str] = Field(default=None, max_length=256)
    score: int = Field(..., ge=0, le=100)
    pitch_accuracy: float = Field(..., ge=0.0, le=100.0)
    tone_stability: float = Field(..., ge=0.0, le=100.0)
    timing_phrasing: float = Field(..., ge=0.0, le=100.0)
    dynamics_range: float = Field(..., ge=0.0, le=100.0)
    key_shift: int = Field(default=0, ge=-6, le=6)
    difficulty: Literal["casual", "standard", "studio"] = "casual"
    reference_tier: int = Field(default=2, ge=1, le=4)
    scorable_ms: int = Field(default=0, ge=0, le=3_600_000)
    semitone_bins: list[SemitoneBinPayload] = Field(default_factory=list, max_length=64)


@router.post("")
async def save_performance(payload: PerformanceCreateRequest) -> dict[str, Any]:
    try:
        return await asyncio.to_thread(
            insert_performance,
            singer_id=payload.singer_id,
            song_key=payload.song_key,
            display_title=payload.display_title,
            display_artist=payload.display_artist,
            score=payload.score,
            pitch_accuracy=payload.pitch_accuracy,
            tone_stability=payload.tone_stability,
            timing_phrasing=payload.timing_phrasing,
            dynamics_range=payload.dynamics_range,
            key_shift=payload.key_shift,
            difficulty=payload.difficulty,
            reference_tier=payload.reference_tier,
            scorable_ms=payload.scorable_ms,
            semitone_bins=[b.model_dump() for b in payload.semitone_bins],
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/singer/{singer_id}")
async def get_singer_history(
    singer_id: str,
    limit: int = Query(default=30, ge=1, le=200),
    song_key: Optional[str] = Query(default=None, max_length=512),
) -> dict[str, Any]:
    clean_id = singer_id.strip()
    if not clean_id:
        raise HTTPException(status_code=400, detail="Missing singer_id.")
    history = await asyncio.to_thread(
        list_singer_performances,
        clean_id,
        limit=limit,
        song_key=song_key,
    )
    bests = await asyncio.to_thread(get_singer_song_bests, clean_id)
    learned = await asyncio.to_thread(compute_singer_learned_tessitura, clean_id)
    return {
        "singer_id": clean_id,
        "history": history,
        "bests": bests,
        "learned_tessitura": learned,
    }


@router.get("/singer/{singer_id}/bests")
async def get_singer_bests(singer_id: str) -> dict[str, Any]:
    clean_id = singer_id.strip()
    if not clean_id:
        raise HTTPException(status_code=400, detail="Missing singer_id.")
    bests = await asyncio.to_thread(get_singer_song_bests, clean_id)
    learned = await asyncio.to_thread(compute_singer_learned_tessitura, clean_id)
    return {
        "singer_id": clean_id,
        "bests": bests,
        "learned_tessitura": learned,
    }
