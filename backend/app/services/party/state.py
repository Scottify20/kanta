"""In-memory Party Remote session state, granular permissions, Host PIN auth, presence, and SSE fan-out."""
from __future__ import annotations

import asyncio
import copy
import hmac
import math
import secrets
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Optional

from app.services.config import profiles as profile_service
from app.services.config import settings as settings_service
from app.services.party.permissions import (
    ALLOWED_REMOTE_COMMANDS,
    ALL_TRUE_PERMISSIONS,
    COMMAND_PERMISSION_MAP,
    PERMISSION_KEYS,
    PERMISSION_PRESETS,
    hash_host_pin,
    infer_preset,
    legacy_permission_mode,
    preset_permissions,
    resolve_effective_permissions,
    sanitize_permissions,
    sanitize_user_permissions_map,
    verify_host_pin,
)

PERMISSION_MODES = ("queue_only", "full")

PROFILE_COLOR_PRESETS = (
    "#4f7cac",
    "#597a55",
    "#4a8f8c",
    "#9b6aa0",
    "#c0784b",
    "#b85c73",
    "#c29b64",
    "#607274",
)

VOCAL_PRESETS: dict[str, dict[str, Any]] = {
    "Uncalibrated": {
        "voiceType": "Uncalibrated",
        "minHz": None,
        "maxHz": None,
        "minNote": None,
        "maxNote": None,
        "tessituraMinHz": None,
        "tessituraMaxHz": None,
        "accentColor": "#607274",
    },
    "Bass": {
        "voiceType": "Bass",
        "minHz": 82.41,
        "maxHz": 329.63,
        "minNote": "E2",
        "maxNote": "E4",
        "tessituraMinHz": 110.0,
        "tessituraMaxHz": 261.63,
        "accentColor": "#4f7cac",
    },
    "Baritone": {
        "voiceType": "Baritone",
        "minHz": 98.0,
        "maxHz": 392.0,
        "minNote": "G2",
        "maxNote": "G4",
        "tessituraMinHz": 130.81,
        "tessituraMaxHz": 329.63,
        "accentColor": "#4a8f8c",
    },
    "Tenor": {
        "voiceType": "Tenor",
        "minHz": 130.81,
        "maxHz": 523.25,
        "minNote": "C3",
        "maxNote": "C5",
        "tessituraMinHz": 174.61,
        "tessituraMaxHz": 440.0,
        "accentColor": "#597a55",
    },
    "Alto": {
        "voiceType": "Alto",
        "minHz": 174.61,
        "maxHz": 698.46,
        "minNote": "F3",
        "maxNote": "F5",
        "tessituraMinHz": 220.0,
        "tessituraMaxHz": 523.25,
        "accentColor": "#c0784b",
    },
    "Mezzo-Soprano": {
        "voiceType": "Mezzo-Soprano",
        "minHz": 220.0,
        "maxHz": 880.0,
        "minNote": "A3",
        "maxNote": "A5",
        "tessituraMinHz": 261.63,
        "tessituraMaxHz": 659.25,
        "accentColor": "#9b6aa0",
    },
    "Soprano": {
        "voiceType": "Soprano",
        "minHz": 261.63,
        "maxHz": 1046.5,
        "minNote": "C4",
        "maxNote": "C6",
        "tessituraMinHz": 329.63,
        "tessituraMaxHz": 783.99,
        "accentColor": "#b85c73",
    },
}

_NOTE_NAMES = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
_PITCH_MAP = {
    "C": 0, "B#": 0, "C#": 1, "DB": 1, "D": 2, "D#": 3, "EB": 3,
    "E": 4, "FB": 4, "E#": 5, "F": 5, "F#": 6, "GB": 6, "G": 7,
    "G#": 8, "AB": 8, "A": 9, "A#": 10, "BB": 10, "B": 11, "CB": 11,
}

_PIN_MAX_FAILS = 5
_PIN_LOCKOUT_SECONDS = 30.0


def midi_to_hz(midi: int) -> float:
    return round(440.0 * (2.0 ** ((midi - 69) / 12.0)), 2)


def midi_to_note(midi: int) -> str:
    return f"{_NOTE_NAMES[midi % 12]}{(midi // 12) - 1}"


def note_to_midi(note: str) -> Optional[int]:
    s = (note or "").strip().upper()
    if len(s) < 2:
        return None
    if len(s) >= 3 and s[1] in ("#", "B"):
        pitch_str = s[:2]
        oct_str = s[2:]
    else:
        pitch_str = s[:1]
        oct_str = s[1:]
    pitch = _PITCH_MAP.get(pitch_str)
    if pitch is None:
        return None
    try:
        octave = int(oct_str)
    except ValueError:
        return None
    midi = (octave + 1) * 12 + pitch
    return midi if 24 <= midi <= 108 else None


def classify_voice_type_from_midi(min_midi: int, max_midi: int, tess_min: int, tess_max: int) -> str:
    center = (tess_min + tess_max) / 2.0
    if center < 52:
        return "Bass"
    if center < 56:
        return "Baritone"
    if center < 61:
        return "Tenor"
    if center < 65:
        return "Alto"
    if center < 69:
        return "Mezzo-Soprano"
    return "Soprano"


def _initials(name: str) -> str:
    parts = [p for p in name.strip().split() if p]
    return "".join(p[0].upper() for p in parts[:2]) or "?"


def _clean_accent(color: Any, fallback: str = "#4a8f8c") -> str:
    if isinstance(color, str):
        val = color.strip()
        if len(val) == 7 and val.startswith("#"):
            return val
    return fallback


def sanitize_roster_profile(raw: Any) -> Optional[dict[str, Any]]:
    """Sanitize a singer profile (saved or guest) for mirroring & guest visibility."""
    if not isinstance(raw, dict):
        return None
    pid = str(raw.get("id") or "").strip()[:120]
    name = str(raw.get("name") or "").strip()[:48]
    if not pid or not name:
        return None

    voice_type = raw.get("voiceType")
    if voice_type not in VOCAL_PRESETS:
        voice_type = "Uncalibrated"

    def _num(key: str) -> Optional[float]:
        val = raw.get(key)
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            f = float(val)
            if math.isfinite(f) and f > 0:
                return round(f, 3)
        return None

    def _note(key: str) -> Optional[str]:
        val = raw.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()[:12]
        return None

    avatar = raw.get("avatar")
    if not isinstance(avatar, str) or not avatar.strip() or len(avatar) > 3_000_000:
        avatar = None

    voice_char = str(raw.get("voiceCharacter") or "auto").strip().lower()
    if voice_char not in ("auto", "male", "neutral", "female"):
        voice_char = "auto"

    initials = str(raw.get("initials") or "").strip()[:4] or _initials(name)
    return {
        "id": pid,
        "name": name,
        "initials": initials,
        "avatar": avatar,
        "accentColor": _clean_accent(raw.get("accentColor")),
        "voiceType": voice_type,
        "voiceCharacter": voice_char,
        "minHz": _num("minHz"),
        "maxHz": _num("maxHz"),
        "minNote": _note("minNote"),
        "maxNote": _note("maxNote"),
        "tessituraMinHz": _num("tessituraMinHz"),
        "tessituraMaxHz": _num("tessituraMaxHz"),
        "isGuest": bool(raw.get("isGuest", False)),
    }


def sanitize_assignment(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {
            "primarySingerId": None,
            "secondarySingerId": None,
            "prioritySingerId": None,
            "requestedByClientId": None,
            "requestedByName": None,
        }

    def _opt_str(key: str, max_len: int = 120) -> Optional[str]:
        val = raw.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()[:max_len]
        return None

    return {
        "primarySingerId": _opt_str("primarySingerId"),
        "secondarySingerId": _opt_str("secondarySingerId"),
        "prioritySingerId": _opt_str("prioritySingerId"),
        "requestedByClientId": _opt_str("requestedByClientId"),
        "requestedByName": _opt_str("requestedByName", 48),
    }


def compute_round_robin_order(
    task_ids: list[str],
    current_task_id: Optional[str],
    roster_ids: list[str],
    queue_assignments: dict[str, dict[str, Any]],
) -> Optional[list[str]]:
    if len(task_ids) < 2:
        return None

    current_idx = -1
    if current_task_id and current_task_id in task_ids:
        current_idx = task_ids.index(current_task_id)

    locked_count = current_idx + 1 if current_idx >= 0 else 0
    locked = task_ids[:locked_count]
    upcoming = task_ids[locked_count:]
    if len(upcoming) < 2:
        return None

    buckets: dict[str, list[str]] = {}
    for tid in upcoming:
        singer_key = (queue_assignments.get(tid) or {}).get("primarySingerId") or "__unassigned__"
        buckets.setdefault(singer_key, []).append(tid)

    if len(buckets) < 2:
        return None

    ordered_roster = [sid for sid in roster_ids if sid in buckets]
    extra_keys = [k for k in buckets.keys() if k not in ordered_roster]
    turn_order = ordered_roster + extra_keys

    if current_idx >= 0:
        cur_singer = (queue_assignments.get(task_ids[current_idx]) or {}).get("primarySingerId")
        if cur_singer and cur_singer in turn_order:
            anchor = turn_order.index(cur_singer)
            turn_order = turn_order[anchor + 1 :] + turn_order[: anchor + 1]

    interleaved: list[str] = []
    remaining = len(upcoming)
    while remaining > 0:
        for key in turn_order:
            bucket = buckets.get(key)
            if bucket:
                interleaved.append(bucket.pop(0))
                remaining -= 1

    final_order = locked + interleaved
    return final_order if final_order != task_ids else None


@dataclass
class ConnectedGuest:
    client_id: str
    singer_id: Optional[str] = None
    singer_name: Optional[str] = None
    connections: int = 0
    connected_at: float = field(default_factory=time.time)
    last_seen: float = field(default_factory=time.time)


class PartyStateHub:
    """Asyncio-safe hub coordinating Host Desktop ↔ Backend ↔ Mobile Guests."""

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self.enabled: bool = False
        self.port: Optional[int] = None
        self.token: str = ""
        self.token_generation: int = 0
        self.revision: int = 0

        # Granular permissions + preset (defaults to 'basic' controls for all remotes)
        self.permission_preset: str = "basic"
        self.permissions: dict[str, bool] = preset_permissions("basic")
        self.user_permissions: dict[str, dict[str, Any]] = {}
        self.queue_limit_per_guest: int = 0
        self.selected_ip: Optional[str] = None

        # Designated Host profile & optional PBKDF2 PIN (stored privately; never sent to guests)
        self.host_profile_id: Optional[str] = None
        self._host_pin_hash: str = ""
        self._host_pin_salt: str = ""
        self._host_unlocked_clients: set[str] = set()
        self._pin_failures: dict[str, tuple[int, float]] = {}

        self.roster: list[dict[str, Any]] = []
        self.active_singer_id: Optional[str] = None
        self.duet_singer_id: Optional[str] = None
        self.queue_assignments: dict[str, dict[str, Any]] = {}
        self.round_robin_enabled: bool = False
        self.auto_adjust_key: bool = True

        self.now_playing: dict[str, Any] = self._empty_now_playing()
        self.active_recap: Optional[dict[str, Any]] = None

        self._guest_counter: int = 0
        self._connected_clients: dict[str, ConnectedGuest] = {}
        self._guest_subscribers: set[asyncio.Event] = set()
        self._host_subscribers: set[asyncio.Queue[dict[str, Any]]] = set()
        self._prefs_loaded: bool = False

    @property
    def has_host_pin(self) -> bool:
        return bool(self._host_pin_hash and self._host_pin_salt)

    @property
    def permission_mode(self) -> str:
        return legacy_permission_mode(self.permission_preset, self.permissions)

    @permission_mode.setter
    def permission_mode(self, mode: str) -> None:
        if mode == "queue_only":
            self.permission_preset = "queue_only"
            self.permissions = preset_permissions("queue_only")
        elif mode == "full":
            self.permission_preset = "full"
            self.permissions = preset_permissions("full")

    @staticmethod
    def _empty_now_playing() -> dict[str, Any]:
        return {
            "task_id": None,
            "artist": None,
            "album": None,
            "title": None,
            "display_title": None,
            "display_artist": None,
            "cover_url": None,
            "is_duet": False,
            "is_playing": False,
            "current_seconds": 0.0,
            "duration_seconds": 0.0,
            "updated_at_ms": int(time.time() * 1000),
            "semitone_shift": 0,
            "tempo": 1.0,
            "can_adjust_tempo": True,
            "min_tempo": 0.85,
            "max_tempo": 1.15,
            "guide_vocal_active": False,
            "guide_vocal_available": False,
            "guide_vocal_volume": 0.0,
            "guide_auto_duck": False,
            "melody_guide_available": False,
            "melody_guide_active": False,
            "melody_guide_volume": 0.0,
            "vocals_volume": 0.0,
            "backing_volume": 1.0,
            "instrumental_volume": 1.0,
            "has_backing_vocals": False,
            "has_audio": False,
            "has_midi": False,
            "can_switch_playback_mode": False,
            "volume_boost_db": 0.0,
            "vocal_pocket_depth": 0.0,
            "vocal_timbre_mode": "match",
            "vocal_formant_semitones": 0.0,
            "mic_muted": False,
            "mic_active": False,
            "mic_monitor_enabled": False,
            "mic_monitor_volume": 1.0,
            "voice_fx_enabled": False,
            "voice_fx_auto_follow": False,
            "voice_fx_has_song_profile": False,
            "voice_fx_preset": None,
            "instrument_stems": [],
            "lyrics_display_mode": "transliteration",
            "lyrics_scale": 1.0,
            "lyrics_color_mode": "automatic",
            "pitch_guide_mode": "ribbon",
            "scoring_enabled": False,
            "scoring_difficulty": "casual",
            "host_ui_scale": 1.0,
            "has_next": False,
            "has_previous": False,
            "playback_mode": "audio",
            "singer_names": [],
            "primary_singer_id": None,
            "secondary_singer_id": None,
        }

    def _ensure_prefs_loaded(self) -> None:
        if self._prefs_loaded:
            return
        self._prefs_loaded = True
        try:
            ui = settings_service.get_ui_settings()
            preset = ui.get("party_remote_permission_preset")
            if isinstance(preset, str) and preset in PERMISSION_PRESETS:
                self.permission_preset = preset
                self.permissions = preset_permissions(preset)
            else:
                self.permission_preset = "basic"
                self.permissions = preset_permissions("basic")

            raw_perms = ui.get("party_remote_permissions")
            if isinstance(raw_perms, dict) and raw_perms:
                self.permissions = sanitize_permissions(raw_perms, base=self.permissions)
                self.permission_preset = infer_preset(self.permissions)

            raw_user_perms = ui.get("party_remote_user_permissions")
            if isinstance(raw_user_perms, dict):
                self.user_permissions = sanitize_user_permissions_map(raw_user_perms)

            host_id = ui.get("party_remote_host_profile_id")
            if isinstance(host_id, str) and host_id.strip():
                self.host_profile_id = host_id.strip()

            limit = ui.get("party_remote_queue_limit")
            if isinstance(limit, int) and 0 <= limit <= 10:
                self.queue_limit_per_guest = limit

            ip = ui.get("party_remote_ip")
            if isinstance(ip, str) and ip.strip():
                self.selected_ip = ip.strip()

            rr = ui.get("round_robin_enabled")
            if isinstance(rr, bool):
                self.round_robin_enabled = rr
            auto_key = ui.get("auto_adjust_key")
            if isinstance(auto_key, bool):
                self.auto_adjust_key = auto_key

            pin_hash, pin_salt = settings_service.get_party_remote_pin_record()
            self._host_pin_hash = pin_hash
            self._host_pin_salt = pin_salt
        except Exception:
            pass

    def _bump(self) -> None:
        self.revision += 1
        for event in list(self._guest_subscribers):
            event.set()

    def _emit_host_event(self, event_type: str, payload: dict[str, Any]) -> None:
        message = {"type": event_type, "payload": payload, "revision": self.revision}
        for q in list(self._host_subscribers):
            try:
                q.put_nowait(message)
            except asyncio.QueueFull:
                try:
                    q.get_nowait()
                    q.put_nowait(message)
                except asyncio.QueueEmpty:
                    pass

    def verify_token(self, candidate: Optional[str]) -> bool:
        if not self.enabled or not self.token or not candidate:
            return False
        return hmac.compare_digest(self.token, candidate.strip())

    def is_client_host_unlocked(self, client_id: Optional[str]) -> bool:
        if not client_id or not self.has_host_pin:
            return False
        return client_id.strip() in self._host_unlocked_clients

    def effective_permissions_for(
        self,
        *,
        client_id: Optional[str] = None,
        singer_id: Optional[str] = None,
    ) -> dict[str, bool]:
        resolved_singer = singer_id
        if not resolved_singer and client_id:
            conn = self._connected_clients.get(client_id.strip())
            if conn:
                resolved_singer = conn.singer_id
        return resolve_effective_permissions(
            self.permissions,
            self.user_permissions,
            singer_id=resolved_singer,
            is_host_unlocked=self.is_client_host_unlocked(client_id),
        )

    def subscribe_guest(self) -> tuple[asyncio.Event, int]:
        event = asyncio.Event()
        self._guest_subscribers.add(event)
        return event, self.token_generation

    def unsubscribe_guest(self, event: asyncio.Event) -> None:
        self._guest_subscribers.discard(event)

    def subscribe_host(self) -> asyncio.Queue[dict[str, Any]]:
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=64)
        self._host_subscribers.add(q)
        return q

    def unsubscribe_host(self, q: asyncio.Queue[dict[str, Any]]) -> None:
        self._host_subscribers.discard(q)

    async def activate(self, port: int, selected_ip: Optional[str] = None) -> None:
        async with self._lock:
            self._ensure_prefs_loaded()
            if not self.token:
                self.token = secrets.token_urlsafe(16)
                self.token_generation += 1
            self.enabled = True
            self.port = port
            if selected_ip:
                self.selected_ip = selected_ip
            self._bump()
            self._emit_host_event("status_changed", self._host_status_summary_unlocked())

    async def deactivate(self) -> None:
        async with self._lock:
            self.enabled = False
            self.port = None
            self.token = ""
            self.token_generation += 1
            self.active_recap = None
            self._connected_clients.clear()
            self._host_unlocked_clients.clear()
            self._pin_failures.clear()
            self._bump()
            self._emit_host_event("status_changed", self._host_status_summary_unlocked())

    async def rotate_token(self) -> str:
        async with self._lock:
            self.token = secrets.token_urlsafe(16)
            self.token_generation += 1
            self._connected_clients.clear()
            self._host_unlocked_clients.clear()
            self._pin_failures.clear()
            self._bump()
            self._emit_host_event("status_changed", self._host_status_summary_unlocked())
            return self.token

    async def set_host_pin(self, pin: Optional[str]) -> dict[str, Any]:
        clean = (pin or "").strip()
        if clean:
            pin_hash, pin_salt = hash_host_pin(clean)
        else:
            pin_hash, pin_salt = "", ""

        async with self._lock:
            self._ensure_prefs_loaded()
            self._host_pin_hash = pin_hash
            self._host_pin_salt = pin_salt
            # Changing or removing the Host PIN immediately revokes existing remote Host unlocks.
            self._host_unlocked_clients.clear()
            self._pin_failures.clear()
            self._bump()
            summary = self._host_status_summary_unlocked()
            self._emit_host_event("status_changed", summary)
        try:
            settings_service.set_party_remote_pin_record(pin_hash, pin_salt)
        except Exception:
            pass
        return summary

    async def unlock_host_client(self, client_id: str, pin: str) -> tuple[bool, int, str]:
        cid = (client_id or "").strip()[:80]
        if not cid:
            return False, 400, "Missing client identifier."
        async with self._lock:
            self._ensure_prefs_loaded()
            if not self.has_host_pin:
                return (
                    False,
                    403,
                    "No Host PIN is set on the host device. Permissions can only be changed on the host PC.",
                )

            now = time.monotonic()
            stale_cids = [
                k
                for k, (cnt, until) in self._pin_failures.items()
                if until <= now and (cnt == 0 or len(self._pin_failures) >= 256)
            ]
            for k in stale_cids:
                self._pin_failures.pop(k, None)

            fails, locked_until = self._pin_failures.get(cid, (0, 0.0))
            if locked_until > now:
                wait_s = max(1, int(math.ceil(locked_until - now)))
                return False, 429, f"Too many wrong PIN attempts. Try again in {wait_s}s."

            if not verify_host_pin(pin, self._host_pin_hash, self._host_pin_salt):
                fails += 1
                next_lock = now + _PIN_LOCKOUT_SECONDS if fails >= _PIN_MAX_FAILS else 0.0
                if fails >= _PIN_MAX_FAILS:
                    fails = 0
                if cid not in self._pin_failures and len(self._pin_failures) >= 256:
                    self._pin_failures.pop(next(iter(self._pin_failures)), None)
                self._pin_failures[cid] = (fails, next_lock)
                return False, 401, "Incorrect Host PIN."

            self._pin_failures.pop(cid, None)
            self._host_unlocked_clients.add(cid)
            conn = self._connected_clients.get(cid)
            actor = (conn.singer_name if conn and conn.singer_name else "Host")
            self._bump()
            self._emit_host_event(
                "remote_activity",
                {"kind": "host_unlocked", "actor_name": actor, "message": f"{actor} unlocked Host Remote"},
            )
            return True, 200, "Host controls unlocked."

    async def lock_host_client(self, client_id: str) -> None:
        cid = (client_id or "").strip()[:80]
        async with self._lock:
            self._host_unlocked_clients.discard(cid)
            self._bump()

    async def update_config(
        self,
        *,
        permission_mode: Optional[str] = None,
        permission_preset: Optional[str] = None,
        permissions: Optional[dict[str, bool]] = None,
        user_permissions: Optional[dict[str, Any]] = None,
        host_profile_id: Optional[str] = None,
        clear_host_profile: bool = False,
        queue_limit_per_guest: Optional[int] = None,
        selected_ip: Optional[str] = None,
        clear_selected_ip: bool = False,
    ) -> dict[str, Any]:
        patch: dict[str, Any] = {}
        async with self._lock:
            self._ensure_prefs_loaded()

            if permission_preset is not None:
                if permission_preset in PERMISSION_PRESETS:
                    self.permission_preset = permission_preset
                    self.permissions = preset_permissions(permission_preset)
                elif permission_preset != "custom":
                    raise ValueError(f"Unknown permission preset: {permission_preset}")
                patch["party_remote_permission_preset"] = self.permission_preset
                patch["party_remote_permissions"] = dict(self.permissions)
                patch["party_remote_permission_mode"] = self.permission_mode
            elif permission_mode is not None:
                if permission_mode not in PERMISSION_MODES:
                    raise ValueError(f"permission_mode must be one of {PERMISSION_MODES}")
                self.permission_mode = permission_mode
                patch["party_remote_permission_mode"] = self.permission_mode
                patch["party_remote_permission_preset"] = self.permission_preset
                patch["party_remote_permissions"] = dict(self.permissions)

            if permissions is not None:
                self.permissions = sanitize_permissions(permissions, base=self.permissions)
                self.permission_preset = infer_preset(self.permissions)
                patch["party_remote_permissions"] = dict(self.permissions)
                patch["party_remote_permission_preset"] = self.permission_preset
                patch["party_remote_permission_mode"] = self.permission_mode

            if user_permissions is not None:
                self.user_permissions = sanitize_user_permissions_map(user_permissions)
                patch["party_remote_user_permissions"] = copy.deepcopy(self.user_permissions)

            if clear_host_profile:
                self.host_profile_id = None
                patch["party_remote_host_profile_id"] = ""
            elif host_profile_id is not None:
                cleaned_hid = host_profile_id.strip()[:120]
                self.host_profile_id = cleaned_hid or None
                patch["party_remote_host_profile_id"] = cleaned_hid

            if queue_limit_per_guest is not None:
                clamped = max(0, min(10, int(queue_limit_per_guest)))
                self.queue_limit_per_guest = clamped
                patch["party_remote_queue_limit"] = clamped

            if clear_selected_ip:
                self.selected_ip = None
                patch["party_remote_ip"] = ""
            elif selected_ip is not None:
                cleaned_ip = selected_ip.strip()
                self.selected_ip = cleaned_ip or None
                patch["party_remote_ip"] = cleaned_ip

            self._bump()
            summary = self._host_status_summary_unlocked()
            self._emit_host_event("status_changed", summary)
        if patch:
            try:
                settings_service.update_ui_settings(patch)
            except Exception:
                pass
        return summary

    async def register_client_connection(
        self,
        client_id: str,
        *,
        singer_id: Optional[str] = None,
        singer_name: Optional[str] = None,
    ) -> None:
        cid = (client_id or "").strip()[:80]
        if not cid:
            return
        async with self._lock:
            guest = self._connected_clients.get(cid)
            if guest is None:
                guest = ConnectedGuest(
                    client_id=cid,
                    singer_id=singer_id,
                    singer_name=singer_name,
                    connections=1,
                )
                self._connected_clients[cid] = guest
            else:
                guest.connections += 1
                guest.last_seen = time.time()
                if singer_id:
                    guest.singer_id = singer_id
                if singer_name:
                    guest.singer_name = singer_name
            self._bump()
            self._emit_host_event("status_changed", self._host_status_summary_unlocked())

    async def unregister_client_connection(self, client_id: str) -> None:
        cid = (client_id or "").strip()[:80]
        if not cid:
            return
        async with self._lock:
            guest = self._connected_clients.get(cid)
            if guest is None:
                return
            guest.connections -= 1
            if guest.connections <= 0:
                self._connected_clients.pop(cid, None)
            self._bump()
            self._emit_host_event("status_changed", self._host_status_summary_unlocked())

    async def update_host_state(self, payload: dict[str, Any]) -> None:
        async with self._lock:
            self._ensure_prefs_loaded()
            if "roster" in payload and isinstance(payload["roster"], list):
                cleaned_roster: list[dict[str, Any]] = []
                seen: set[str] = set()
                for entry in payload["roster"]:
                    profile = sanitize_roster_profile(entry)
                    if profile and profile["id"] not in seen:
                        seen.add(profile["id"])
                        cleaned_roster.append(profile)
                self.roster = cleaned_roster

            if "active_singer_id" in payload:
                val = payload["active_singer_id"]
                self.active_singer_id = str(val).strip() if isinstance(val, str) and val.strip() else None

            if "duet_singer_id" in payload:
                val = payload["duet_singer_id"]
                self.duet_singer_id = str(val).strip() if isinstance(val, str) and val.strip() else None

            if "queue_assignments" in payload and isinstance(payload["queue_assignments"], dict):
                merged: dict[str, dict[str, Any]] = {}
                for tid, raw_assign in payload["queue_assignments"].items():
                    if not isinstance(tid, str) or not tid.strip():
                        continue
                    cleaned = sanitize_assignment(raw_assign)
                    prev = self.queue_assignments.get(tid)
                    if prev:
                        if not cleaned["requestedByClientId"]:
                            cleaned["requestedByClientId"] = prev.get("requestedByClientId")
                        if not cleaned["requestedByName"]:
                            cleaned["requestedByName"] = prev.get("requestedByName")
                    merged[tid] = cleaned
                self.queue_assignments = merged

            if isinstance(payload.get("round_robin_enabled"), bool):
                self.round_robin_enabled = payload["round_robin_enabled"]
            if isinstance(payload.get("auto_adjust_key"), bool):
                self.auto_adjust_key = payload["auto_adjust_key"]

            self._bump()

    async def update_now_playing(self, payload: dict[str, Any]) -> None:
        async with self._lock:
            np = dict(self.now_playing)
            for key in (
                "task_id",
                "artist",
                "album",
                "title",
                "display_title",
                "display_artist",
                "cover_url",
                "playback_mode",
                "vocal_timbre_mode",
                "voice_fx_preset",
                "lyrics_display_mode",
                "primary_singer_id",
                "secondary_singer_id",
            ):
                if key in payload:
                    val = payload[key]
                    np[key] = str(val) if isinstance(val, str) and val.strip() else None
            for bkey in (
                "is_duet",
                "is_playing",
                "can_adjust_tempo",
                "guide_vocal_active",
                "guide_vocal_available",
                "guide_auto_duck",
                "melody_guide_available",
                "melody_guide_active",
                "has_backing_vocals",
                "has_audio",
                "has_midi",
                "can_switch_playback_mode",
                "mic_muted",
                "mic_active",
                "mic_monitor_enabled",
                "voice_fx_enabled",
                "voice_fx_auto_follow",
                "voice_fx_has_song_profile",
                "scoring_enabled",
                "has_next",
                "has_previous",
            ):
                if bkey in payload and isinstance(payload[bkey], bool):
                    np[bkey] = payload[bkey]
            for fkey in (
                "current_seconds",
                "duration_seconds",
                "tempo",
                "min_tempo",
                "max_tempo",
                "guide_vocal_volume",
                "melody_guide_volume",
                "vocals_volume",
                "backing_volume",
                "instrumental_volume",
                "volume_boost_db",
                "vocal_pocket_depth",
                "vocal_formant_semitones",
                "mic_monitor_volume",
                "lyrics_scale",
            ):
                if fkey in payload and isinstance(payload[fkey], (int, float)):
                    np[fkey] = float(payload[fkey])
            if "lyrics_color_mode" in payload and payload["lyrics_color_mode"] in (
                "white",
                "automatic",
                "custom",
                "singer",
            ):
                np["lyrics_color_mode"] = payload["lyrics_color_mode"]
            if "pitch_guide_mode" in payload and payload["pitch_guide_mode"] in (
                "off",
                "ribbon",
                "dot",
                "practice",
            ):
                np["pitch_guide_mode"] = payload["pitch_guide_mode"]
            if "scoring_difficulty" in payload and payload["scoring_difficulty"] in (
                "casual",
                "standard",
                "studio",
            ):
                np["scoring_difficulty"] = payload["scoring_difficulty"]
            if "host_ui_scale" in payload and isinstance(payload["host_ui_scale"], (int, float)):
                np["host_ui_scale"] = round(max(0.8, min(2.0, float(payload["host_ui_scale"]))), 2)
            if "volume_boost_db" in payload and isinstance(payload["volume_boost_db"], (int, float)):
                np["volume_boost_db"] = round(max(0.0, min(6.0, float(payload["volume_boost_db"]))), 1)
            if "instrument_stems" in payload and isinstance(payload["instrument_stems"], list):
                cleaned_stems: list[dict[str, Any]] = []
                for entry in payload["instrument_stems"][:8]:
                    if not isinstance(entry, dict):
                        continue
                    sid = entry.get("id")
                    label = entry.get("label")
                    vol = entry.get("volume")
                    if isinstance(sid, str) and sid in ("drums", "bass", "guitar", "piano", "other"):
                        cleaned_stems.append(
                            {
                                "id": sid,
                                "label": str(label).strip()[:32] if isinstance(label, str) and label.strip() else sid.title(),
                                "volume": round(max(0.0, min(1.0, float(vol))), 2) if isinstance(vol, (int, float)) else 1.0,
                            }
                        )
                np["instrument_stems"] = cleaned_stems
            if "semitone_shift" in payload and isinstance(payload["semitone_shift"], (int, float)):
                np["semitone_shift"] = max(-6, min(6, int(round(float(payload["semitone_shift"])))))
            if "singer_names" in payload and isinstance(payload["singer_names"], list):
                np["singer_names"] = [
                    str(s).strip()[:48] for s in payload["singer_names"][:2] if isinstance(s, str) and s.strip()
                ]
            np["updated_at_ms"] = int(time.time() * 1000)
            self.now_playing = np
            self._bump()

    async def set_active_recap(self, recap: Optional[dict[str, Any]]) -> None:
        async with self._lock:
            if recap is None or not isinstance(recap, dict):
                self.active_recap = None
                self._bump()
                return

            def _opt_str(key: str, max_len: int = 256) -> Optional[str]:
                val = recap.get(key)
                if isinstance(val, str) and val.strip():
                    return val.strip()[:max_len]
                return None

            def _opt_num(key: str, lo: float = 0.0, hi: float = 100.0) -> Optional[float]:
                val = recap.get(key)
                if isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(float(val)):
                    return round(max(lo, min(hi, float(val))), 1)
                return None

            raw_score = recap.get("score")
            clean_score = (
                int(max(0, min(100, round(float(raw_score)))))
                if isinstance(raw_score, (int, float)) and not isinstance(raw_score, bool) and math.isfinite(float(raw_score))
                else None
            )
            raw_best = recap.get("best_score")
            clean_best = (
                int(max(0, min(100, round(float(raw_best)))))
                if isinstance(raw_best, (int, float)) and not isinstance(raw_best, bool) and math.isfinite(float(raw_best))
                else None
            )
            raw_diff = str(recap.get("difficulty") or "casual").strip().lower()
            clean_diff = raw_diff if raw_diff in ("casual", "standard", "studio") else "casual"
            raw_auto = recap.get("auto_dismiss_sec")
            clean_auto = (
                int(max(0, min(15, round(float(raw_auto)))))
                if isinstance(raw_auto, (int, float)) and not isinstance(raw_auto, bool) and math.isfinite(float(raw_auto))
                else 0
            )
            raw_created = recap.get("created_at_ms")
            clean_created = (
                int(raw_created)
                if isinstance(raw_created, (int, float)) and not isinstance(raw_created, bool) and math.isfinite(float(raw_created))
                else int(time.time() * 1000)
            )
            self.active_recap = {
                "id": _opt_str("id", 120) or uuid.uuid4().hex[:12],
                "song_key": _opt_str("song_key", 512) or "",
                "display_title": _opt_str("display_title", 256),
                "display_artist": _opt_str("display_artist", 256),
                "cover_url": _opt_str("cover_url", 1024),
                "singer_id": _opt_str("singer_id", 120),
                "singer_name": _opt_str("singer_name", 64),
                "singer_color": _clean_accent(recap.get("singer_color"), "#6fd3e3"),
                "scorable": bool(recap.get("scorable", False)),
                "free_sing_reason": _opt_str("free_sing_reason", 64),
                "score": clean_score,
                "rank": _opt_str("rank", 8),
                "rank_label": _opt_str("rank_label", 32),
                "pitch_accuracy": _opt_num("pitch_accuracy"),
                "tone_stability": _opt_num("tone_stability"),
                "timing_phrasing": _opt_num("timing_phrasing"),
                "dynamics_range": _opt_num("dynamics_range"),
                "difficulty": clean_diff,
                "is_new_best": bool(recap.get("is_new_best", False)),
                "best_score": clean_best,
                "takeaway": _opt_str("takeaway", 240),
                "has_next": bool(recap.get("has_next", False)),
                "auto_dismiss_sec": clean_auto,
                "countdown_paused": bool(recap.get("countdown_paused", False)),
                "created_at_ms": clean_created,
            }
            self._bump()

    async def join_guest(
        self,
        *,
        client_id: str,
        profile_id: Optional[str] = None,
        guest_name: Optional[str] = None,
        voice_type: Optional[str] = None,
        accent_color: Optional[str] = None,
        is_host_unlocked: bool = False,
    ) -> dict[str, Any]:
        cid = (client_id or "").strip()[:80] or f"guest-client-{uuid.uuid4().hex[:12]}"
        saved_profiles = profile_service.list_profiles()

        async with self._lock:
            chosen: Optional[dict[str, Any]] = None
            is_new_to_roster = False

            if profile_id:
                pid = profile_id.strip()
                if self.host_profile_id and pid == self.host_profile_id and not is_host_unlocked:
                    if self.has_host_pin:
                        raise PermissionError(
                            "Unlock Host Mode with the Host PIN to sign in as the Host."
                        )
                    raise PermissionError(
                        "The Host profile is locked to the host device because no Host PIN is set."
                    )
                existing_roster = next((s for s in self.roster if s["id"] == pid), None)
                if existing_roster is not None:
                    chosen = copy.deepcopy(existing_roster)
                else:
                    saved = next((s for s in saved_profiles if s["id"] == pid), None)
                    if saved is not None:
                        chosen = sanitize_roster_profile({**saved, "isGuest": False})
                        if chosen:
                            self.roster.append(chosen)
                            is_new_to_roster = True

            if chosen is None:
                clean_name = (guest_name or "").strip()[:40]
                if not clean_name:
                    self._guest_counter += 1
                    clean_name = f"Guest {self._guest_counter}"

                existing_conn = self._connected_clients.get(cid)
                existing_guest = (
                    next(
                        (s for s in self.roster if s["id"] == existing_conn.singer_id and s.get("isGuest")),
                        None,
                    )
                    if existing_conn and existing_conn.singer_id
                    else None
                )

                vtype = voice_type if voice_type in VOCAL_PRESETS else "Uncalibrated"
                preset = VOCAL_PRESETS[vtype]
                color = _clean_accent(
                    accent_color,
                    PROFILE_COLOR_PRESETS[len(self.roster) % len(PROFILE_COLOR_PRESETS)],
                )

                if existing_guest is not None:
                    existing_guest["name"] = clean_name
                    existing_guest["initials"] = _initials(clean_name)
                    existing_guest["voiceType"] = preset["voiceType"]
                    existing_guest["minHz"] = preset["minHz"]
                    existing_guest["maxHz"] = preset["maxHz"]
                    existing_guest["minNote"] = preset["minNote"]
                    existing_guest["maxNote"] = preset["maxNote"]
                    existing_guest["tessituraMinHz"] = preset["tessituraMinHz"]
                    existing_guest["tessituraMaxHz"] = preset["tessituraMaxHz"]
                    existing_guest["accentColor"] = color
                    chosen = copy.deepcopy(existing_guest)
                else:
                    guest_id = f"guest-{uuid.uuid4().hex[:10]}"
                    chosen = {
                        "id": guest_id,
                        "name": clean_name,
                        "initials": _initials(clean_name),
                        "avatar": None,
                        "accentColor": color,
                        "voiceType": preset["voiceType"],
                        "voiceCharacter": "auto",
                        "minHz": preset["minHz"],
                        "maxHz": preset["maxHz"],
                        "minNote": preset["minNote"],
                        "maxNote": preset["maxNote"],
                        "tessituraMinHz": preset["tessituraMinHz"],
                        "tessituraMaxHz": preset["tessituraMaxHz"],
                        "isGuest": True,
                    }
                    self.roster.append(chosen)
                    is_new_to_roster = True

            conn = self._connected_clients.get(cid)
            if conn is not None:
                conn.singer_id = chosen["id"]
                conn.singer_name = chosen["name"]
                conn.last_seen = time.time()

            self._bump()
            self._emit_host_event("party_sync", self._party_sync_payload_unlocked())
            if is_new_to_roster:
                self._emit_host_event(
                    "remote_activity",
                    {
                        "kind": "guest_joined",
                        "actor_name": chosen["name"],
                        "singer": {
                            "name": chosen["name"],
                            "initials": chosen["initials"],
                            "accentColor": chosen["accentColor"],
                            "avatar": chosen["avatar"],
                        },
                        "message": f"{chosen['name']} joined Party Remote",
                    },
                )
            return {"client_id": cid, "singer": copy.deepcopy(chosen)}

    async def update_singer_vocal_range(
        self,
        *,
        singer_id: str,
        min_note: Optional[str],
        max_note: Optional[str],
        tessitura_min_note: Optional[str] = None,
        tessitura_max_note: Optional[str] = None,
        actor_name: Optional[str] = None,
        is_host_unlocked: bool = False,
    ) -> dict[str, Any]:
        """Manually update a singer's vocal range & comfort (tessitura) notes from remote."""
        sid = (singer_id or "").strip()
        if not sid:
            raise ValueError("Missing singer ID.")
        if self.host_profile_id and sid == self.host_profile_id and not is_host_unlocked:
            raise PermissionError("Unlock Host Mode with the Host PIN to edit the Host profile.")

        if not min_note or not max_note:
            raise ValueError("Both low and high vocal range notes are required.")
        min_m = note_to_midi(min_note)
        max_m = note_to_midi(max_note)
        if min_m is None or max_m is None or max_m <= min_m + 3:
            raise ValueError("High note must be at least 4 semitones above low note.")

        t_min_m = note_to_midi(tessitura_min_note) if tessitura_min_note else None
        t_max_m = note_to_midi(tessitura_max_note) if tessitura_max_note else None
        if t_min_m is None or t_max_m is None or t_max_m <= t_min_m:
            span = max_m - min_m
            t_min_m = min_m + max(1, round(span * 0.18))
            t_max_m = max_m - max(1, round(span * 0.18))
            if t_max_m <= t_min_m:
                t_min_m, t_max_m = min_m, max_m
        else:
            t_min_m = max(min_m, min(max_m - 1, t_min_m))
            t_max_m = max(t_min_m + 1, min(max_m, t_max_m))

        voice_type = classify_voice_type_from_midi(min_m, max_m, t_min_m, t_max_m)
        patch = {
            "voiceType": voice_type,
            "minNote": midi_to_note(min_m),
            "maxNote": midi_to_note(max_m),
            "minHz": midi_to_hz(min_m),
            "maxHz": midi_to_hz(max_m),
            "tessituraMinHz": midi_to_hz(t_min_m),
            "tessituraMaxHz": midi_to_hz(t_max_m),
        }

        saved_profiles = profile_service.list_profiles()
        saved_match = next((p for p in saved_profiles if p["id"] == sid), None)
        if saved_match is not None:
            profile_service.upsert_profile({**saved_match, **patch})

        async with self._lock:
            updated_profile: Optional[dict[str, Any]] = None
            for idx, entry in enumerate(self.roster):
                if entry["id"] == sid:
                    updated_profile = {**entry, **patch}
                    self.roster[idx] = updated_profile
                    break
            if updated_profile is None and saved_match is not None:
                updated_profile = sanitize_roster_profile({**saved_match, **patch, "isGuest": False})
                if updated_profile:
                    self.roster.append(updated_profile)

            if updated_profile is None:
                raise KeyError(f"Singer not found: {sid}")

            self._bump()
            self._emit_host_event("party_sync", self._party_sync_payload_unlocked())
            actor = (actor_name or updated_profile["name"]).strip()[:48]
            self._emit_host_event(
                "remote_activity",
                {
                    "kind": "range_updated",
                    "actor_name": actor,
                    "message": f"{updated_profile['name']} updated range ({patch['minNote']}–{patch['maxNote']})",
                },
            )
            return copy.deepcopy(updated_profile)

    async def update_singer_profile(
        self,
        *,
        singer_id: str,
        name: Optional[str] = None,
        accent_color: Optional[str] = None,
        avatar: Optional[str] = None,
        voice_character: Optional[str] = None,
        actor_name: Optional[str] = None,
        is_host_unlocked: bool = False,
    ) -> dict[str, Any]:
        """Update a singer's display name, accent color, avatar photo, and voice character."""
        sid = (singer_id or "").strip()
        if not sid:
            raise ValueError("Missing singer ID.")
        if self.host_profile_id and sid == self.host_profile_id and not is_host_unlocked:
            raise PermissionError("Unlock Host Mode with the Host PIN to edit the Host profile.")

        patch: dict[str, Any] = {}
        if name is not None:
            clean_name = name.strip()[:48]
            if not clean_name:
                raise ValueError("Singer name cannot be empty.")
            patch["name"] = clean_name
            patch["initials"] = _initials(clean_name)
        if accent_color is not None:
            patch["accentColor"] = _clean_accent(accent_color)
        if voice_character is not None:
            vc = voice_character.strip().lower()
            if vc not in ("auto", "male", "neutral", "female"):
                raise ValueError("Invalid voice character.")
            patch["voiceCharacter"] = vc
        if avatar is not None:
            clean_av = avatar.strip()
            if not clean_av:
                patch["avatar"] = None
            else:
                if not clean_av.startswith("data:image/"):
                    raise ValueError("Avatar must be a valid image data URL.")
                if len(clean_av) > 600_000:
                    raise ValueError("Avatar image is too large.")
                patch["avatar"] = clean_av

        saved_profiles = profile_service.list_profiles()
        saved_match = next((p for p in saved_profiles if p["id"] == sid), None)
        if saved_match is not None and patch:
            profile_service.upsert_profile({**saved_match, **patch})

        async with self._lock:
            updated_profile: Optional[dict[str, Any]] = None
            for idx, entry in enumerate(self.roster):
                if entry["id"] == sid:
                    updated_profile = {**entry, **patch}
                    self.roster[idx] = updated_profile
                    break
            if updated_profile is None and saved_match is not None:
                updated_profile = sanitize_roster_profile({**saved_match, **patch, "isGuest": False})
                if updated_profile:
                    self.roster.append(updated_profile)

            if updated_profile is None:
                raise KeyError(f"Singer not found: {sid}")

            for conn in self._connected_clients.values():
                if conn.singer_id == sid:
                    conn.singer_name = updated_profile["name"]

            self._bump()
            self._emit_host_event("party_sync", self._party_sync_payload_unlocked())
            actor = (actor_name or updated_profile["name"]).strip()[:48]
            self._emit_host_event(
                "remote_activity",
                {
                    "kind": "profile_updated",
                    "actor_name": actor,
                    "singer": {
                        "name": updated_profile["name"],
                        "initials": updated_profile["initials"],
                        "accentColor": updated_profile["accentColor"],
                        "avatar": updated_profile["avatar"],
                    },
                    "message": f"{updated_profile['name']} updated singer profile",
                },
            )
            return copy.deepcopy(updated_profile)

    async def promote_guest_to_profile(
        self,
        *,
        singer_id: str,
        actor_name: Optional[str] = None,
    ) -> dict[str, Any]:
        """Promote an active session guest into a permanent saved household profile (Host-only)."""
        sid = (singer_id or "").strip()
        if not sid:
            raise ValueError("Missing singer ID.")

        async with self._lock:
            idx = next((i for i, entry in enumerate(self.roster) if entry["id"] == sid), -1)
            if idx < 0:
                raise KeyError(f"Guest singer not found in active session: {sid}")
            target = dict(self.roster[idx])
            target["isGuest"] = False
            saved = profile_service.upsert_profile(target)
            sanitized = sanitize_roster_profile({**saved, "isGuest": False})
            if sanitized is None:
                raise ValueError("Could not promote guest profile.")
            self.roster[idx] = sanitized

            self._bump()
            self._emit_host_event("party_sync", self._party_sync_payload_unlocked())
            actor = (actor_name or "Host").strip()[:48]
            self._emit_host_event(
                "remote_activity",
                {
                    "kind": "profile_promoted",
                    "actor_name": actor,
                    "singer": {
                        "name": sanitized["name"],
                        "initials": sanitized["initials"],
                        "accentColor": sanitized["accentColor"],
                        "avatar": sanitized["avatar"],
                    },
                    "message": f"{actor} saved {sanitized['name']} as a household profile",
                },
            )
            return copy.deepcopy(sanitized)

    async def count_unplayed_guest_songs(
        self,
        karaoke_task_ids: list[str],
        *,
        client_id: Optional[str],
        singer_id: Optional[str],
    ) -> int:
        async with self._lock:
            now_id = self.now_playing.get("task_id")
            start_idx = 0
            if now_id and now_id in karaoke_task_ids:
                start_idx = karaoke_task_ids.index(now_id) + 1
            count = 0
            for tid in karaoke_task_ids[start_idx:]:
                assign = self.queue_assignments.get(tid)
                if not assign:
                    continue
                owner_cid = assign.get("requestedByClientId")
                if client_id and owner_cid == client_id:
                    count += 1
                elif not owner_cid and singer_id and assign.get("primarySingerId") == singer_id:
                    count += 1
            return count

    async def record_guest_queue_assignment(
        self,
        task_id: str,
        *,
        primary_singer_id: Optional[str],
        secondary_singer_id: Optional[str],
        client_id: str,
        actor_name: Optional[str],
        song_title: Optional[str] = None,
        cover_url: Optional[str] = None,
    ) -> None:
        async with self._lock:
            # Ensure both primary & secondary saved profiles exist in roster so host displays them immediately.
            saved_by_id = {p["id"]: p for p in profile_service.list_profiles()}
            roster_ids = {s["id"] for s in self.roster}
            for sid in (primary_singer_id, secondary_singer_id):
                if sid and sid not in roster_ids and sid in saved_by_id:
                    prof = sanitize_roster_profile({**saved_by_id[sid], "isGuest": False})
                    if prof:
                        self.roster.append(prof)
                        roster_ids.add(sid)

            sec = secondary_singer_id if secondary_singer_id != primary_singer_id else None
            self.queue_assignments[task_id] = {
                "primarySingerId": primary_singer_id,
                "secondarySingerId": sec,
                "prioritySingerId": None,
                "requestedByClientId": client_id,
                "requestedByName": actor_name,
            }
            roster_by_id = {s["id"]: s for s in self.roster}
            p_singer = roster_by_id.get(primary_singer_id or "")
            s_singer = roster_by_id.get(sec or "")
            singer_label = (
                f"{p_singer['name']} & {s_singer['name']}"
                if p_singer and s_singer
                else (p_singer["name"] if p_singer else (actor_name or "Guest"))
            )
            resolved_actor = self._resolve_actor_unlocked(actor_name, primary_singer_id, client_id, fallback=singer_label)
            self._bump()
            self._emit_host_event("party_sync", self._party_sync_payload_unlocked())
            if song_title:
                self._emit_host_event(
                    "remote_activity",
                    {
                        "kind": "song_queued",
                        "actor_name": resolved_actor,
                        "song_title": song_title,
                        "singer_label": singer_label,
                        "cover_url": cover_url,
                        "singer": (
                            {
                                "name": p_singer["name"],
                                "initials": p_singer["initials"],
                                "accentColor": p_singer["accentColor"],
                                "avatar": p_singer["avatar"],
                            }
                            if p_singer
                            else None
                        ),
                        "message": f"{resolved_actor} queued “{song_title}”",
                    },
                )

    async def reassign_queue_item(
        self,
        task_id: str,
        *,
        primary_singer_id: Optional[str],
        secondary_singer_id: Optional[str],
        priority_singer_id: Optional[str],
        actor_name: Optional[str] = None,
        song_title: Optional[str] = None,
    ) -> dict[str, Any]:
        async with self._lock:
            saved_by_id = {p["id"]: p for p in profile_service.list_profiles()}
            roster_ids = {s["id"] for s in self.roster}
            for sid in (primary_singer_id, secondary_singer_id):
                if sid and sid not in roster_ids and sid in saved_by_id:
                    prof = sanitize_roster_profile({**saved_by_id[sid], "isGuest": False})
                    if prof:
                        self.roster.append(prof)
                        roster_ids.add(sid)

            sec = secondary_singer_id if secondary_singer_id != primary_singer_id else None
            valid_prio = (
                priority_singer_id
                if priority_singer_id in (None, "original", primary_singer_id, sec)
                else None
            )
            prev = self.queue_assignments.get(task_id) or {}
            updated = {
                "primarySingerId": primary_singer_id,
                "secondarySingerId": sec,
                "prioritySingerId": valid_prio,
                "requestedByClientId": prev.get("requestedByClientId"),
                "requestedByName": prev.get("requestedByName"),
            }
            self.queue_assignments[task_id] = updated

            roster_by_id = {s["id"]: s for s in self.roster}
            p_singer = roster_by_id.get(primary_singer_id or "")
            s_singer = roster_by_id.get(sec or "")
            label = (
                f"{p_singer['name']} & {s_singer['name']}"
                if p_singer and s_singer
                else (p_singer["name"] if p_singer else "Anyone")
            )
            self._bump()
            self._emit_host_event("party_sync", self._party_sync_payload_unlocked())
            actor = self._resolve_actor_unlocked(actor_name, fallback="Host")
            title_part = f"“{song_title}”" if song_title else "song"
            self._emit_host_event(
                "remote_activity",
                {
                    "kind": "song_reassigned",
                    "actor_name": actor,
                    "message": f"{actor} assigned {title_part} to {label}",
                },
            )
            return copy.deepcopy(updated)

    async def check_guest_can_remove(
        self,
        task_id: str,
        karaoke_task_ids: list[str],
        *,
        client_id: str,
        singer_id: Optional[str] = None,
    ) -> tuple[bool, int, str]:
        async with self._lock:
            if task_id not in karaoke_task_ids:
                return False, 404, "Song is no longer in the queue."
            now_id = self.now_playing.get("task_id")
            if now_id and now_id in karaoke_task_ids:
                if karaoke_task_ids.index(task_id) < karaoke_task_ids.index(now_id):
                    return False, 409, "Cannot remove a song that has already played."

            perms = self.effective_permissions_for(client_id=client_id, singer_id=singer_id)
            if perms.get("queue_manage_all"):
                return True, 200, "ok"
            if not perms.get("queue_remove_own"):
                return False, 403, "Removing queued songs is disabled by the host."

            assign = self.queue_assignments.get(task_id) or {}
            owner_cid = assign.get("requestedByClientId")
            if owner_cid:
                if owner_cid != client_id:
                    return False, 403, "You can only remove songs that you queued."
                return True, 200, "ok"

            if singer_id and assign.get("primarySingerId") == singer_id:
                return True, 200, "ok"
            return False, 403, "You can only remove songs that you queued."

    def _resolve_actor_unlocked(
        self,
        actor_name: Optional[str] = None,
        singer_id: Optional[str] = None,
        client_id: Optional[str] = None,
        fallback: str = "Guest",
    ) -> str:
        clean = (actor_name or "").strip()
        if clean:
            return clean[:48]
        if singer_id:
            match = next((s for s in self.roster if s.get("id") == singer_id), None)
            if match and match.get("name"):
                return str(match["name"]).strip()[:48]
            saved = next((p for p in profile_service.list_profiles() if p.get("id") == singer_id), None)
            if saved and saved.get("name"):
                return str(saved["name"]).strip()[:48]
        if client_id:
            conn = self._connected_clients.get(client_id)
            if conn and conn.singer_name:
                return conn.singer_name.strip()[:48]
            if conn and conn.singer_id:
                match = next((s for s in self.roster if s.get("id") == conn.singer_id), None)
                if match and match.get("name"):
                    return str(match["name"]).strip()[:48]
        return fallback

    async def remove_queue_assignment(
        self,
        task_id: str,
        *,
        actor_name: Optional[str] = None,
        singer_id: Optional[str] = None,
        client_id: Optional[str] = None,
        song_title: Optional[str] = None,
    ) -> None:
        async with self._lock:
            self.queue_assignments.pop(task_id, None)
            self._bump()
            self._emit_host_event("party_sync", self._party_sync_payload_unlocked())
            if song_title:
                actor = self._resolve_actor_unlocked(actor_name, singer_id, client_id)
                self._emit_host_event(
                    "remote_activity",
                    {
                        "kind": "song_removed",
                        "actor_name": actor,
                        "message": f"{actor} removed “{song_title}” from queue",
                    },
                )

    async def notify_queue_reordered(
        self,
        *,
        actor_name: Optional[str] = None,
        singer_id: Optional[str] = None,
        client_id: Optional[str] = None,
        song_title: Optional[str] = None,
    ) -> None:
        async with self._lock:
            self._bump()
            actor = self._resolve_actor_unlocked(actor_name, singer_id, client_id, fallback="Host")
            msg = (
                f"{actor} moved “{song_title}” in queue"
                if song_title
                else f"{actor} reordered the queue"
            )
            self._emit_host_event(
                "remote_activity",
                {"kind": "queue_reordered", "actor_name": actor, "message": msg},
            )

    async def notify_metadata_updated(
        self,
        *,
        actor_name: Optional[str] = None,
        singer_id: Optional[str] = None,
        client_id: Optional[str] = None,
        song_title: str,
        cover_url: Optional[str] = None,
    ) -> None:
        async with self._lock:
            self._bump()
            actor = self._resolve_actor_unlocked(actor_name, singer_id, client_id, fallback="Host")
            self._emit_host_event(
                "remote_activity",
                {
                    "kind": "metadata_updated",
                    "actor_name": actor,
                    "song_title": song_title,
                    "cover_url": cover_url,
                    "message": f"{actor} updated metadata for “{song_title}”",
                },
            )

    async def compute_round_robin_if_enabled(self, karaoke_task_ids: list[str]) -> Optional[list[str]]:
        async with self._lock:
            if not self.round_robin_enabled:
                return None
            roster_ids = [s["id"] for s in self.roster]
            return compute_round_robin_order(
                karaoke_task_ids,
                self.now_playing.get("task_id"),
                roster_ids,
                self.queue_assignments,
            )

    async def dispatch_remote_command(
        self,
        *,
        action: str,
        client_id: str,
        singer_id: Optional[str] = None,
        actor_name: Optional[str] = None,
        payload: Optional[dict[str, Any]] = None,
    ) -> dict[str, Any]:
        async with self._lock:
            required_perm = COMMAND_PERMISSION_MAP.get(action)
            if not required_perm:
                raise ValueError(f"Unsupported remote action: {action}")
            effective = self.effective_permissions_for(client_id=client_id, singer_id=singer_id)
            if not effective.get(required_perm):
                raise PermissionError("You do not have permission for this control.")
            cmd = {
                "id": uuid.uuid4().hex[:12],
                "action": action,
                "payload": payload or {},
                "client_id": client_id,
                "actor_name": self._resolve_actor_unlocked(actor_name, singer_id, client_id),
                "ts_ms": int(time.time() * 1000),
            }
            self._emit_host_event("host_command", cmd)
            return cmd

    def _host_status_summary_unlocked(self) -> dict[str, Any]:
        return {
            "enabled": self.enabled,
            "port": self.port,
            "permission_mode": self.permission_mode,
            "permission_preset": self.permission_preset,
            "permissions": dict(self.permissions),
            "user_permissions": copy.deepcopy(self.user_permissions),
            "host_profile_id": self.host_profile_id,
            "has_host_pin": self.has_host_pin,
            "queue_limit_per_guest": self.queue_limit_per_guest,
            "selected_ip": self.selected_ip,
            "connected_guests": len(self._connected_clients),
            "revision": self.revision,
        }

    def _party_sync_payload_unlocked(self) -> dict[str, Any]:
        return {
            "roster": copy.deepcopy(self.roster),
            "active_singer_id": self.active_singer_id,
            "duet_singer_id": self.duet_singer_id,
            "queue_assignments": copy.deepcopy(self.queue_assignments),
            "round_robin_enabled": self.round_robin_enabled,
            "auto_adjust_key": self.auto_adjust_key,
            "revision": self.revision,
        }

    async def get_host_status(self, *, interfaces_info: dict[str, Any]) -> dict[str, Any]:
        async with self._lock:
            self._ensure_prefs_loaded()
            interfaces = interfaces_info.get("interfaces") or []
            recommended_ip = interfaces_info.get("recommended_ip")
            valid_ips = {i["ip"] for i in interfaces}
            effective_ip = (
                self.selected_ip
                if self.selected_ip and (self.selected_ip in valid_ips or not valid_ips)
                else recommended_ip
            )
            url = (
                f"http://{effective_ip}:{self.port}/remote?t={self.token}"
                if self.enabled and effective_ip and self.port and self.token
                else None
            )
            return {
                "enabled": self.enabled,
                "port": self.port,
                "token": self.token if self.enabled else None,
                "url": url,
                "selected_ip": effective_ip,
                "recommended_ip": recommended_ip,
                "interfaces": interfaces,
                "permission_mode": self.permission_mode,
                "permission_preset": self.permission_preset,
                "permissions": dict(self.permissions),
                "user_permissions": copy.deepcopy(self.user_permissions),
                "host_profile_id": self.host_profile_id,
                "has_host_pin": self.has_host_pin,
                "queue_limit_per_guest": self.queue_limit_per_guest,
                "connected_guests": len(self._connected_clients),
                "revision": self.revision,
            }

    async def get_state_snapshot_for_guest(
        self,
        *,
        karaoke_queue: list[dict[str, Any]],
        client_id: Optional[str] = None,
        singer_id: Optional[str] = None,
        cover_rewriter: Any = None,
    ) -> dict[str, Any]:
        saved_profiles = profile_service.list_profiles()
        async with self._lock:
            self._ensure_prefs_loaded()
            roster_by_id = {s["id"]: s for s in self.roster}
            now_id = self.now_playing.get("task_id")
            task_ids = [item.get("task_id", "") for item in karaoke_queue]
            now_index = task_ids.index(now_id) if (now_id and now_id in task_ids) else -1

            host_unlocked = self.is_client_host_unlocked(client_id)
            effective_perms = self.effective_permissions_for(
                client_id=client_id,
                singer_id=singer_id,
            )

            guest_queue: list[dict[str, Any]] = []
            for idx, item in enumerate(karaoke_queue):
                tid = item.get("task_id", "")
                assign = self.queue_assignments.get(tid) or {}
                p_id = assign.get("primarySingerId")
                s_id = assign.get("secondarySingerId")
                p_singer = roster_by_id.get(p_id) if p_id else None
                s_singer = roster_by_id.get(s_id) if s_id else None

                owner_cid = assign.get("requestedByClientId")
                is_already_played = now_index >= 0 and idx < now_index
                is_played_or_playing = now_index >= 0 and idx <= now_index
                is_mine = bool(
                    (client_id and owner_cid == client_id)
                    or (not owner_cid and singer_id and p_id == singer_id)
                )
                can_remove = not is_already_played and (
                    bool(effective_perms.get("queue_manage_all"))
                    or (bool(effective_perms.get("queue_remove_own")) and is_mine)
                )
                can_reorder = (not (now_id and tid == now_id)) and bool(
                    effective_perms.get("queue_manage_all")
                )
                can_reassign = bool(effective_perms.get("queue_reassign"))

                raw_cover = item.get("cover_url")
                safe_cover = cover_rewriter(raw_cover, 128) if callable(cover_rewriter) else None

                guest_queue.append(
                    {
                        "task_id": tid,
                        "position": idx + 1,
                        "title": item.get("raw_title") or item.get("title") or "",
                        "artist": item.get("raw_artist") or item.get("artist") or "",
                        "album": item.get("raw_album") or item.get("album") or "",
                        "duration_seconds": item.get("duration_seconds"),
                        "is_duet": bool(item.get("is_duet")),
                        "is_now_playing": bool(now_id and tid == now_id),
                        "cover_url": safe_cover,
                        "primary_singer": (
                            {
                                "id": p_singer["id"],
                                "name": p_singer["name"],
                                "initials": p_singer["initials"],
                                "accentColor": p_singer["accentColor"],
                                "avatar": p_singer["avatar"],
                                "isGuest": p_singer["isGuest"],
                            }
                            if p_singer
                            else None
                        ),
                        "secondary_singer": (
                            {
                                "id": s_singer["id"],
                                "name": s_singer["name"],
                                "initials": s_singer["initials"],
                                "accentColor": s_singer["accentColor"],
                                "avatar": s_singer["avatar"],
                                "isGuest": s_singer["isGuest"],
                            }
                            if s_singer
                            else None
                        ),
                        "priority_singer_id": assign.get("prioritySingerId"),
                        "requested_by_name": assign.get("requestedByName"),
                        "can_remove": can_remove,
                        "can_reorder": can_reorder,
                        "can_reassign": can_reassign,
                    }
                )

            now_playing = copy.deepcopy(self.now_playing)
            if callable(cover_rewriter):
                now_playing["cover_url"] = cover_rewriter(now_playing.get("cover_url"), 384)
            else:
                now_playing["cover_url"] = None

            active_recap = copy.deepcopy(self.active_recap) if self.active_recap else None
            if active_recap is not None:
                if callable(cover_rewriter):
                    active_recap["cover_url"] = cover_rewriter(active_recap.get("cover_url"), 128)
                else:
                    active_recap["cover_url"] = None

            payload: dict[str, Any] = {
                "revision": self.revision,
                "permission_mode": self.permission_mode,
                "permission_preset": self.permission_preset,
                "effective_permissions": effective_perms,
                "host_profile_id": self.host_profile_id,
                "has_host_pin": self.has_host_pin,
                "host_unlocked": host_unlocked,
                "queue_limit_per_guest": self.queue_limit_per_guest,
                "round_robin_enabled": self.round_robin_enabled,
                "auto_adjust_key": self.auto_adjust_key,
                "connected_guests": len(self._connected_clients),
                "saved_profiles": saved_profiles,
                "roster": copy.deepcopy(self.roster),
                "now_playing": now_playing,
                "active_recap": active_recap,
                "queue": guest_queue,
            }
            # Only expose admin permission configuration to PIN-unlocked Host phones.
            if host_unlocked:
                payload["admin_config"] = {
                    "permission_preset": self.permission_preset,
                    "permissions": dict(self.permissions),
                    "user_permissions": copy.deepcopy(self.user_permissions),
                    "queue_limit_per_guest": self.queue_limit_per_guest,
                }
            return payload


party_hub = PartyStateHub()
