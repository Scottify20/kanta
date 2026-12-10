"""Future-proof categorized settings, profiles, and playlists export/import."""
from datetime import datetime, timezone
from typing import Any

from app.services.config import playlists as playlists_service
from app.services.config import profiles as profiles_service
from app.services.config.settings import (
    get_artist_delimiters,
    get_default_output_dir,
    get_developer_mode,
    get_genre_delimiters,
    get_google_translate_api_key,
    get_inference_device,
    get_keep_original,
    get_lyrics_auto_fetch,
    get_lyrics_provider_keys,
    get_lyrics_provider_order,
    get_lyrics_providers,
    get_model_dir,
    get_output_dirs,
    get_output_mode,
    get_output_quality,
    get_protected_names,
    get_separation_quality,
    get_ui_settings,
    get_vocal_model,
    sanitize_ui_patch,
    update_google_translate_api_key,
    update_lyrics_settings,
    update_settings,
    update_ui_settings,
)

BACKUP_FORMAT = "kanta.backup"
SCHEMA_VERSION = 1
APP_VERSION = "0.1.0"

ALL_CATEGORIES: tuple[str, ...] = (
    "playback_and_ui",
    "singer_profiles",
    "processing_and_library",
    "playlists",
    "machine_paths",
    "api_keys",
)
DEFAULT_EXPORT_CATEGORIES: tuple[str, ...] = (
    "playback_and_ui",
    "singer_profiles",
    "processing_and_library",
    "playlists",
)


def export_backup(
    *,
    categories: list[str] | None = None,
    include_paths: bool = False,
    include_keys: bool = False,
) -> dict[str, Any]:
    selected: list[str]
    if categories is None:
        selected = list(DEFAULT_EXPORT_CATEGORIES)
        if include_paths:
            selected.append("machine_paths")
        if include_keys:
            selected.append("api_keys")
    else:
        selected = [c for c in dict.fromkeys(categories) if c in ALL_CATEGORIES]

    exported: dict[str, Any] = {}

    if "playback_and_ui" in selected:
        exported["playback_and_ui"] = get_ui_settings()

    if "singer_profiles" in selected:
        exported["singer_profiles"] = profiles_service.list_profiles()

    if "processing_and_library" in selected:
        exported["processing_and_library"] = {
            "output_mode": get_output_mode(),
            "output_quality": get_output_quality(),
            "separation_quality": get_separation_quality(),
            "vocal_model": get_vocal_model(),
            "keep_original": get_keep_original(),
            "artist_delimiters": get_artist_delimiters(),
            "genre_delimiters": get_genre_delimiters(),
            "protected_names": get_protected_names(),
            "lyrics_auto_fetch": get_lyrics_auto_fetch(),
            "lyrics_providers": get_lyrics_providers(),
            "lyrics_provider_order": get_lyrics_provider_order(),
            "developer_mode": get_developer_mode(),
        }

    if "playlists" in selected:
        exported["playlists"] = [
            {
                "id": pl.get("id"),
                "name": pl.get("name", ""),
                "songs": [
                    {
                        "artist": s.get("artist", ""),
                        "album": s.get("album", ""),
                        "title": s.get("title", ""),
                    }
                    for s in (pl.get("songs") or [])
                    if isinstance(s, dict) and s.get("artist") and s.get("title")
                ],
            }
            for pl in playlists_service.list_playlists()
        ]

    if "machine_paths" in selected:
        exported["machine_paths"] = {
            "output_dirs": [str(p) for p in get_output_dirs()],
            "default_output_dir": str(get_default_output_dir()),
            "model_dir": str(get_model_dir()),
            "inference_device": get_inference_device(),
        }

    if "api_keys" in selected:
        exported["api_keys"] = {
            "lyrics_provider_keys": get_lyrics_provider_keys(),
            "google_translate_api_key": get_google_translate_api_key(),
        }

    return {
        "format": BACKUP_FORMAT,
        "schema_version": SCHEMA_VERSION,
        "app_version": APP_VERSION,
        "exported_at": datetime.now(timezone.utc).isoformat(),
        "categories": exported,
    }


def _extract_categories(payload: Any) -> tuple[int, dict[str, Any], list[str]]:
    if not isinstance(payload, dict):
        raise ValueError("Backup file must be a JSON object.")
    if payload.get("format") != BACKUP_FORMAT:
        raise ValueError("Not a valid Kanta backup file.")
    raw_version = payload.get("schema_version")
    if not isinstance(raw_version, int) or raw_version < 1:
        raise ValueError("Missing or invalid backup schema_version.")

    warnings: list[str] = []
    if raw_version > SCHEMA_VERSION:
        warnings.append(
            f"Backup was created with a newer schema (v{raw_version}); unknown fields will be ignored."
        )

    categories = payload.get("categories")
    if not isinstance(categories, dict):
        raise ValueError("Backup file is missing the categories object.")
    return raw_version, categories, warnings


def inspect_backup(payload: Any) -> dict[str, Any]:
    version, categories, warnings = _extract_categories(payload)
    summary: dict[str, dict[str, Any]] = {}

    if isinstance(categories.get("playback_and_ui"), dict):
        keys = sanitize_ui_patch(categories["playback_and_ui"])
        summary["playback_and_ui"] = {"present": True, "count": len(keys)}

    if isinstance(categories.get("singer_profiles"), list):
        summary["singer_profiles"] = {
            "present": True,
            "count": len(categories["singer_profiles"]),
        }

    if isinstance(categories.get("processing_and_library"), dict):
        summary["processing_and_library"] = {
            "present": True,
            "count": len(categories["processing_and_library"]),
        }

    if isinstance(categories.get("playlists"), list):
        summary["playlists"] = {
            "present": True,
            "count": len(categories["playlists"]),
        }

    if isinstance(categories.get("machine_paths"), dict):
        paths = categories["machine_paths"]
        summary["machine_paths"] = {
            "present": True,
            "count": len(paths.get("output_dirs") or []),
        }
        warnings.append(
            "Folder paths are machine-specific; only import them if restoring to the same PC."
        )

    if isinstance(categories.get("api_keys"), dict):
        api_keys = categories["api_keys"]
        key_count = len(api_keys.get("lyrics_provider_keys") or {}) + (
            1 if api_keys.get("google_translate_api_key") else 0
        )
        summary["api_keys"] = {"present": True, "count": key_count}

    return {
        "valid": True,
        "schema_version": version,
        "app_version": payload.get("app_version"),
        "exported_at": payload.get("exported_at"),
        "categories": summary,
        "warnings": warnings,
    }


def _import_playlists(raw_playlists: list[Any], *, merge: bool) -> int:
    if not merge:
        for existing in playlists_service.list_playlists():
            try:
                playlists_service.delete_playlist(existing["id"])
            except KeyError:
                pass

    existing_by_name = {
        str(pl.get("name", "")).strip().casefold(): pl
        for pl in playlists_service.list_playlists()
    }
    imported_count = 0

    for entry in raw_playlists:
        if not isinstance(entry, dict):
            continue
        name = str(entry.get("name") or "").strip()[:120]
        if not name:
            continue
        songs = [
            {
                "artist": str(s["artist"]).strip(),
                "album": str(s.get("album") or "").strip(),
                "title": str(s["title"]).strip(),
            }
            for s in (entry.get("songs") or [])
            if isinstance(s, dict) and s.get("artist") and s.get("title")
        ]
        target = existing_by_name.get(name.casefold()) if merge else None
        if target is None:
            created = playlists_service.create_playlist(name)
            target_id = created["id"]
            existing_by_name[name.casefold()] = created
        else:
            target_id = target["id"]

        if songs:
            def _append(pl: dict[str, Any], new_songs=songs) -> None:
                seen = {
                    (s["artist"], s["album"], s["title"])
                    for s in pl.get("songs", [])
                }
                for song in new_songs:
                    key = (song["artist"], song["album"], song["title"])
                    if key not in seen:
                        pl["songs"].append(song)
                        seen.add(key)

            playlists_service.mutate(target_id, _append)
        imported_count += 1

    return imported_count


def import_backup(
    payload: Any,
    *,
    categories: list[str] | None = None,
    merge_profiles: bool = True,
    merge_playlists: bool = True,
) -> dict[str, Any]:
    _version, available, warnings = _extract_categories(payload)
    requested = (
        [c for c in categories if c in available]
        if categories is not None
        else [c for c in DEFAULT_EXPORT_CATEGORIES if c in available]
    )

    applied: dict[str, Any] = {}

    if "playback_and_ui" in requested and isinstance(available.get("playback_and_ui"), dict):
        ui_res = update_ui_settings(available["playback_and_ui"])
        applied["playback_and_ui"] = len(ui_res)

    if "singer_profiles" in requested and isinstance(available.get("singer_profiles"), list):
        if merge_profiles:
            result = profiles_service.merge_profiles(
                available["singer_profiles"], overwrite_existing=True
            )
        else:
            result = profiles_service.replace_profiles(available["singer_profiles"])
        applied["singer_profiles"] = len(result)

    if "processing_and_library" in requested and isinstance(available.get("processing_and_library"), dict):
        proc = available["processing_and_library"]
        try:
            update_settings(
                [str(p) for p in get_output_dirs()],
                str(get_default_output_dir()),
                str(get_model_dir()),
                output_mode=proc.get("output_mode")
                if proc.get("output_mode") in ("basic", "karaoke", "full")
                else None,
                output_quality=proc.get("output_quality")
                if proc.get("output_quality") in ("high", "opus_high", "opus_compact", "standard", "low")
                else None,
                separation_quality=proc.get("separation_quality")
                if proc.get("separation_quality") in ("fast", "balanced", "studio")
                else None,
                vocal_model=proc.get("vocal_model") if isinstance(proc.get("vocal_model"), str) else None,
                developer_mode=proc.get("developer_mode") if isinstance(proc.get("developer_mode"), bool) else None,
                keep_original=proc.get("keep_original") if isinstance(proc.get("keep_original"), bool) else None,
                artist_delimiters=proc.get("artist_delimiters") if isinstance(proc.get("artist_delimiters"), list) else None,
                genre_delimiters=proc.get("genre_delimiters") if isinstance(proc.get("genre_delimiters"), list) else None,
                protected_names=proc.get("protected_names") if isinstance(proc.get("protected_names"), list) else None,
            )
        except ValueError as exc:
            warnings.append(f"Some processing settings were skipped: {exc}")

        lyrics_providers = proc.get("lyrics_providers") if isinstance(proc.get("lyrics_providers"), dict) else None
        lyrics_order = proc.get("lyrics_provider_order") if isinstance(proc.get("lyrics_provider_order"), list) else None
        lyrics_auto = proc.get("lyrics_auto_fetch") if isinstance(proc.get("lyrics_auto_fetch"), bool) else None
        if any(x is not None for x in (lyrics_providers, lyrics_order, lyrics_auto)):
            try:
                from app.services.lyrics.providers import PROVIDER_IDS

                safe_providers = (
                    {k: bool(v) for k, v in lyrics_providers.items() if k in PROVIDER_IDS}
                    if lyrics_providers
                    else None
                )
                safe_order = (
                    [pid for pid in lyrics_order if pid in PROVIDER_IDS]
                    if lyrics_order
                    else None
                )
                update_lyrics_settings(
                    providers=safe_providers,
                    auto_fetch=lyrics_auto,
                    order=safe_order,
                )
            except ValueError as exc:
                warnings.append(f"Some lyrics settings were skipped: {exc}")
        applied["processing_and_library"] = True

    if "playlists" in requested and isinstance(available.get("playlists"), list):
        applied["playlists"] = _import_playlists(available["playlists"], merge=merge_playlists)

    if "machine_paths" in requested and isinstance(available.get("machine_paths"), dict):
        mp = available["machine_paths"]
        try:
            dirs = mp.get("output_dirs") if isinstance(mp.get("output_dirs"), list) and mp.get("output_dirs") else [str(p) for p in get_output_dirs()]
            default_dir = mp.get("default_output_dir") if isinstance(mp.get("default_output_dir"), str) and mp.get("default_output_dir") in dirs else dirs[0]
            model_dir = mp.get("model_dir") if isinstance(mp.get("model_dir"), str) and mp.get("model_dir").strip() else str(get_model_dir())
            device = mp.get("inference_device") if isinstance(mp.get("inference_device"), str) else None
            try:
                update_settings(dirs, default_dir, model_dir, inference_device=device)
            except ValueError:
                update_settings(dirs, default_dir, model_dir)
                warnings.append("Saved inference device is unavailable on this machine and was left unchanged.")
            applied["machine_paths"] = True
        except (OSError, ValueError) as exc:
            warnings.append(f"Machine paths could not be restored: {exc}")

    if "api_keys" in requested and isinstance(available.get("api_keys"), dict):
        ak = available["api_keys"]
        if isinstance(ak.get("lyrics_provider_keys"), dict):
            from app.services.lyrics.providers import PROVIDER_IDS

            safe_keys = {
                pid: vals
                for pid, vals in ak["lyrics_provider_keys"].items()
                if pid in PROVIDER_IDS and isinstance(vals, dict)
            }
            if safe_keys:
                update_lyrics_settings(keys=safe_keys)
        if isinstance(ak.get("google_translate_api_key"), str) and ak["google_translate_api_key"].strip():
            update_google_translate_api_key(ak["google_translate_api_key"])
        applied["api_keys"] = True

    return {"applied": applied, "warnings": warnings}