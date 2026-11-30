import copy
import json
import sys
import threading
from pathlib import Path
from typing import Any

from app.services import storage
from app.services.fsutil import atomic_write_json
from app.services.paths import BACKEND_DIR, DATA_DIR

DEFAULT_OUTPUT_DIR = DATA_DIR / "separated"
DEFAULT_MODEL_DIR = DATA_DIR / "models"
SETTINGS_FILE = DATA_DIR / "settings.json"

OUTPUT_MODES = ("basic", "full")
OUTPUT_QUALITIES = ("high", "standard", "low")
INFERENCE_DEVICES = ("cuda", "mps", "directml", "vulkan", "cpu")

_FALLBACK_DEFAULTS: dict[str, Any] = {
    "output_dir": None,
    "output_dirs": [],
    "default_output_dir": None,
    "model_dir": None,
    "output_mode": "basic",
    "output_quality": "standard",
    "inference_device": None,
    "developer_mode": False,
    "keep_original": True,
    "artist_delimiters": ["&", ",", ";", "/", "+", "feat.", "ft."],
    "genre_delimiters": [",", ";", "/", "|"],
    "lyrics_auto_fetch": True,
    "lyrics_providers": {},
    "lyrics_provider_order": [],
    "ui": {
        "lyrics_color_mode": "white",
        "lyrics_custom_colors": ["#ff89a8", "#83baff"],
        "lyrics_scale": 1.0,
        "mini_lyrics_scale": 1.0,
        "lyrics_display_mode": "transliteration",
        "google_transliteration_enabled": True,
        "auto_adjust_key": True,
        "round_robin_enabled": False,
    },
}

_cache_lock = threading.RLock()
_defaults_cache: dict[str, Any] = {"sig": None, "data": None}
_cache: dict[str, Any] = {"sig": None, "data": {}, "derived": {}}


def _default_settings_file() -> Path:
    candidates = [
        Path(__file__).resolve().parents[1] / "default_settings.json",
        BACKEND_DIR / "app" / "default_settings.json",
    ]
    bundle = getattr(sys, "_MEIPASS", None)
    if bundle:
        candidates.append(Path(bundle) / "app" / "default_settings.json")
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
    """Load predefined defaults from app/default_settings.json, merged over safe fallbacks."""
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


def get_ui_defaults() -> dict[str, Any]:
    defaults = get_default_settings().get("ui")
    return dict(defaults) if isinstance(defaults, dict) else copy.deepcopy(_FALLBACK_DEFAULTS["ui"])


def suggested_output_dir() -> Path:
    """A sensible per-user default for processed songs, shown in setup and as a placeholder."""
    return Path.home() / "Music" / "Kanta"


def is_output_configured() -> bool:
    """True once the user (or setup) has explicitly chosen where processed songs live."""
    settings = _read_user_settings()
    return bool(settings.get("default_output_dir") or settings.get("output_dir"))


def warm_up_devices() -> None:
    """Probe GPUs in the background; importing torch can take many seconds on first use."""
    threading.Thread(target=device_availability, name="device-probe", daemon=True).start()


def get_output_dir() -> Path:
    return get_default_output_dir()


def _derived(key: str, factory):
    """Memoize values derived from the current settings file contents."""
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
    # Only create the folder when its parent exists: a missing parent usually means an
    # unplugged drive, and creating the path would write onto the system disk instead.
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


def get_model_dir() -> Path:
    def build(settings: dict[str, Any]) -> Path:
        configured_path = settings.get("model_dir")
        model_dir = Path(configured_path).expanduser() if configured_path else DEFAULT_MODEL_DIR
        return model_dir.resolve()

    return _derived("model_dir", build)


def get_settings_version() -> int:
    """Changes whenever settings.json or default_settings.json content changes."""
    _read_settings()
    with _cache_lock:
        return _cache["version"] if "version" in _cache else 0


def get_output_mode() -> str:
    value = _read_settings().get("output_mode")
    return value if value in OUTPUT_MODES else "basic"


def get_output_quality() -> str:
    value = _read_settings().get("output_quality")
    return value if value in OUTPUT_QUALITIES else "standard"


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


def get_artist_delimiters() -> list[str]:
    default = get_default_settings().get("artist_delimiters", DEFAULT_ARTIST_DELIMITERS)
    return _metadata_delimiters("artist_delimiters", list(default))


def get_genre_delimiters() -> list[str]:
    default = get_default_settings().get("genre_delimiters", DEFAULT_GENRE_DELIMITERS)
    return _metadata_delimiters("genre_delimiters", list(default))


def audio_extension(quality: str | None = None) -> str:
    return ".flac" if (quality or get_output_quality()) == "high" else ".mp3"


def device_availability() -> dict[str, bool]:
    with _cache_lock:
        cached = _cache.get("devices")
        if cached is not None:
            return cached
    cuda = vulkan = mps = directml = False
    try:
        import torch

        cuda = bool(torch.cuda.is_available())
        vulkan_check = getattr(torch, "is_vulkan_available", None)
        vulkan = bool(vulkan_check()) if callable(vulkan_check) else False
        mps_backend = getattr(torch.backends, "mps", None)
        mps = bool(mps_backend and mps_backend.is_available())
    except Exception:
        pass
    try:
        import onnxruntime

        directml = "DmlExecutionProvider" in onnxruntime.get_available_providers()
    except Exception:
        pass
    result = {
        "cuda": cuda,
        "mps": mps and sys.platform == "darwin",
        "directml": directml and sys.platform == "win32",
        "vulkan": vulkan,
        "cpu": True,
    }
    with _cache_lock:
        _cache["devices"] = result
    return result


def default_inference_device() -> str:
    availability = device_availability()
    for device in ("cuda", "mps", "directml", "vulkan", "cpu"):
        if availability.get(device):
            return device
    return "cpu"


def get_lyrics_providers() -> dict[str, bool]:
    """Enabled flag per lyrics provider id; providers not mentioned default to enabled."""
    from app.services.lyrics_providers import PROVIDER_IDS

    stored = _read_settings().get("lyrics_providers")
    stored = stored if isinstance(stored, dict) else {}
    return {pid: stored.get(pid) is not False for pid in PROVIDER_IDS}


def get_lyrics_provider_order() -> list[str]:
    """Provider ids in lookup priority; unknown ids are dropped and new providers keep their default slot."""
    from app.services.lyrics_providers import PROVIDER_IDS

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
    from app.services.lyrics_providers import PROVIDER_IDS, PROVIDERS_BY_ID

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


def get_inference_device() -> str:
    value = _read_settings().get("inference_device")
    return value if value in INFERENCE_DEVICES else default_inference_device()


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
    """Locate a song folder across all configured roots (exact match first, then case-insensitive)."""
    roots = get_output_dirs()
    for index, output_root in enumerate(roots):
        if not storage.is_available(output_root):
            continue
        song_dir = (output_root / artist / album / title).resolve()
        if song_dir.is_relative_to(output_root) and song_dir.is_dir():
            return song_dir, output_root, index

    for index, output_root in enumerate(roots):
        if not storage.is_available(output_root):
            continue
        artist_dir = _find_child_dir_ci(output_root, artist)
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
    """Reset user preferences back to app/default_settings.json while optionally keeping folders/keys."""
    current = _read_user_settings()
    preserved: dict[str, Any] = {}
    if keep_folders:
        for key in ("output_dir", "output_dirs", "default_output_dir", "model_dir"):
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
    inference_device: str | None = None,
    developer_mode: bool | None = None,
    keep_original: bool | None = None,
    artist_delimiters: list[str] | None = None,
    genre_delimiters: list[str] | None = None,
) -> dict[str, Any]:
    if output_mode is not None and output_mode not in OUTPUT_MODES:
        raise ValueError(f"output_mode must be one of: {', '.join(OUTPUT_MODES)}")
    if output_quality is not None and output_quality not in OUTPUT_QUALITIES:
        raise ValueError(f"output_quality must be one of: {', '.join(OUTPUT_QUALITIES)}")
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

    known = {str(p) for p in get_output_dirs()}
    normalized_dirs = []
    for value in output_dirs:
        if not value.strip():
            continue
        path = Path(value).expanduser().resolve()
        # Folders already configured may be on an unplugged drive; keep them untouched.
        if str(path) not in known:
            storage.prepare_output_dir(path)
        if str(path) not in normalized_dirs:
            normalized_dirs.append(str(path))
    if not normalized_dirs:
        raise ValueError("At least one processed files folder is required")

    default_path = Path(default_output_dir).expanduser().resolve()
    if str(default_path) not in normalized_dirs:
        raise ValueError("The default folder must be included in processed files folders")

    model_path = Path(model_dir).expanduser().resolve()
    try:
        model_path.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise ValueError(f"Could not use models folder '{model_path}': {exc.strerror or exc}") from exc

    settings = dict(_read_user_settings())
    settings.update(
        {
            "output_dir": str(default_path),
            "output_dirs": normalized_dirs,
            "default_output_dir": str(default_path),
            "model_dir": str(model_path),
        }
    )
    for key, value in (
        ("output_mode", output_mode),
        ("output_quality", output_quality),
        ("inference_device", inference_device),
        ("developer_mode", developer_mode),
        ("keep_original", keep_original),
        ("artist_delimiters", artist_delimiters),
        ("genre_delimiters", genre_delimiters),
    ):
        if value is not None:
            settings[key] = value
    _write_settings(settings)
    return settings


def _read_user_settings() -> dict[str, Any]:
    """Read raw user overrides from settings.json without merging defaults."""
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
        d_sig = (d_stat.st_mtime_ns, d_stat.st_size)
    except OSError:
        d_sig = None

    try:
        u_stat = SETTINGS_FILE.stat()
        u_sig = (u_stat.st_mtime_ns, u_stat.st_size)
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
        _cache["sig"] = None  # force re-read (mtime granularity safe)