import copy
import json
import math
import threading
from typing import Any

from app.services.core.fsutil import atomic_write_json
from app.services.core.paths import DATA_DIR

PROFILES_FILE = DATA_DIR / "profiles.json"
VALID_VOICE_TYPES = {
    "Bass",
    "Baritone",
    "Tenor",
    "Alto",
    "Mezzo-Soprano",
    "Soprano",
    "Uncalibrated",
}
VALID_VOICE_CHARACTERS = {"auto", "male", "neutral", "female"}
MAX_AVATAR_LEN = 3_000_000  # ~2.2 MB base64 data URL ceiling

_lock = threading.RLock()


def _clean_nullable_float(value: Any) -> float | None:
    if value is None:
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    return num if math.isfinite(num) else None


def _clean_nullable_str(value: Any, max_len: int = 32) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    return cleaned[:max_len] if cleaned else None


def _initials(name: str) -> str:
    parts = [part for part in name.strip().split() if part]
    return "".join(part[0].upper() for part in parts[:2]) or "?"


def sanitize_profile(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ValueError("Profile must be an object")
    profile_id = str(raw.get("id") or "").strip()[:120]
    name = str(raw.get("name") or "").strip()[:60]
    if not profile_id or not name:
        raise ValueError("Profile requires non-empty id and name")

    avatar = raw.get("avatar")
    if isinstance(avatar, str):
        avatar = avatar.strip() or None
        if avatar and len(avatar) > MAX_AVATAR_LEN:
            raise ValueError("Profile avatar exceeds maximum size")
    else:
        avatar = None

    accent = str(raw.get("accentColor") or "#4a8f8c").strip()
    if not (len(accent) == 7 and accent.startswith("#")):
        accent = "#4a8f8c"

    voice_type = raw.get("voiceType")
    if voice_type not in VALID_VOICE_TYPES:
        voice_type = "Uncalibrated"

    raw_character = str(raw.get("voiceCharacter") or "auto").strip().lower()
    voice_character = raw_character if raw_character in VALID_VOICE_CHARACTERS else "auto"

    initials = str(raw.get("initials") or "").strip()[:4] or _initials(name)

    return {
        "id": profile_id,
        "name": name,
        "initials": initials,
        "avatar": avatar,
        "accentColor": accent,
        "voiceType": voice_type,
        "voiceCharacter": voice_character,
        "minHz": _clean_nullable_float(raw.get("minHz")),
        "maxHz": _clean_nullable_float(raw.get("maxHz")),
        "minNote": _clean_nullable_str(raw.get("minNote"), 12),
        "maxNote": _clean_nullable_str(raw.get("maxNote"), 12),
        "tessituraMinHz": _clean_nullable_float(raw.get("tessituraMinHz")),
        "tessituraMaxHz": _clean_nullable_float(raw.get("tessituraMaxHz")),
        "isGuest": False,
    }


def _read_raw() -> list[dict[str, Any]]:
    try:
        loaded = json.loads(PROFILES_FILE.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    if not isinstance(loaded, list):
        return []
    cleaned: list[dict[str, Any]] = []
    seen: set[str] = set()
    for entry in loaded:
        try:
            profile = sanitize_profile(entry)
        except ValueError:
            continue
        if profile["id"] not in seen:
            seen.add(profile["id"])
            cleaned.append(profile)
    return cleaned


def _write_raw(profiles: list[dict[str, Any]]) -> None:
    PROFILES_FILE.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_json(PROFILES_FILE, profiles)


def list_profiles() -> list[dict[str, Any]]:
    with _lock:
        return copy.deepcopy(_read_raw())


def upsert_profile(raw: dict[str, Any]) -> dict[str, Any]:
    profile = sanitize_profile(raw)
    with _lock:
        profiles = _read_raw()
        updated = False
        for idx, existing in enumerate(profiles):
            if existing["id"] == profile["id"]:
                profiles[idx] = profile
                updated = True
                break
        if not updated:
            profiles.append(profile)
        _write_raw(profiles)
    return copy.deepcopy(profile)


def delete_profile(profile_id: str) -> bool:
    with _lock:
        profiles = _read_raw()
        remaining = [item for item in profiles if item["id"] != profile_id]
        if len(remaining) == len(profiles):
            return False
        _write_raw(remaining)
    return True


def replace_profiles(raw_list: list[Any]) -> list[dict[str, Any]]:
    cleaned: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in raw_list:
        try:
            profile = sanitize_profile(item)
        except ValueError:
            continue
        if profile["id"] not in seen:
            seen.add(profile["id"])
            cleaned.append(profile)
    with _lock:
        _write_raw(cleaned)
        return copy.deepcopy(cleaned)


def merge_profiles(raw_list: list[Any], *, overwrite_existing: bool = False) -> list[dict[str, Any]]:
    with _lock:
        existing = _read_raw()
        by_id = {item["id"]: idx for idx, item in enumerate(existing)}
        changed = False
        for item in raw_list:
            try:
                profile = sanitize_profile(item)
            except ValueError:
                continue
            if profile["id"] in by_id:
                if overwrite_existing:
                    existing[by_id[profile["id"]]] = profile
                    changed = True
            else:
                by_id[profile["id"]] = len(existing)
                existing.append(profile)
                changed = True
        if changed:
            _write_raw(existing)
        return copy.deepcopy(existing)