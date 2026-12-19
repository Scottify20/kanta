import copy
import json
import sys
import threading
from pathlib import Path
from typing import Any

from app.services.core import storage
from app.services.core.fsutil import atomic_write_json
from app.services.core.hardware import (
    INFERENCE_DEVICES,
    batch_analysis_budget,
    default_inference_device,
    device_availability,
    device_capabilities,
    system_resources,
    warm_up_devices,
)
from app.services.config.model_registry import (
    BS_ROFORMER_1296_MODEL,
    BS_ROFORMER_MODEL,
    DEFAULT_KARAOKE_MODEL,
    DEFAULT_VOCAL_MODEL,
    DEMUCS_4S_MODEL,
    DEMUCS_6S_MODEL,
    DUAL_ONNX_MODEL,
    KARAOKE_BECRUILY_MODEL,
    KARAOKE_GABOX_MODEL,
    KARAOKE_GABOX_V2_MODEL,
    KARAOKE_MDX_MODEL,
    KARAOKE_MODEL_CATALOG,
    KARAOKE_ROFORMER_MODEL,
    KIM_VOCAL_2_MODEL,
    MDX23C_HQ_MODEL,
    MDX_HQ3_MODEL,
    MDX_HQ4_MODEL,
    MDX_VOC_FT_MODEL,
    MEL_ROFORMER_KIM_MODEL,
    MEL_ROFORMER_MODEL,
    VOCAL_MODEL_CATALOG,
    list_all_models as _list_all_models,
    list_karaoke_models as _list_karaoke_models,
    list_separation_qualities as _list_separation_qualities,
    list_vocal_models as _list_vocal_models,
    resolve_demucs_model as _resolve_demucs_model,
    resolve_karaoke_split_model as _resolve_karaoke_split_model,
    resolve_primary_separation as _resolve_primary_separation,
    resolve_vocal_model as _resolve_vocal_model,
)
from app.services.core.paths import BACKEND_DIR, DATA_DIR

DEFAULT_OUTPUT_DIR = DATA_DIR / "separated"
DEFAULT_MIDI_LIBRARY_DIR = DATA_DIR / "midi_library"
DEFAULT_MODEL_DIR = DATA_DIR / "models"
SETTINGS_FILE = DATA_DIR / "settings.json"
MIDI_ROOT_INDEX = -1

OUTPUT_MODES = ("basic", "karaoke", "full")
OUTPUT_QUALITIES = ("high", "opus_high", "opus_compact", "standard", "low")
SEPARATION_QUALITIES = ("fast", "balanced", "studio")
VOCAL_TIMBRE_MODES = ("match", "original", "deeper", "brighter", "custom")

_FALLBACK_DEFAULTS: dict[str, Any] = {
    "output_dir": None,
    "output_dirs": [],
    "default_output_dir": None,
    "midi_library_dir": None,
    "model_dir": None,
    "output_mode": "karaoke",
    "output_quality": "opus_high",
    "separation_quality": "balanced",
    "vocal_model": DEFAULT_VOCAL_MODEL,
    "karaoke_model": DEFAULT_KARAOKE_MODEL,
    "inference_device": None,
    "analysis_karaoke_split": True,
    "developer_mode": False,
    "keep_original": True,
    "artist_delimiters": ["&", ",", ";", "/", "+", "feat.", "ft."],
    "genre_delimiters": [",", ";", "/", "|"],
    "protected_names": [],
    "lyrics_auto_fetch": False,
    "lyrics_providers": {},
    "lyrics_provider_order": [],
    "ui": {
        "ui_scale": 1.0,
        "reduced_glass": False,
        "shortcuts": {},
        "lyrics_color_mode": "white",
        "lyrics_custom_colors": ["#ff89a8", "#83baff"],
        "lyrics_color_strategy": "prominent",
        "lyrics_accent_count": 2,
        "lyrics_scale": 1.0,
        "mini_lyrics_scale": 1.0,
        "lyrics_display_mode": "transliteration",
        "pitch_guide_mode": "ribbon",
        "scoring_enabled": False,
        "scoring_difficulty": "casual",
        "scoring_strict_unison": False,
        "scoring_recap_auto_dismiss_sec": 9,
        "google_transliteration_enabled": True,
        "auto_adjust_key": True,
        "round_robin_enabled": False,
        "replaygain_enabled": True,
        "replaygain_mode": "track",
        "volume_boost_db": 0,
        "vocal_pocket_depth": 0,
        "vocal_pocket_dynamic": True,
        "vocal_timbre_mode": "match",
        "vocal_formant_semitones": 0,
        "midi_auto_level_enabled": True,
        "midi_gain_trim_db": 0,
        "midi_reverb_gain": 1.0,
        "midi_chorus_gain": 1.0,
        "auto_reflow_midi_lyrics": True,
        "auto_fetch_missing_metadata": True,
        "announcement_enabled": True,
        "announcement_duration_ms": 5000,
        "announcement_intro_mode": "smart",
        "announcement_intro_threshold_sec": 10,
        "announcement_show_singers": True,
        "up_next_lead_seconds": 18,
        "toast_enabled": True,
        "toast_playback_toggles": True,
        "toast_queue_catalog": True,
        "toast_host_party": True,
        "toast_party_remote": True,
        "toast_remote_playback": True,
        "toast_remote_queue": True,
        "toast_remote_mix": True,
        "toast_remote_party": True,
        "toast_errors": True,
        "toast_duration": "normal",
        "toast_position": "top",
        "party_remote_permission_mode": "full",
        "party_remote_permission_preset": "basic",
        "party_remote_permissions": {},
        "party_remote_user_permissions": {},
        "party_remote_host_profile_id": "",
        "party_remote_queue_limit": 0,
        "party_remote_ip": "",
    },
}

_cache_lock = threading.RLock()
_defaults_cache: dict[str, Any] = {"sig": None, "data": None}
_cache: dict[str, Any] = {"sig": None, "data": {}, "derived": {}}


def _default_settings_file() -> Path:
    candidates = [
        Path(__file__).resolve().parents[2] / "default_settings.json",
        BACKEND_DIR / "app" / "default_settings.json",
        BACKEND_DIR / "default_settings.json",
    ]
    bundle = getattr(sys, "_MEIPASS", None)
    if bundle:
        candidates.append(Path(bundle) / "app" / "default_settings.json")
        candidates.append(Path(bundle) / "default_settings.json")
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return candidates[0]


def _deep_merge(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    merged = copy.deepcopy(base)
    for key, value in override.items():
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key] = _deep_merge(merged[key], value)
        else:
            merged[key] = copy.deepcopy(value)
    return merged


def get_default_settings() -> dict[str, Any]:
    path = _default_settings_file()
    try:
        stat = path.stat()
        sig = (str(path), stat.st_mtime_ns, stat.st_size)
    except OSError:
        sig = None

    with _cache_lock:
        if _defaults_cache["data"] is not None and _defaults_cache["sig"] == sig:
            return copy.deepcopy(_defaults_cache["data"])

    loaded: dict[str, Any] = {}
    if sig is not None:
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                loaded = raw
        except (OSError, json.JSONDecodeError):
            loaded = {}

    merged = _deep_merge(_FALLBACK_DEFAULTS, loaded)
    with _cache_lock:
        _defaults_cache["sig"] = sig
        _defaults_cache["data"] = merged
    return copy.deepcopy(merged)


DEFAULT_ARTIST_DELIMITERS: list[str] = list(get_default_settings()["artist_delimiters"])
DEFAULT_GENRE_DELIMITERS: list[str] = list(get_default_settings()["genre_delimiters"])
DEFAULT_PROTECTED_NAMES: list[str] = list(get_default_settings().get("protected_names") or [])


def get_ui_defaults() -> dict[str, Any]:
    defaults = get_default_settings().get("ui")
    return dict(defaults) if isinstance(defaults, dict) else copy.deepcopy(_FALLBACK_DEFAULTS["ui"])


def get_ui_settings() -> dict[str, Any]:
    ui = _read_settings().get("ui")
    return copy.deepcopy(ui) if isinstance(ui, dict) else get_ui_defaults()


def get_auto_reflow_midi_lyrics() -> bool:
    return get_ui_settings().get("auto_reflow_midi_lyrics") is not False


def get_auto_fetch_missing_metadata() -> bool:
    return get_ui_settings().get("auto_fetch_missing_metadata") is not False


def sanitize_ui_patch(patch: dict[str, Any]) -> dict[str, Any]:
    cleaned: dict[str, Any] = {}
    if "ui_scale" in patch and isinstance(patch["ui_scale"], (int, float)):
        clamped_scale = max(0.8, min(2.0, float(patch["ui_scale"])))
        cleaned["ui_scale"] = round(clamped_scale * 20.0) / 20.0
    if "shortcuts" in patch and isinstance(patch["shortcuts"], dict):
        safe_shortcuts: dict[str, str] = {}
        for k, v in list(patch["shortcuts"].items())[:64]:
            if (
                isinstance(k, str)
                and 1 <= len(k.strip()) <= 64
                and isinstance(v, str)
                and len(v.strip()) <= 64
            ):
                safe_shortcuts[k.strip()] = v.strip()
        cleaned["shortcuts"] = safe_shortcuts
    if "lyrics_color_mode" in patch and patch["lyrics_color_mode"] in ("white", "automatic", "custom", "singer"):
        cleaned["lyrics_color_mode"] = patch["lyrics_color_mode"]
    if (
        "lyrics_custom_colors" in patch
        and isinstance(patch["lyrics_custom_colors"], list)
        and len(patch["lyrics_custom_colors"]) == 2
        and all(isinstance(c, str) and len(c) == 7 and c.startswith("#") for c in patch["lyrics_custom_colors"])
    ):
        cleaned["lyrics_custom_colors"] = list(patch["lyrics_custom_colors"])
    if "lyrics_color_strategy" in patch and patch["lyrics_color_strategy"] in ("prominent", "focal", "vibrant"):
        cleaned["lyrics_color_strategy"] = patch["lyrics_color_strategy"]
    if "lyrics_accent_count" in patch and isinstance(patch["lyrics_accent_count"], (int, float)):
        count = int(round(float(patch["lyrics_accent_count"])))
        if count in (2, 3, 4):
            cleaned["lyrics_accent_count"] = count
    if "lyrics_scale" in patch and isinstance(patch["lyrics_scale"], (int, float)):
        cleaned["lyrics_scale"] = round(max(0.6, min(2.0, float(patch["lyrics_scale"]))), 2)
    if "mini_lyrics_scale" in patch and isinstance(patch["mini_lyrics_scale"], (int, float)):
        cleaned["mini_lyrics_scale"] = round(max(0.6, min(2.0, float(patch["mini_lyrics_scale"]))), 2)
    if "lyrics_display_mode" in patch and patch["lyrics_display_mode"] in ("original", "transliteration"):
        cleaned["lyrics_display_mode"] = patch["lyrics_display_mode"]
    if "pitch_guide_mode" in patch and patch["pitch_guide_mode"] in ("off", "ribbon", "dot", "practice"):
        cleaned["pitch_guide_mode"] = patch["pitch_guide_mode"]
    if "scoring_difficulty" in patch and patch["scoring_difficulty"] in ("casual", "standard", "studio"):
        cleaned["scoring_difficulty"] = patch["scoring_difficulty"]
    if "scoring_recap_auto_dismiss_sec" in patch and isinstance(patch["scoring_recap_auto_dismiss_sec"], (int, float)):
        cleaned["scoring_recap_auto_dismiss_sec"] = int(max(0, min(15, round(float(patch["scoring_recap_auto_dismiss_sec"])))))
    for bool_key in (
        "reduced_glass",
        "scoring_enabled",
        "scoring_strict_unison",
        "google_transliteration_enabled",
        "auto_adjust_key",
        "round_robin_enabled",
        "replaygain_enabled",
        "vocal_pocket_dynamic",
        "midi_auto_level_enabled",
        "auto_reflow_midi_lyrics",
        "auto_fetch_missing_metadata",
        "announcement_enabled",
        "announcement_show_singers",
        "toast_enabled",
        "toast_playback_toggles",
        "toast_queue_catalog",
        "toast_host_party",
        "toast_party_remote",
        "toast_remote_playback",
        "toast_remote_queue",
        "toast_remote_mix",
        "toast_remote_party",
        "toast_errors",
    ):
        if bool_key in patch and isinstance(patch[bool_key], bool):
            cleaned[bool_key] = patch[bool_key]
    if "replaygain_mode" in patch and patch["replaygain_mode"] in ("track", "album"):
        cleaned["replaygain_mode"] = patch["replaygain_mode"]
    if "volume_boost_db" in patch and isinstance(patch["volume_boost_db"], (int, float)):
        cleaned["volume_boost_db"] = round(max(0.0, min(6.0, float(patch["volume_boost_db"]))), 1)
    if "vocal_pocket_depth" in patch and isinstance(patch["vocal_pocket_depth"], (int, float)):
        cleaned["vocal_pocket_depth"] = round(max(0.0, min(1.0, float(patch["vocal_pocket_depth"]))), 2)
    if "vocal_timbre_mode" in patch and patch["vocal_timbre_mode"] in VOCAL_TIMBRE_MODES:
        cleaned["vocal_timbre_mode"] = patch["vocal_timbre_mode"]
    if "vocal_formant_semitones" in patch and isinstance(patch["vocal_formant_semitones"], (int, float)):
        clamped_formant = max(-4.0, min(4.0, float(patch["vocal_formant_semitones"])))
        cleaned["vocal_formant_semitones"] = round(clamped_formant * 2.0) / 2.0
    if "midi_gain_trim_db" in patch and isinstance(patch["midi_gain_trim_db"], (int, float)):
        clamped_trim = max(-6.0, min(6.0, float(patch["midi_gain_trim_db"])))
        cleaned["midi_gain_trim_db"] = round(clamped_trim * 2.0) / 2.0
    if "midi_reverb_gain" in patch and isinstance(patch["midi_reverb_gain"], (int, float)):
        cleaned["midi_reverb_gain"] = round(max(0.0, min(2.0, float(patch["midi_reverb_gain"]))), 2)
    if "midi_chorus_gain" in patch and isinstance(patch["midi_chorus_gain"], (int, float)):
        cleaned["midi_chorus_gain"] = round(max(0.0, min(2.0, float(patch["midi_chorus_gain"]))), 2)
    if "announcement_duration_ms" in patch and isinstance(patch["announcement_duration_ms"], (int, float)):
        cleaned["announcement_duration_ms"] = int(max(1500, min(12000, round(float(patch["announcement_duration_ms"])))))
    if "announcement_intro_mode" in patch and patch["announcement_intro_mode"] in ("smart", "immediate", "wait"):
        cleaned["announcement_intro_mode"] = patch["announcement_intro_mode"]
    if "announcement_intro_threshold_sec" in patch and isinstance(patch["announcement_intro_threshold_sec"], (int, float)):
        cleaned["announcement_intro_threshold_sec"] = int(max(3, min(30, round(float(patch["announcement_intro_threshold_sec"])))))
    if "up_next_lead_seconds" in patch and isinstance(patch["up_next_lead_seconds"], (int, float)):
        cleaned["up_next_lead_seconds"] = int(max(0, min(45, round(float(patch["up_next_lead_seconds"])))))
    if "toast_duration" in patch and patch["toast_duration"] in ("short", "normal", "long"):
        cleaned["toast_duration"] = patch["toast_duration"]
    if "toast_position" in patch and patch["toast_position"] in ("top", "bottom"):
        cleaned["toast_position"] = patch["toast_position"]
    if "party_remote_permission_mode" in patch and patch["party_remote_permission_mode"] in ("queue_only", "full"):
        cleaned["party_remote_permission_mode"] = patch["party_remote_permission_mode"]
    if "party_remote_permission_preset" in patch and patch["party_remote_permission_preset"] in (
        "queue_only",
        "basic",
        "full",
        "co_host",
        "custom",
    ):
        cleaned["party_remote_permission_preset"] = patch["party_remote_permission_preset"]
    if "party_remote_permissions" in patch and isinstance(patch["party_remote_permissions"], dict):
        cleaned["party_remote_permissions"] = {
            str(k): bool(v)
            for k, v in list(patch["party_remote_permissions"].items())[:40]
            if isinstance(k, str) and isinstance(v, bool)
        }
    if "party_remote_user_permissions" in patch and isinstance(patch["party_remote_user_permissions"], dict):
        cleaned["party_remote_user_permissions"] = copy.deepcopy(patch["party_remote_user_permissions"])
    if "party_remote_host_profile_id" in patch and isinstance(patch["party_remote_host_profile_id"], str):
        cleaned["party_remote_host_profile_id"] = patch["party_remote_host_profile_id"].strip()[:120]
    if "party_remote_queue_limit" in patch and isinstance(patch["party_remote_queue_limit"], (int, float)):
        cleaned["party_remote_queue_limit"] = int(max(0, min(10, round(float(patch["party_remote_queue_limit"])))))
    if "party_remote_ip" in patch and isinstance(patch["party_remote_ip"], str):
        cleaned["party_remote_ip"] = patch["party_remote_ip"].strip()[:64]
    return cleaned


def get_party_remote_pin_record() -> tuple[str, str]:
    """Read the salted PBKDF2 Host PIN record stored privately outside UI defaults."""
    raw = _read_user_settings().get("party_remote_pin")
    if isinstance(raw, dict):
        h = raw.get("hash")
        s = raw.get("salt")
        if isinstance(h, str) and isinstance(s, str) and h and s:
            return h, s
    return "", ""


def set_party_remote_pin_record(pin_hash: str, pin_salt: str) -> None:
    """Persist or clear the salted PBKDF2 Host PIN record in settings.json."""
    settings = dict(_read_user_settings())
    if pin_hash and pin_salt:
        settings["party_remote_pin"] = {"hash": pin_hash, "salt": pin_salt}
    else:
        settings.pop("party_remote_pin", None)
    _write_settings(settings)


def update_ui_settings(patch: dict[str, Any]) -> dict[str, Any]:
    cleaned = sanitize_ui_patch(patch)
    if not cleaned:
        return get_ui_settings()
    settings = dict(_read_user_settings())
    current_ui = settings.get("ui")
    merged_ui = dict(current_ui) if isinstance(current_ui, dict) else {}
    merged_ui.update(cleaned)
    settings["ui"] = merged_ui
    _write_settings(settings)
    return get_ui_settings()


def suggested_output_dir() -> Path:
    return Path.home() / "Music" / "Kanta"


def is_output_configured() -> bool:
    settings = _read_user_settings()
    return bool(settings.get("default_output_dir") or settings.get("output_dir"))


def get_output_dir() -> Path:
    return get_default_output_dir()


def _derived(key: str, factory):
    settings = _read_settings()
    with _cache_lock:
        derived = _cache["derived"]
        if key not in derived:
            derived[key] = factory(settings)
        return derived[key]


def get_default_output_dir() -> Path:
    def build(settings: dict[str, Any]) -> Path:
        configured_path = settings.get("default_output_dir") or settings.get("output_dir")
        output_dir = Path(configured_path).expanduser() if configured_path else DEFAULT_OUTPUT_DIR
        return output_dir.resolve()

    output_dir = _derived("default_dir", build)
    if not storage.is_available(output_dir) and storage.is_available(output_dir.parent):
        try:
            output_dir.mkdir(exist_ok=True)
        except OSError:
            pass
    return output_dir


def get_output_dirs() -> list[Path]:
    def build(settings: dict[str, Any]) -> list[Path]:
        configured_dirs = settings.get("output_dirs")
        paths = configured_dirs if isinstance(configured_dirs, list) else []
        if not paths and settings.get("output_dir"):
            paths = [settings["output_dir"]]
        normalized: list[Path] = []
        for path in paths:
            if isinstance(path, str) and path.strip():
                resolved = Path(path).expanduser().resolve()
                if resolved not in normalized:
                    normalized.append(resolved)
        return normalized

    normalized = _derived("extra_dirs", build)
    default_dir = get_default_output_dir()
    return [default_dir, *(path for path in normalized if path != default_dir)]


def get_midi_library_dir() -> Path:
    """Dedicated folder for standalone MIDI/KAR songs that do not have matching studio audio yet."""
    def build(settings: dict[str, Any]) -> Path:
        configured_path = settings.get("midi_library_dir")
        midi_dir = (
            Path(configured_path).expanduser()
            if isinstance(configured_path, str) and configured_path.strip()
            else DEFAULT_MIDI_LIBRARY_DIR
        )
        return midi_dir.resolve()

    midi_dir = _derived("midi_library_dir", build)
    if not storage.is_available(midi_dir) and storage.is_available(midi_dir.parent):
        try:
            midi_dir.mkdir(exist_ok=True)
        except OSError:
            pass
    return midi_dir


def get_model_dir() -> Path:
    def build(settings: dict[str, Any]) -> Path:
        configured_path = settings.get("model_dir")
        model_dir = Path(configured_path).expanduser() if configured_path else DEFAULT_MODEL_DIR
        return model_dir.resolve()

    return _derived("model_dir", build)


def get_settings_version() -> int:
    _read_settings()
    with _cache_lock:
        return _cache["version"] if "version" in _cache else 0


def get_output_mode() -> str:
    value = _read_settings().get("output_mode")
    return value if value in OUTPUT_MODES else "basic"


def get_output_quality() -> str:
    value = _read_settings().get("output_quality")
    return value if value in OUTPUT_QUALITIES else "opus_high"


def get_separation_quality() -> str:
    value = _read_settings().get("separation_quality")
    return value if value in SEPARATION_QUALITIES else "balanced"


def get_analysis_karaoke_split() -> bool:
    return _read_settings().get("analysis_karaoke_split") is not False


def get_vocal_model() -> str:
    value = _read_settings().get("vocal_model")
    if isinstance(value, str) and value.strip() and "/" not in value and "\\" not in value:
        return value.strip()
    return DEFAULT_VOCAL_MODEL


def get_karaoke_model() -> str:
    value = _read_settings().get("karaoke_model")
    if isinstance(value, str) and value.strip() and "/" not in value and "\\" not in value:
        return value.strip()
    return DEFAULT_KARAOKE_MODEL


def get_inference_device() -> str:
    value = _read_settings().get("inference_device")
    return value if value in INFERENCE_DEVICES else default_inference_device()


def resolve_primary_separation(
    device: str | None = None,
    separation_quality: str | None = None,
) -> dict[str, Any]:
    return _resolve_primary_separation(
        device or get_inference_device(),
        separation_quality or get_separation_quality(),
        get_vocal_model(),
    )


def resolve_vocal_model(
    device: str | None = None,
    separation_quality: str | None = None,
) -> str:
    return _resolve_vocal_model(
        device or get_inference_device(),
        separation_quality or get_separation_quality(),
        get_vocal_model(),
    )


def resolve_karaoke_split_model(
    device: str | None = None,
    separation_quality: str | None = None,
) -> str:
    return _resolve_karaoke_split_model(
        device or get_inference_device(),
        separation_quality or get_separation_quality(),
        get_karaoke_model(),
    )


def resolve_demucs_model(separation_quality: str | None = None) -> str:
    return _resolve_demucs_model(separation_quality or get_separation_quality())


def list_separation_qualities(device: str | None = None) -> list[dict[str, Any]]:
    active_device = device if device in INFERENCE_DEVICES else get_inference_device()
    return _list_separation_qualities(active_device)


def list_vocal_models(
    device: str | None = None,
    separation_quality: str | None = None,
) -> list[dict[str, Any]]:
    active_device = device if device in INFERENCE_DEVICES else get_inference_device()
    quality = separation_quality if separation_quality in SEPARATION_QUALITIES else get_separation_quality()
    return _list_vocal_models(get_model_dir(), active_device, quality)


def list_karaoke_models(
    device: str | None = None,
    separation_quality: str | None = None,
) -> list[dict[str, Any]]:
    active_device = device if device in INFERENCE_DEVICES else get_inference_device()
    quality = separation_quality if separation_quality in SEPARATION_QUALITIES else get_separation_quality()
    return _list_karaoke_models(get_model_dir(), active_device, quality)


def list_all_models() -> dict[str, Any]:
    return _list_all_models(
        get_model_dir(),
        get_inference_device(),
        get_separation_quality(),
        get_vocal_model(),
        get_karaoke_model(),
    )


def get_keep_original() -> bool:
    return _read_settings().get("keep_original") is not False


def _metadata_delimiters(key: str, default: list[str]) -> list[str]:
    value = _read_settings().get(key)
    if isinstance(value, list):
        return list(dict.fromkeys(item.strip() for item in value if isinstance(item, str) and item.strip()))
    if isinstance(value, str):
        if "\n" in value:
            return list(dict.fromkeys(item.strip() for item in value.splitlines() if item.strip()))
        return list(dict.fromkeys(value))
    return default.copy()


def _dedupe_ci_strings(values: list[str]) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for item in values:
        cleaned = item.strip()
        if not cleaned:
            continue
        k = cleaned.casefold()
        if k in seen:
            continue
        seen.add(k)
        out.append(cleaned)
    return out


def get_artist_delimiters() -> list[str]:
    default = get_default_settings().get("artist_delimiters", DEFAULT_ARTIST_DELIMITERS)
    return _metadata_delimiters("artist_delimiters", list(default))


def get_genre_delimiters() -> list[str]:
    default = get_default_settings().get("genre_delimiters", DEFAULT_GENRE_DELIMITERS)
    return _metadata_delimiters("genre_delimiters", list(default))


def get_protected_names() -> list[str]:
    value = _read_settings().get("protected_names")
    if isinstance(value, list):
        return _dedupe_ci_strings([item for item in value if isinstance(item, str)])
    return list(DEFAULT_PROTECTED_NAMES)


def audio_extension(quality: str | None = None) -> str:
    resolved = quality or get_output_quality()
    if resolved == "high":
        return ".flac"
    if resolved in ("opus_high", "opus_compact"):
        return ".opus"
    return ".mp3"


def get_lyrics_providers() -> dict[str, bool]:
    from app.services.lyrics.providers import PROVIDER_IDS

    stored = _read_settings().get("lyrics_providers")
    stored = stored if isinstance(stored, dict) else {}
    return {pid: stored.get(pid) is not False for pid in PROVIDER_IDS}


def get_lyrics_provider_order() -> list[str]:
    from app.services.lyrics.providers import PROVIDER_IDS

    stored = _read_settings().get("lyrics_provider_order")
    order = [pid for pid in stored if pid in PROVIDER_IDS] if isinstance(stored, list) else []
    order = list(dict.fromkeys(order))
    for index, pid in enumerate(PROVIDER_IDS):
        if pid not in order:
            order.insert(min(index, len(order)), pid)
    return order


def get_lyrics_provider_keys() -> dict[str, dict[str, str]]:
    stored = _read_user_settings().get("lyrics_provider_keys")
    return stored if isinstance(stored, dict) else {}


def get_google_translate_api_key() -> str | None:
    value = _read_user_settings().get("google_translate_api_key")
    return value.strip() if isinstance(value, str) and value.strip() else None


def update_google_translate_api_key(api_key: str | None) -> bool:
    settings = dict(_read_user_settings())
    value = api_key.strip() if api_key else ""
    if value:
        settings["google_translate_api_key"] = value
    else:
        settings.pop("google_translate_api_key", None)
    _write_settings(settings)
    return bool(value)


def get_lyrics_auto_fetch() -> bool:
    return _read_settings().get("lyrics_auto_fetch") is not False


def update_lyrics_settings(
    providers: dict[str, bool] | None = None,
    auto_fetch: bool | None = None,
    order: list[str] | None = None,
    keys: dict[str, dict[str, str]] | None = None,
) -> dict[str, Any]:
    from app.services.lyrics.providers import PROVIDER_IDS, PROVIDERS_BY_ID

    unknown = [
        pid
        for pid in [*(providers or {}), *(order or []), *(keys or {})]
        if pid not in PROVIDER_IDS
    ]
    if unknown:
        raise ValueError(f"Unknown lyrics provider: {', '.join(dict.fromkeys(unknown))}")
    settings = dict(_read_user_settings())
    if providers is not None:
        settings["lyrics_providers"] = {**get_lyrics_providers(), **providers}
    if order is not None:
        rest = [pid for pid in get_lyrics_provider_order() if pid not in order]
        settings["lyrics_provider_order"] = [*dict.fromkeys(order), *rest]
    if keys is not None:
        stored = {pid: dict(values) for pid, values in get_lyrics_provider_keys().items()}
        for pid, values in keys.items():
            allowed = {field.id for field in PROVIDERS_BY_ID[pid].key_fields}
            cleaned = {k: v.strip() for k, v in values.items() if k in allowed and v.strip()}
            if cleaned:
                stored[pid] = cleaned
            else:
                stored.pop(pid, None)
        settings["lyrics_provider_keys"] = stored
    if auto_fetch is not None:
        settings["lyrics_auto_fetch"] = bool(auto_fetch)
    _write_settings(settings)
    return settings


def get_developer_mode() -> bool:
    return _read_settings().get("developer_mode") is True


def _find_child_dir_ci(parent: Path, name: str) -> Path | None:
    exact = parent / name
    if exact.is_dir():
        return exact
    target = name.casefold()
    try:
        for entry in parent.iterdir():
            if entry.is_dir() and entry.name.casefold() == target:
                return entry
    except OSError:
        return None
    return None


def find_song_directory(artist: str, album: str, title: str) -> tuple[Path, Path, int] | None:
    """
    Locate a song folder across studio audio roots (0..N) and the standalone MIDI root (-1).
    Checks kanta.db first in O(1), then falls back to exact and case-insensitive filesystem lookup
    covering both bucketed (midi_root/<bucket>/artist/album/title) and legacy flat MIDI layouts.
    """
    studio_roots = get_output_dirs()
    midi_root = get_midi_library_dir()
    search_roots: list[tuple[int, Path]] = [(i, root) for i, root in enumerate(studio_roots)]
    if midi_root not in studio_roots:
        search_roots.append((MIDI_ROOT_INDEX, midi_root))

    active_by_str: dict[str, tuple[int, Path]] = {}
    for index, output_root in search_roots:
        if storage.is_available(output_root):
            resolved_root = output_root.resolve()
            active_by_str[str(resolved_root)] = (index, resolved_root)

    try:
        from app.services.catalog import db as library_db

        db_hit = library_db.find_path_by_key(artist, album, title)
        if db_hit is not None:
            song_path, hit_root, _ = db_hit
            active = active_by_str.get(str(hit_root.resolve()))
            if active is not None and song_path.is_relative_to(active[1]) and song_path.is_dir():
                return song_path, active[1], active[0]
    except Exception:
        pass

    from app.services.catalog.record import midi_bucket_name

    for index, output_root in search_roots:
        if not storage.is_available(output_root):
            continue
        candidates = (
            [
                output_root / midi_bucket_name(artist, title) / artist / album / title,
                output_root / artist / album / title,
            ]
            if index == MIDI_ROOT_INDEX
            else [output_root / artist / album / title]
        )
        for cand in candidates:
            song_dir = cand.resolve()
            if song_dir.is_relative_to(output_root) and song_dir.is_dir():
                return song_dir, output_root, index

    for index, output_root in search_roots:
        if not storage.is_available(output_root):
            continue
        bases = (
            [output_root / midi_bucket_name(artist, title), output_root]
            if index == MIDI_ROOT_INDEX
            else [output_root]
        )
        for base in bases:
            if not base.is_dir():
                continue
            artist_dir = _find_child_dir_ci(base, artist)
            if artist_dir is None:
                continue
            album_dir = _find_child_dir_ci(artist_dir, album)
            if album_dir is None:
                continue
            song_dir_raw = _find_child_dir_ci(album_dir, title)
            if song_dir_raw is None:
                continue
            song_dir = song_dir_raw.resolve()
            if song_dir.is_relative_to(output_root) and song_dir.is_dir():
                return song_dir, output_root, index
    return None


def set_output_dir(path_value: str) -> Path:
    output_dir = Path(path_value.strip()).expanduser().resolve()
    if not path_value.strip():
        raise ValueError("output_dir must not be empty")
    storage.prepare_output_dir(output_dir)
    update_settings([str(output_dir)], str(output_dir), str(get_model_dir()))
    return output_dir


def reset_to_defaults(*, keep_folders: bool = True, keep_keys: bool = True) -> dict[str, Any]:
    current = _read_user_settings()
    preserved: dict[str, Any] = {}
    if keep_folders:
        for key in ("output_dir", "output_dirs", "default_output_dir", "midi_library_dir", "model_dir"):
            if key in current and current[key]:
                preserved[key] = current[key]
    if keep_keys:
        for key in ("lyrics_provider_keys", "google_translate_api_key"):
            if key in current and current[key]:
                preserved[key] = current[key]
    _write_settings(preserved)
    return _read_settings()


def update_settings(
    output_dirs: list[str],
    default_output_dir: str,
    model_dir: str,
    output_mode: str | None = None,
    output_quality: str | None = None,
    separation_quality: str | None = None,
    vocal_model: str | None = None,
    karaoke_model: str | None = None,
    inference_device: str | None = None,
    analysis_karaoke_split: bool | None = None,
    developer_mode: bool | None = None,
    keep_original: bool | None = None,
    artist_delimiters: list[str] | None = None,
    genre_delimiters: list[str] | None = None,
    protected_names: list[str] | None = None,
    midi_library_dir: str | None = None,
    ui: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if output_mode is not None and output_mode not in OUTPUT_MODES:
        raise ValueError(f"output_mode must be one of: {', '.join(OUTPUT_MODES)}")
    if output_quality is not None and output_quality not in OUTPUT_QUALITIES:
        raise ValueError(f"output_quality must be one of: {', '.join(OUTPUT_QUALITIES)}")
    if separation_quality is not None and separation_quality not in SEPARATION_QUALITIES:
        raise ValueError(f"separation_quality must be one of: {', '.join(SEPARATION_QUALITIES)}")
    if vocal_model is not None:
        cleaned_model = vocal_model.strip()
        if not cleaned_model or "/" in cleaned_model or "\\" in cleaned_model or len(cleaned_model) > 200:
            raise ValueError("vocal_model must be a valid model identifier")
        vocal_model = cleaned_model
    if karaoke_model is not None:
        cleaned_karaoke = karaoke_model.strip()
        if not cleaned_karaoke or "/" in cleaned_karaoke or "\\" in cleaned_karaoke or len(cleaned_karaoke) > 200:
            raise ValueError("karaoke_model must be a valid model identifier")
        karaoke_model = cleaned_karaoke
    if inference_device is not None and inference_device not in INFERENCE_DEVICES:
        raise ValueError(f"inference_device must be one of: {', '.join(INFERENCE_DEVICES)}")
    if inference_device is not None and not device_availability().get(inference_device):
        raise ValueError(f"Inference device '{inference_device}' is not available on this machine")
    for label, delimiters in (
        ("artist_delimiters", artist_delimiters),
        ("genre_delimiters", genre_delimiters),
    ):
        if delimiters is not None and (
            len(delimiters) > 32
            or any(not isinstance(item, str) or not item.strip() or len(item) > 128 for item in delimiters)
        ):
            raise ValueError(f"{label} must contain at most 32 non-empty separators of at most 128 characters")
    cleaned_protected: list[str] | None = None
    if protected_names is not None:
        if len(protected_names) > 128 or any(
            not isinstance(item, str) or not item.strip() or len(item.strip()) > 128
            for item in protected_names
        ):
            raise ValueError("protected_names must contain at most 128 non-empty names of at most 128 characters")
        cleaned_protected = _dedupe_ci_strings(protected_names)

    known = {str(p) for p in get_output_dirs()}
    normalized_dirs = []
    for value in output_dirs:
        if not value.strip():
            continue
        path = Path(value).expanduser().resolve()
        if str(path) not in known:
            storage.prepare_output_dir(path)
        if str(path) not in normalized_dirs:
            normalized_dirs.append(str(path))
    if not normalized_dirs:
        raise ValueError("At least one processed files folder is required")

    default_path = Path(default_output_dir).expanduser().resolve()
    if str(default_path) not in normalized_dirs:
        raise ValueError("The default folder must be included in processed files folders")

    current_model_dir = get_model_dir()
    model_path = Path(model_dir).expanduser().resolve()
    if model_path != current_model_dir:
        try:
            model_path.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise ValueError(f"Could not use models folder '{model_path}': {exc.strerror or exc}") from exc

    resolved_midi_dir: str | None = None
    clear_midi_dir = False
    if midi_library_dir is not None:
        cleaned_midi = midi_library_dir.strip()
        if cleaned_midi:
            midi_path = Path(cleaned_midi).expanduser().resolve()
            if midi_path != get_midi_library_dir():
                try:
                    midi_path.mkdir(parents=True, exist_ok=True)
                except OSError as exc:
                    raise ValueError(
                        f"Could not use standalone MIDI folder '{midi_path}': {exc.strerror or exc}"
                    ) from exc
            resolved_midi_dir = str(midi_path)
        else:
            clear_midi_dir = True

    settings = dict(_read_user_settings())
    settings.pop("melody_model", None)
    settings.update(
        {
            "output_dir": str(default_path),
            "output_dirs": normalized_dirs,
            "default_output_dir": str(default_path),
            "model_dir": str(model_path),
        }
    )
    if clear_midi_dir:
        settings.pop("midi_library_dir", None)
    elif resolved_midi_dir is not None:
        settings["midi_library_dir"] = resolved_midi_dir

    for key, value in (
        ("output_mode", output_mode),
        ("output_quality", output_quality),
        ("separation_quality", separation_quality),
        ("vocal_model", vocal_model),
        ("karaoke_model", karaoke_model),
        ("inference_device", inference_device),
        ("analysis_karaoke_split", analysis_karaoke_split),
        ("developer_mode", developer_mode),
        ("keep_original", keep_original),
        ("artist_delimiters", artist_delimiters),
        ("genre_delimiters", genre_delimiters),
        ("protected_names", cleaned_protected),
    ):
        if value is not None:
            settings[key] = value
    if ui is not None:
        cleaned_ui = sanitize_ui_patch(ui)
        if cleaned_ui:
            existing_ui = settings.get("ui")
            merged_ui = dict(existing_ui) if isinstance(existing_ui, dict) else {}
            merged_ui.update(cleaned_ui)
            settings["ui"] = merged_ui
    _write_settings(settings)
    return settings


def read_raw_user_settings() -> dict[str, Any]:
    return dict(_read_user_settings())


def write_raw_user_settings(settings: dict[str, Any]) -> None:
    _write_settings(settings)


def _read_user_settings() -> dict[str, Any]:
    try:
        with SETTINGS_FILE.open(encoding="utf-8") as settings_file:
            loaded = json.load(settings_file)
        return loaded if isinstance(loaded, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _read_settings() -> dict[str, Any]:
    defaults_path = _default_settings_file()
    try:
        d_stat = defaults_path.stat()
        d_sig = (str(defaults_path), d_stat.st_mtime_ns, d_stat.st_size)
    except OSError:
        d_sig = None

    try:
        u_stat = SETTINGS_FILE.stat()
        u_sig = (str(SETTINGS_FILE), u_stat.st_mtime_ns, u_stat.st_size)
    except OSError:
        u_sig = None

    combined_sig = (d_sig, u_sig)
    with _cache_lock:
        if _cache["sig"] == combined_sig and "version" in _cache:
            return _cache["data"]

    defaults = get_default_settings()
    user_data = _read_user_settings() if u_sig is not None else {}
    merged = _deep_merge(defaults, user_data)

    with _cache_lock:
        _cache.update(
            sig=combined_sig,
            data=merged,
            derived={},
            version=_cache.get("version", 0) + 1,
        )
    return merged


def _write_settings(settings: dict[str, Any]) -> None:
    atomic_write_json(SETTINGS_FILE, settings)
    with _cache_lock:
        _cache["sig"] = None