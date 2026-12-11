import asyncio
import sys
from pathlib import Path
from typing import Any, Literal, Optional

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field

from app.services.config import backup
from app.services.core import folder_dialog
from app.services.catalog import service as library
from app.services.config import profiles as profiles_service
from app.services.separation import pipeline as separator_service
from app.services.core import storage
from app.services.core.hardware import system_resources
from app.services.lyrics.providers import PROVIDERS_BY_ID
from app.services.config.settings import (
    DEFAULT_MIDI_LIBRARY_DIR,
    device_capabilities,
    get_analysis_karaoke_split,
    get_artist_delimiters,
    get_default_output_dir,
    get_default_settings,
    get_developer_mode,
    get_genre_delimiters,
    get_google_translate_api_key,
    get_inference_device,
    get_karaoke_model,
    get_keep_original,
    get_lyrics_auto_fetch,
    get_lyrics_provider_keys,
    get_lyrics_provider_order,
    get_lyrics_providers,
    get_midi_library_dir,
    get_model_dir,
    get_output_dirs,
    get_output_mode,
    get_output_quality,
    get_protected_names,
    get_separation_quality,
    get_ui_defaults,
    get_ui_settings,
    get_vocal_model,
    list_karaoke_models,
    list_separation_qualities,
    list_vocal_models,
    reset_to_defaults,
    suggested_output_dir,
    update_google_translate_api_key,
    update_lyrics_settings,
    update_settings as save_settings,
    update_ui_settings,
)

router = APIRouter(prefix="/api/settings", tags=["Settings"])


class SettingsUpdate(BaseModel):
    output_dir: Optional[str] = None
    output_dirs: Optional[list[str]] = None
    default_output_dir: Optional[str] = None
    midi_library_dir: Optional[str] = None
    model_dir: Optional[str] = None
    output_mode: Optional[Literal["basic", "karaoke", "full"]] = None
    output_quality: Optional[Literal["high", "opus_high", "opus_compact", "standard", "low"]] = None
    separation_quality: Optional[Literal["fast", "balanced", "studio"]] = None
    vocal_model: Optional[str] = Field(default=None, max_length=200)
    karaoke_model: Optional[str] = Field(default=None, max_length=200)
    inference_device: Optional[Literal["cuda", "mps", "directml", "vulkan", "cpu"]] = None
    analysis_karaoke_split: Optional[bool] = None
    developer_mode: Optional[bool] = None
    keep_original: Optional[bool] = None
    artist_delimiters: Optional[list[str]] = Field(default=None, max_length=32)
    genre_delimiters: Optional[list[str]] = Field(default=None, max_length=32)
    protected_names: Optional[list[str]] = Field(default=None, max_length=128)
    ui: Optional[dict[str, Any]] = None


class ResetSettingsRequest(BaseModel):
    keep_folders: bool = True
    keep_keys: bool = True
    keep_profiles: bool = True


class BackupExportRequest(BaseModel):
    categories: Optional[list[str]] = None
    include_paths: bool = False
    include_keys: bool = False


class BackupImportRequest(BaseModel):
    backup: dict[str, Any]
    categories: Optional[list[str]] = None
    merge_profiles: bool = True
    merge_playlists: bool = True


def _settings_payload(
    default_dir: Path, output_dirs: list[Path], model_dir: Path
) -> dict[str, Any]:
    active_device = get_inference_device()
    active_quality = get_separation_quality()
    midi_dir = get_midi_library_dir()
    return {
        "output_dir": str(default_dir),
        "output_dirs": [str(path) for path in output_dirs],
        "default_output_dir": str(default_dir),
        "midi_library_dir": str(midi_dir),
        "default_midi_library_dir": str(DEFAULT_MIDI_LIBRARY_DIR.resolve()),
        "midi_library_dir_available": storage.is_available(midi_dir),
        "model_dir": str(model_dir),
        "output_mode": get_output_mode(),
        "output_quality": get_output_quality(),
        "separation_quality": active_quality,
        "separation_qualities": list_separation_qualities(active_device),
        "vocal_model": get_vocal_model(),
        "vocal_models": list_vocal_models(active_device, active_quality),
        "karaoke_model": get_karaoke_model(),
        "karaoke_models": list_karaoke_models(active_device, active_quality),
        "inference_device": active_device,
        "device_capabilities": device_capabilities(),
        "system_resources": system_resources(active_device),
        "analysis_karaoke_split": get_analysis_karaoke_split(),
        "developer_mode": get_developer_mode(),
        "keep_original": get_keep_original(),
        "artist_delimiters": get_artist_delimiters(),
        "genre_delimiters": get_genre_delimiters(),
        "protected_names": get_protected_names(),
        "lyrics_providers": get_lyrics_providers(),
        "lyrics_auto_fetch": get_lyrics_auto_fetch(),
        "google_translate_configured": bool(get_google_translate_api_key()),
        "ui": get_ui_settings(),
        "ui_defaults": get_ui_defaults(),
        "output_dirs_status": storage.output_dirs_status(output_dirs),
        "suggested_output_dir": str(suggested_output_dir()),
    }


@router.get("")
def get_settings() -> dict[str, Any]:
    return _settings_payload(get_default_output_dir(), get_output_dirs(), get_model_dir())


@router.get("/defaults")
def get_defaults() -> dict[str, Any]:
    return get_default_settings()


@router.get("/models")
def get_vocal_models(
    device: Optional[str] = Query(default=None),
    quality: Optional[str] = Query(default=None),
) -> list[dict[str, Any]]:
    return list_vocal_models(device, quality)


@router.get("/karaoke-models")
def get_karaoke_models(
    device: Optional[str] = Query(default=None),
    quality: Optional[str] = Query(default=None),
) -> list[dict[str, Any]]:
    return list_karaoke_models(device, quality)


@router.get("/qualities")
def get_separation_qualities(device: Optional[str] = Query(default=None)) -> list[dict[str, Any]]:
    return list_separation_qualities(device)


@router.get("/bootstrap")
def get_bootstrap_settings() -> dict[str, Any]:
    return {
        "ui": get_ui_settings(),
        "ui_defaults": get_ui_defaults(),
        "developer_mode": get_developer_mode(),
        "artist_delimiters": get_artist_delimiters(),
        "genre_delimiters": get_genre_delimiters(),
        "protected_names": get_protected_names(),
    }


@router.get("/ui")
def get_ui() -> dict[str, Any]:
    return get_ui_settings()


@router.patch("/ui")
def patch_ui(patch: dict[str, Any]) -> dict[str, Any]:
    return update_ui_settings(patch)


@router.post("/reset")
def reset_settings(options: ResetSettingsRequest | None = None) -> dict[str, Any]:
    opts = options or ResetSettingsRequest()
    reset_to_defaults(keep_folders=opts.keep_folders, keep_keys=opts.keep_keys)
    if not opts.keep_profiles:
        profiles_service.replace_profiles([])
    if not separator_service.is_separation_active():
        separator_service.flush_separator_cache()
    library.invalidate()
    return _settings_payload(get_default_output_dir(), get_output_dirs(), get_model_dir())


@router.post("/backup/export")
def export_backup_endpoint(request: BackupExportRequest | None = None) -> dict[str, Any]:
    req = request or BackupExportRequest()
    return backup.export_backup(
        categories=req.categories,
        include_paths=req.include_paths,
        include_keys=req.include_keys,
    )


@router.post("/backup/inspect")
def inspect_backup_endpoint(payload: dict[str, Any]) -> dict[str, Any]:
    try:
        return backup.inspect_backup(payload)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/backup/import")
def import_backup_endpoint(request: BackupImportRequest) -> dict[str, Any]:
    try:
        result = backup.import_backup(
            request.backup,
            categories=request.categories,
            merge_profiles=request.merge_profiles,
            merge_playlists=request.merge_playlists,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    applied = result.get("applied") or {}
    if "machine_paths" in applied or "processing_and_library" in applied:
        if not separator_service.is_separation_active():
            separator_service.flush_separator_cache()
        library.invalidate()
    return {
        **result,
        "settings": _settings_payload(get_default_output_dir(), get_output_dirs(), get_model_dir()),
        "profiles": profiles_service.list_profiles(),
    }


@router.get("/devices")
def get_devices() -> list[dict[str, Any]]:
    caps = device_capabilities()
    order = ["cuda", "vulkan"]
    if sys.platform == "darwin":
        order.append("mps")
    if sys.platform == "win32":
        order.append("directml")
    order.append("cpu")
    return [caps[dev_id] for dev_id in order if dev_id in caps]


@router.put("")
def update_settings(settings: SettingsUpdate) -> dict[str, Any]:
    prev_dirs = [str(p) for p in get_output_dirs()]
    prev_default = str(get_default_output_dir())
    prev_midi_dir = str(get_midi_library_dir())
    prev_artist_delims = get_artist_delimiters()
    prev_genre_delims = get_genre_delimiters()
    prev_protected_names = get_protected_names()
    prev_proc_sig = (
        get_inference_device(),
        get_separation_quality(),
        get_vocal_model(),
        get_karaoke_model(),
        str(get_model_dir()),
    )

    try:
        output_dirs = settings.output_dirs
        if output_dirs is None:
            output_dirs = [settings.output_dir] if settings.output_dir else prev_dirs
        default_dir = settings.default_output_dir or settings.output_dir or prev_default
        model_dir = settings.model_dir or str(get_model_dir())
        save_settings(
            output_dirs,
            default_dir,
            model_dir,
            output_mode=settings.output_mode,
            output_quality=settings.output_quality,
            separation_quality=settings.separation_quality,
            vocal_model=settings.vocal_model,
            karaoke_model=settings.karaoke_model,
            inference_device=settings.inference_device,
            analysis_karaoke_split=settings.analysis_karaoke_split,
            developer_mode=settings.developer_mode,
            keep_original=settings.keep_original,
            artist_delimiters=settings.artist_delimiters,
            genre_delimiters=settings.genre_delimiters,
            protected_names=settings.protected_names,
            midi_library_dir=settings.midi_library_dir,
            ui=settings.ui,
        )
    except (OSError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    new_proc_sig = (
        get_inference_device(),
        get_separation_quality(),
        get_vocal_model(),
        get_karaoke_model(),
        str(get_model_dir()),
    )
    if new_proc_sig != prev_proc_sig:
        if not separator_service.is_separation_active():
            separator_service.flush_separator_cache()

    new_dirs = get_output_dirs()
    new_default = get_default_output_dir()
    new_midi_dir = str(get_midi_library_dir())
    if (
        [str(p) for p in new_dirs] != prev_dirs
        or str(new_default) != prev_default
        or new_midi_dir != prev_midi_dir
        or get_artist_delimiters() != prev_artist_delims
        or get_genre_delimiters() != prev_genre_delims
        or get_protected_names() != prev_protected_names
    ):
        library.invalidate()

    return _settings_payload(new_default, new_dirs, get_model_dir())


class LyricsSettingsUpdate(BaseModel):
    providers: Optional[dict[str, bool]] = None
    auto_fetch: Optional[bool] = None
    order: Optional[list[str]] = None
    keys: Optional[dict[str, dict[str, str]]] = None


class GoogleTranslateSettingsUpdate(BaseModel):
    api_key: Optional[str] = Field(default=None, max_length=1024)


@router.get("/lyrics")
def get_lyrics_settings() -> dict[str, Any]:
    enabled = get_lyrics_providers()
    stored_keys = get_lyrics_provider_keys()
    providers = []
    for pid in get_lyrics_provider_order():
        provider = PROVIDERS_BY_ID[pid]
        values = stored_keys.get(pid, {})
        providers.append(
            {
                "id": provider.id,
                "label": provider.label,
                "description": provider.description,
                "word_level": provider.word_level,
                "enabled": enabled[pid],
                "key_required": provider.key_required,
                "key_url": provider.key_url,
                "key_fields": [
                    {"id": f.id, "label": f.label, "secret": f.secret, "value": values.get(f.id, "")}
                    for f in provider.key_fields
                ],
            }
        )
    return {"providers": providers, "auto_fetch": get_lyrics_auto_fetch()}


@router.put("/lyrics")
def update_lyrics(update: LyricsSettingsUpdate) -> dict[str, Any]:
    try:
        update_lyrics_settings(update.providers, update.auto_fetch, update.order, update.keys)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return get_lyrics_settings()


@router.get("/google-translate")
def get_google_translate_settings() -> dict[str, bool]:
    return {"api_key_configured": bool(get_google_translate_api_key())}


@router.put("/google-translate")
def update_google_translate_settings(update: GoogleTranslateSettingsUpdate) -> dict[str, bool]:
    try:
        configured = update_google_translate_api_key(update.api_key)
    except OSError as exc:
        raise HTTPException(status_code=500, detail="Could not save Google Translate API key.") from exc
    return {"api_key_configured": configured}


class PickFolderRequest(BaseModel):
    title: str = "Select folder"
    start: str = ""


class PickFileRequest(BaseModel):
    title: str = "Select file"
    start: str = ""
    filters: Optional[list[dict[str, Any]]] = None


class OpenFolderRequest(BaseModel):
    path: str = Field(..., min_length=1, max_length=2048)


fs_router = APIRouter(prefix="/api/fs", tags=["Filesystem"])


@fs_router.get("/devices")
def list_storage_devices() -> list[dict[str, Any]]:
    return storage.list_volumes(force=True)


@fs_router.post("/pick-folder")
async def pick_native_folder(request: PickFolderRequest) -> dict[str, Optional[str]]:
    try:
        path = await asyncio.to_thread(folder_dialog.pick_folder, request.title, request.start)
    except folder_dialog.DialogUnavailable as exc:
        raise HTTPException(status_code=501, detail=str(exc)) from exc
    return {"path": path}


@fs_router.post("/pick-file")
async def pick_native_file(request: PickFileRequest) -> dict[str, Optional[str]]:
    try:
        path = await asyncio.to_thread(
            folder_dialog.pick_file, request.title, request.start, request.filters
        )
    except folder_dialog.DialogUnavailable as exc:
        raise HTTPException(status_code=501, detail=str(exc)) from exc
    return {"path": path}


@fs_router.post("/open-folder")
async def open_native_folder(request: OpenFolderRequest) -> dict[str, Any]:
    raw = request.path.strip()
    if not raw or "\x00" in raw:
        raise HTTPException(status_code=400, detail="Invalid folder path")
    target = Path(raw).expanduser().resolve()
    allowed_roots = [
        *(p.resolve() for p in get_output_dirs()),
        get_midi_library_dir().resolve(),
        get_model_dir().resolve(),
    ]
    if not any(target == root or target.is_relative_to(root) for root in allowed_roots):
        raise HTTPException(status_code=403, detail="Folder is outside configured Kanta directories")
    if not target.exists():
        raise HTTPException(status_code=404, detail="Folder not found on disk")
    try:
        await asyncio.to_thread(folder_dialog.open_folder, target)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Could not open folder: {exc}") from exc
    return {"opened": True, "path": str(target)}


@fs_router.get("/browse")
def browse_directories(path: Optional[str] = None) -> dict[str, Any]:
    on_windows = sys.platform == "win32"
    if on_windows and path is not None and not path.strip():
        return {"path": "", "parent": None, "dirs": storage.windows_drive_roots()}
    try:
        raw = (path or "").strip()
        if on_windows and len(raw) == 2 and raw[1] == ":":
            raw += "\\"
        target = Path(raw).expanduser() if raw else Path.home()
        target = target.resolve()
        if not target.is_dir():
            raise HTTPException(status_code=404, detail="Directory not found")
        dirs = sorted(
            (
                entry.name
                for entry in target.iterdir()
                if not _is_hidden(entry) and _is_dir(entry)
            ),
            key=str.casefold,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail="Permission denied") from exc
    except (OSError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if target.parent != target:
        parent: Optional[str] = str(target.parent)
    else:
        parent = "" if on_windows else None
    return {"path": str(target), "parent": parent, "dirs": dirs}


def _is_hidden(entry: Path) -> bool:
    name = entry.name
    if name.startswith((".", "$")) or name == "System Volume Information":
        return True
    if sys.platform == "win32":
        try:
            return bool(entry.stat().st_file_attributes & 0x2)
        except (OSError, AttributeError):
            return False
    return False


def _is_dir(entry: Path) -> bool:
    try:
        return entry.is_dir()
    except OSError:
        return False