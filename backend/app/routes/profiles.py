from typing import Any, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from app.services.catalog.db.performances import get_learned_tessitura_map
from app.services.config import profiles as profile_service

router = APIRouter(prefix="/api/profiles", tags=["Profiles"])


class ProfilePayload(BaseModel):
    id: str
    name: str
    initials: str = ""
    avatar: Optional[str] = None
    accentColor: str = "#4a8f8c"
    voiceType: str = "Uncalibrated"
    minHz: Optional[float] = None
    maxHz: Optional[float] = None
    minNote: Optional[str] = None
    maxNote: Optional[str] = None
    tessituraMinHz: Optional[float] = None
    tessituraMaxHz: Optional[float] = None
    isGuest: bool = False


class ProfilesSyncRequest(BaseModel):
    profiles: list[dict[str, Any]]
    replace: bool = False


@router.get("")
def get_profiles() -> list[dict[str, Any]]:
    profiles = profile_service.list_profiles()
    if not profiles:
        return profiles
    try:
        learned_map = get_learned_tessitura_map([p["id"] for p in profiles if p.get("id")])
    except Exception:
        return profiles
    enriched: list[dict[str, Any]] = []
    for p in profiles:
        learned = learned_map.get(p.get("id", ""))
        if learned:
            enriched.append(
                {
                    **p,
                    "learnedTessituraMinHz": learned["min_hz"],
                    "learnedTessituraMaxHz": learned["max_hz"],
                    "learnedTessituraWeight": learned["blend_weight"],
                    "learnedTessituraPerformances": learned["performance_count"],
                }
            )
        else:
            enriched.append(p)
    return enriched


@router.put("/{profile_id}")
def save_profile(profile_id: str, payload: ProfilePayload) -> dict[str, Any]:
    data = payload.model_dump()
    data["id"] = profile_id
    try:
        return profile_service.upsert_profile(data)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.delete("/{profile_id}")
def delete_profile(profile_id: str) -> dict[str, Any]:
    deleted = profile_service.delete_profile(profile_id)
    return {"deleted": deleted, "id": profile_id}


@router.post("/sync")
def sync_profiles(request: ProfilesSyncRequest) -> list[dict[str, Any]]:
    if request.replace:
        return profile_service.replace_profiles(request.profiles)
    return profile_service.merge_profiles(request.profiles, overwrite_existing=False)