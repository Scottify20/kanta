"""Granular Party Remote permissions, presets, per-user overrides, and PBKDF2 Host PIN verification."""
from __future__ import annotations

import hashlib
import hmac
import secrets
from typing import Any, Optional

PERMISSION_KEYS: tuple[str, ...] = (
    # Queue & library
    "queue_add",
    "queue_remove_own",
    "queue_manage_all",
    "queue_reassign",
    # Playback transport
    "playback_play_pause",
    "playback_skip",
    "playback_seek",
    # Singer-specific controls
    "singer_key",
    "singer_tempo",
    "singer_guide_vocal",
    "singer_timbre",
    "singer_edit_range",
    "singer_edit_profile",
    # Mic & stage audio mix
    "mic_mute",
    "mic_monitor",
    "audio_mix",
    # Catalog, lyrics & party management
    "catalog_edit_metadata",
    "lyrics_controls",
    "host_ui_scale",
    "party_manage",
)

ALL_TRUE_PERMISSIONS: dict[str, bool] = {k: True for k in PERMISSION_KEYS}

PERMISSION_PRESETS: dict[str, dict[str, bool]] = {
    "queue_only": {
        "queue_add": True,
        "queue_remove_own": True,
        "queue_manage_all": False,
        "queue_reassign": False,
        "playback_play_pause": False,
        "playback_skip": False,
        "playback_seek": False,
        "singer_key": False,
        "singer_tempo": False,
        "singer_guide_vocal": False,
        "singer_timbre": False,
        "singer_edit_range": True,
        "singer_edit_profile": True,
        "mic_mute": False,
        "mic_monitor": False,
        "audio_mix": False,
        "catalog_edit_metadata": False,
        "lyrics_controls": False,
        "host_ui_scale": False,
        "party_manage": False,
    },
    # Default for non-admin singers: queue (add/reorder/reassign/remove) + basic play/skip + singer controls + mic mute
    "basic": {
        "queue_add": True,
        "queue_remove_own": True,
        "queue_manage_all": True,
        "queue_reassign": True,
        "playback_play_pause": True,
        "playback_skip": True,
        "playback_seek": False,
        "singer_key": True,
        "singer_tempo": False,
        "singer_guide_vocal": True,
        "singer_timbre": True,
        "singer_edit_range": True,
        "singer_edit_profile": True,
        "mic_mute": True,
        "mic_monitor": False,
        "audio_mix": False,
        "catalog_edit_metadata": False,
        "lyrics_controls": False,
        "host_ui_scale": False,
        "party_manage": False,
    },
    "full": {
        "queue_add": True,
        "queue_remove_own": True,
        "queue_manage_all": True,
        "queue_reassign": True,
        "playback_play_pause": True,
        "playback_skip": True,
        "playback_seek": True,
        "singer_key": True,
        "singer_tempo": True,
        "singer_guide_vocal": True,
        "singer_timbre": True,
        "singer_edit_range": True,
        "singer_edit_profile": True,
        "mic_mute": True,
        "mic_monitor": True,
        "audio_mix": True,
        "catalog_edit_metadata": False,
        "lyrics_controls": True,
        "host_ui_scale": False,
        "party_manage": False,
    },
    "co_host": dict(ALL_TRUE_PERMISSIONS),
}

PRESET_NAMES: tuple[str, ...] = ("queue_only", "basic", "full", "co_host", "custom")

# Maps every remote playback/stage/party command action to its required granular permission key.
COMMAND_PERMISSION_MAP: dict[str, str] = {
    "play_pause": "playback_play_pause",
    "skip": "playback_skip",
    "previous": "playback_skip",
    "seek": "playback_seek",
    "key_up": "singer_key",
    "key_down": "singer_key",
    "key_reset": "singer_key",
    "key_set": "singer_key",
    "tempo_set": "singer_tempo",
    "tempo_reset": "singer_tempo",
    "guide_vocal_toggle": "singer_guide_vocal",
    "guide_vocal_volume": "singer_guide_vocal",
    "guide_auto_duck_toggle": "singer_guide_vocal",
    "guide_source_set": "singer_guide_vocal",
    "guide_backing_volume": "singer_guide_vocal",
    "playback_mode_set": "singer_guide_vocal",
    "melody_guide_toggle": "singer_guide_vocal",
    "melody_guide_volume": "singer_guide_vocal",
    "vocal_timbre_mode": "singer_timbre",
    "vocal_formant_set": "singer_timbre",
    "mic_mute_toggle": "mic_mute",
    "mic_monitor_toggle": "mic_monitor",
    "mic_monitor_volume": "mic_monitor",
    "voice_fx_toggle": "mic_monitor",
    "voice_fx_auto_follow_toggle": "mic_monitor",
    "voice_fx_preset_set": "mic_monitor",
    "mix_vocals_volume": "audio_mix",
    "mix_backing_volume": "audio_mix",
    "mix_instrumental_volume": "audio_mix",
    "mix_instrument_stem_volume": "audio_mix",
    "mix_boost_db": "audio_mix",
    "mix_vocal_pocket": "audio_mix",
    "lyrics_script_toggle": "lyrics_controls",
    "lyrics_size_step": "lyrics_controls",
    "lyrics_color_mode_set": "lyrics_controls",
    "pitch_guide_mode_set": "lyrics_controls",
    "scoring_toggle": "lyrics_controls",
    "recap_dismiss": "playback_play_pause",
    "recap_next": "playback_skip",
    "recap_pause_timer": "playback_play_pause",
    "host_ui_scale_set": "host_ui_scale",
    "party_round_robin_toggle": "party_manage",
    "party_auto_key_toggle": "singer_key",
}

ALLOWED_REMOTE_COMMANDS: tuple[str, ...] = tuple(COMMAND_PERMISSION_MAP.keys())

_PBKDF2_ITERATIONS = 120_000


def preset_permissions(preset: str) -> dict[str, bool]:
    base = PERMISSION_PRESETS.get(preset, PERMISSION_PRESETS["basic"])
    return dict(base)


def sanitize_permissions(
    raw: Any,
    *,
    base: Optional[dict[str, bool]] = None,
) -> dict[str, bool]:
    out = dict(base if base is not None else PERMISSION_PRESETS["basic"])
    if isinstance(raw, dict):
        for key in PERMISSION_KEYS:
            if key in raw and isinstance(raw[key], bool):
                out[key] = raw[key]
    return out


def infer_preset(perms: dict[str, bool]) -> str:
    for name in ("queue_only", "basic", "full", "co_host"):
        if all(bool(perms.get(k)) == PERMISSION_PRESETS[name][k] for k in PERMISSION_KEYS):
            return name
    return "custom"


def sanitize_user_permissions_map(raw: Any) -> dict[str, dict[str, Any]]:
    if not isinstance(raw, dict):
        return {}
    cleaned: dict[str, dict[str, Any]] = {}
    for singer_id, entry in list(raw.items())[:100]:
        if not isinstance(singer_id, str) or not singer_id.strip():
            continue
        sid = singer_id.strip()[:120]
        if not isinstance(entry, dict):
            continue
        preset = entry.get("preset")
        if preset not in ("queue_only", "basic", "full", "co_host", "custom", None):
            preset = None
        overrides: dict[str, bool] = {}
        raw_overrides = entry.get("overrides")
        if isinstance(raw_overrides, dict):
            for key in PERMISSION_KEYS:
                if key in raw_overrides and isinstance(raw_overrides[key], bool):
                    overrides[key] = raw_overrides[key]
        if preset is None and not overrides:
            continue
        cleaned[sid] = {"preset": preset, "overrides": overrides}
    return cleaned


def resolve_effective_permissions(
    base_permissions: dict[str, bool],
    user_permissions: dict[str, dict[str, Any]],
    *,
    singer_id: Optional[str],
    is_host_unlocked: bool,
) -> dict[str, bool]:
    if is_host_unlocked:
        return dict(ALL_TRUE_PERMISSIONS)

    effective = dict(base_permissions)
    if singer_id and singer_id in user_permissions:
        entry = user_permissions[singer_id]
        preset = entry.get("preset")
        if isinstance(preset, str) and preset in PERMISSION_PRESETS:
            effective = dict(PERMISSION_PRESETS[preset])
        overrides = entry.get("overrides")
        if isinstance(overrides, dict):
            for key, val in overrides.items():
                if key in PERMISSION_KEYS and isinstance(val, bool):
                    effective[key] = val
    return effective


def legacy_permission_mode(preset: str, perms: dict[str, bool]) -> str:
    """Backwards-compatible summary ('queue_only' | 'full') for legacy callers/tests."""
    if preset == "queue_only":
        return "queue_only"
    if any(
        perms.get(k)
        for k in (
            "playback_play_pause",
            "playback_skip",
            "singer_key",
            "singer_guide_vocal",
            "mic_mute",
        )
    ):
        return "full"
    return "queue_only"


def hash_host_pin(pin: str) -> tuple[str, str]:
    clean = (pin or "").strip()
    if not (4 <= len(clean) <= 32):
        raise ValueError("Host PIN must be between 4 and 32 characters.")
    salt = secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac(
        "sha256",
        clean.encode("utf-8"),
        salt.encode("ascii"),
        _PBKDF2_ITERATIONS,
    ).hex()
    return digest, salt


def verify_host_pin(pin: str, stored_hash: str, stored_salt: str) -> bool:
    clean = (pin or "").strip()
    if not clean or not stored_hash or not stored_salt:
        return False
    computed = hashlib.pbkdf2_hmac(
        "sha256",
        clean.encode("utf-8"),
        stored_salt.encode("ascii"),
        _PBKDF2_ITERATIONS,
    ).hex()
    return hmac.compare_digest(computed, stored_hash)
