"""Artist biography and photo lookup (TheAudioDB, Deezer, Wikipedia), multi-source photo search & upload."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import io
import json
import logging
import os
from pathlib import Path
import re
import threading
import time
import unicodedata
from typing import Any, Optional
from urllib.parse import urljoin, urlsplit

import httpx
from PIL import Image, ImageOps, UnidentifiedImageError

from app.services.core.fsutil import atomic_write_json
from app.services.media.metadata import sanitize_filename
from app.services.core.paths import DATA_DIR
from app.services.config.settings import get_output_dirs

logger = logging.getLogger("uvicorn")

CACHE_FILE = DATA_DIR / "artist_info.json"
PHOTO_DIR = DATA_DIR / "artist_photos"
FOUND_TTL_SECONDS = 30 * 24 * 3600
MISSING_TTL_SECONDS = 24 * 3600
TIMEOUT = 8.0
HEADERS = {"User-Agent": "Kanta/1.0 (https://github.com/Scottify20/kanta)"}
MUSIC_WORDS = re.compile(
    r"singer|band|musician|rapper|group|duo|trio|composer|songwriter|vocalist|dj\b|producer|pianist|guitarist|orchestra|boy band|girl group",
    re.IGNORECASE,
)

_lock = threading.Lock()
_photo_locks = tuple(threading.Lock() for _ in range(32))
PHOTO_SUFFIXES = (".jpg", ".jpeg", ".png", ".webp", ".gif")
PHOTO_FORMATS = {"JPEG": ".jpg", "PNG": ".png", "WEBP": ".webp", "GIF": ".gif"}
MAX_PHOTO_BYTES = 15 * 1024 * 1024
PHOTO_HOSTS = ("theaudiodb.com", "wikimedia.org", "dzcdn.net", "deezer.com", "mzstatic.com")


def _strip_diacritics(value: str) -> str:
    decomposed = unicodedata.normalize("NFKD", value or "")
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch))


def _key(name: str) -> str:
    """Canonical diacritic-insensitive, leading-'The'-insensitive artist lookup key."""
    s = _strip_diacritics(name).replace("\u2019", "'").replace("`", "'")
    s = re.sub(r"\s+", " ", s).strip().casefold()
    if s.startswith("the ") and len(s) > 4:
        s = s[4:].strip()
    return s


def _query_variants(name: str) -> list[str]:
    clean = re.sub(r"\s+", " ", (name or "")).strip()
    if not clean:
        return []
    out: list[str] = [clean]
    ascii_ver = _strip_diacritics(clean)
    if ascii_ver and ascii_ver.casefold() != clean.casefold():
        out.append(ascii_ver)
    if not clean.casefold().startswith("the "):
        with_the = f"The {clean}"
        if with_the not in out:
            out.append(with_the)
    return out


def _artist_dirs(folder: str) -> list[tuple[int, Path, Path]]:
    if not folder or folder in {".", ".."} or "/" in folder or "\\" in folder or "\x00" in folder:
        raise ValueError("Invalid artist folder")
    result = []
    for index, root in enumerate(get_output_dirs()):
        root = root.resolve()
        directory = root / folder
        if directory.is_dir() and not directory.is_symlink() and directory.resolve().parent == root:
            result.append((index, root, directory))
    return result


def _existing_photo(directory: Path) -> Optional[Path]:
    for suffix in PHOTO_SUFFIXES:
        photo = directory / f"artist{suffix}"
        if photo.is_file() and not photo.is_symlink():
            return photo
    return None


def _photo_id(name: str) -> str:
    return hashlib.sha256(_key(name).encode("utf-8")).hexdigest()


def artist_photo_path(photo_id: str) -> Optional[Path]:
    if not re.fullmatch(r"[a-f0-9]{64}", photo_id):
        return None
    for suffix in PHOTO_SUFFIXES:
        photo = PHOTO_DIR / f"{photo_id}{suffix}"
        if photo.is_file() and not photo.is_symlink():
            return photo
    return None


def _photo_url_with_version(photo_id: str, photo_path: Path, base_url: str) -> str:
    try:
        version = photo_path.stat().st_mtime_ns
    except OSError:
        version = int(time.time())
    prefix = base_url.rstrip("/") if base_url else ""
    return f"{prefix}/api/artists/photo/{photo_id}?v={version}"


def cached_artist_photo_info(name: str) -> Optional[tuple[str, int]]:
    """Fast local-only check returning `(photo_id, mtime_ns)` if an artist portrait is cached on disk."""
    key = _key(name)
    if not key or key in ("unknown artist", "various artists"):
        return None
    photo_id = _photo_id(name)
    photo = artist_photo_path(photo_id)
    if not photo:
        return None
    try:
        version = photo.stat().st_mtime_ns
    except OSError:
        version = int(time.time())
    return photo_id, version


def cached_artist_photo_url(name: str, base_url: str = "") -> Optional[str]:
    """Return the versioned artist photo endpoint URL if cached on disk, else `None`."""
    info = cached_artist_photo_info(name)
    if not info:
        return None
    photo_id, version = info
    prefix = base_url.rstrip("/") if base_url else ""
    return f"{prefix}/api/artists/photo/{photo_id}?v={version}"


def _download_photo(url: str) -> tuple[bytes, str]:
    for _ in range(6):
        parsed = urlsplit(url)
        host = (parsed.hostname or "").lower()
        if (
            parsed.scheme != "https"
            or parsed.port not in (None, 443)
            or parsed.username
            or parsed.password
            or not any(host == allowed or host.endswith("." + allowed) for allowed in PHOTO_HOSTS)
        ):
            raise ValueError("Artist photo URL is not from a supported provider")
        with httpx.stream("GET", url, headers=HEADERS, timeout=TIMEOUT, follow_redirects=False) as response:
            if response.is_redirect:
                location = response.headers.get("location")
                if not location:
                    raise ValueError("Artist photo redirect has no location")
                url = urljoin(url, location)
                continue
            response.raise_for_status()
            payload = bytearray()
            for chunk in response.iter_bytes(chunk_size=64 * 1024):
                payload.extend(chunk)
                if len(payload) > MAX_PHOTO_BYTES:
                    raise ValueError("Artist photo exceeds size limit")
        data = bytes(payload)
        with Image.open(io.BytesIO(data)) as image:
            suffix = PHOTO_FORMATS.get(image.format or "")
            if not suffix:
                raise ValueError("Unsupported artist photo format")
            image.verify()
        return data, suffix
    raise ValueError("Too many artist photo redirects")


def _normalize_uploaded_photo(raw_bytes: bytes) -> tuple[bytes, str]:
    if len(raw_bytes) > MAX_PHOTO_BYTES:
        raise ValueError("Artist photo must be 15 MB or smaller")
    try:
        with Image.open(io.BytesIO(raw_bytes)) as raw_img:
            img = ImageOps.exif_transpose(raw_img)
            img.load()
            fmt = (raw_img.format or "").upper()
            if fmt in ("JPEG", "PNG", "WEBP") and img.width <= 2048 and img.height <= 2048 and img is raw_img:
                return raw_bytes, PHOTO_FORMATS[fmt]
            if img.width > 2048 or img.height > 2048:
                img.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
            out = io.BytesIO()
            if img.mode in ("RGBA", "LA", "P") and fmt in ("PNG", "WEBP"):
                img.convert("RGBA").save(out, format="WEBP", quality=90)
                return out.getvalue(), ".webp"
            img.convert("RGB").save(out, format="JPEG", quality=92, optimize=True)
            return out.getvalue(), ".jpg"
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise ValueError("Uploaded file is not a valid image") from exc


def _local_photo(
    name: str,
    folder: Optional[str],
    remote_url: Optional[str],
    base_url: str,
    *,
    suppress_auto: bool = False,
) -> Optional[str]:
    photo_id = _photo_id(name)
    with _photo_locks[int(photo_id[:8], 16) % len(_photo_locks)]:
        cached = artist_photo_path(photo_id)
        if cached is None and not suppress_auto:
            data: Optional[bytes] = None
            suffix = ""
            try:
                if folder and _key(sanitize_filename(name)) == _key(folder):
                    source = next(
                        (photo for _, _, directory in _artist_dirs(folder) if (photo := _existing_photo(directory))),
                        None,
                    )
                    if source:
                        data, suffix = source.read_bytes(), source.suffix.lower()
                if data is None and remote_url:
                    data, suffix = _download_photo(remote_url)
                if data:
                    PHOTO_DIR.mkdir(parents=True, exist_ok=True)
                    target = PHOTO_DIR / f"{photo_id}{suffix}"
                    try:
                        with target.open("xb") as file:
                            file.write(data)
                    except FileExistsError:
                        pass
                    except OSError as exc:
                        logger.warning("[Artist] Could not save photo for '%s': %s", name, exc)
                    cached = artist_photo_path(photo_id)
            except (OSError, ValueError, httpx.HTTPError, Image.DecompressionBombError) as exc:
                logger.warning("[Artist] Could not cache photo for '%s': %s", name, exc)
        return _photo_url_with_version(photo_id, cached, base_url) if cached else None


def _load() -> dict[str, Any]:
    try:
        data = json.loads(CACHE_FILE.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _save_cache_entry(key: str, data: dict[str, Any], *, extra: Optional[dict[str, Any]] = None) -> None:
    with _lock:
        cache = _load()
        entry: dict[str, Any] = {"ts": time.time(), "data": data}
        if extra:
            entry.update(extra)
        cache[key] = entry
        try:
            atomic_write_json(CACHE_FILE, cache, indent=None)
        except OSError as exc:
            logger.warning("[Artist] Could not write cache: %s", exc)


def _audiodb(name: str) -> dict[str, Optional[str]]:
    wanted = _key(name)
    for variant in _query_variants(name):
        response = httpx.get(
            "https://www.theaudiodb.com/api/v1/json/123/search.php",
            params={"s": variant},
            headers=HEADERS,
            timeout=TIMEOUT,
        )
        artists = (response.json().get("artists") or []) if response.status_code == 200 else []
        for artist in artists:
            if _key(artist.get("strArtist") or "") == wanted:
                return {
                    "bio": (artist.get("strBiographyEN") or "").strip() or None,
                    "photo": artist.get("strArtistThumb") or artist.get("strArtistFanart") or None,
                    "url": artist.get("strWebsite") or None,
                }
    return {}


def _wikipedia(name: str) -> dict[str, Optional[str]]:
    wanted = _key(name)
    for variant in _query_variants(name)[:2]:
        search = httpx.get(
            "https://en.wikipedia.org/w/api.php",
            params={
                "action": "query",
                "list": "search",
                "srsearch": f"{variant} musician band singer",
                "srlimit": 6,
                "format": "json",
            },
            headers=HEADERS,
            timeout=TIMEOUT,
        )
        if search.status_code != 200:
            continue
        for hit in search.json().get("query", {}).get("search", []):
            title = hit["title"]
            if _key(re.sub(r"\s*\(.*?\)$", "", title)) != wanted:
                continue
            page = httpx.get(
                f"https://en.wikipedia.org/api/rest_v1/page/summary/{title.replace(' ', '_')}",
                headers=HEADERS,
                timeout=TIMEOUT,
            )
            if page.status_code != 200:
                continue
            data = page.json()
            if not MUSIC_WORDS.search(f"{data.get('description', '')} {data.get('extract', '')[:300]}"):
                continue
            return {
                "bio": (data.get("extract") or "").strip() or None,
                "photo": (data.get("thumbnail") or {}).get("source"),
                "url": (data.get("content_urls") or {}).get("desktop", {}).get("page"),
            }
    return {}


def _deezer(name: str) -> dict[str, Optional[str]]:
    wanted = _key(name)
    for variant in _query_variants(name)[:2]:
        response = httpx.get(
            "https://api.deezer.com/search/artist",
            params={"q": variant, "limit": 8},
            headers=HEADERS,
            timeout=TIMEOUT,
        )
        items = response.json().get("data", []) if response.status_code == 200 else []
        for artist in items:
            if _key(artist.get("name") or "") == wanted:
                return {
                    "photo": artist.get("picture_xl") or artist.get("picture_big"),
                    "url": artist.get("link"),
                }
    return {}


def _lookup(name: str) -> dict[str, Any]:
    merged: dict[str, Any] = {"name": name, "bio": None, "photo_url": None, "source_url": None, "sources": []}
    for label, provider in (("TheAudioDB", _audiodb), ("Deezer", _deezer), ("Wikipedia", _wikipedia)):
        try:
            found = provider(name)
        except Exception as exc:
            logger.warning("[Artist] %s lookup failed for '%s': %s", label, name, exc)
            continue
        if not found:
            continue
        if found.get("bio") and not merged["bio"]:
            merged["bio"] = found["bio"]
            merged["source_url"] = found.get("url")
            merged["sources"].append(label)
        if found.get("photo") and not merged["photo_url"]:
            merged["photo_url"] = found["photo"]
            if label not in merged["sources"]:
                merged["sources"].append(label)
        if merged["bio"] and merged["photo_url"]:
            break
    return merged


# ---------------------------------------------------------------------------
# Multi-Source Artist Photo Search & Manual Upload / Apply
# ---------------------------------------------------------------------------

def _search_audiodb_photos(name: str) -> list[dict[str, Any]]:
    wanted = _key(name)
    seen_urls: set[str] = set()
    out: list[dict[str, Any]] = []
    for variant in _query_variants(name):
        try:
            resp = httpx.get(
                "https://www.theaudiodb.com/api/v1/json/123/search.php",
                params={"s": variant},
                headers=HEADERS,
                timeout=TIMEOUT,
            )
            artists = (resp.json().get("artists") or []) if resp.status_code == 200 else []
        except (httpx.HTTPError, ValueError):
            continue
        for artist in artists:
            a_name = (artist.get("strArtist") or "").strip()
            exact = _key(a_name) == wanted
            fields = (
                ("strArtistThumb", "Portrait", 1.0),
                ("strArtistFanart", "Fanart", 0.9),
                ("strArtistFanart2", "Fanart 2", 0.85),
                ("strArtistFanart3", "Fanart 3", 0.8),
            )
            for field, kind_label, weight in fields:
                url = (artist.get(field) or "").strip()
                if not url.startswith("https://") or url in seen_urls:
                    continue
                seen_urls.add(url)
                out.append({
                    "id": f"audiodb:{hashlib.sha1(url.encode()).hexdigest()[:10]}",
                    "url": url,
                    "preview_url": f"{url}/preview" if field == "strArtistThumb" else url,
                    "source": "TheAudioDB",
                    "artist": a_name or name,
                    "label": kind_label,
                    "confidence": round((0.96 if exact else 0.72) * weight, 2),
                })
        if out:
            break
    return out


def _search_deezer_photos(name: str) -> list[dict[str, Any]]:
    wanted = _key(name)
    seen_urls: set[str] = set()
    out: list[dict[str, Any]] = []
    for variant in _query_variants(name)[:2]:
        try:
            resp = httpx.get(
                "https://api.deezer.com/search/artist",
                params={"q": variant, "limit": 8},
                headers=HEADERS,
                timeout=TIMEOUT,
            )
            items = resp.json().get("data", []) if resp.status_code == 200 else []
        except (httpx.HTTPError, ValueError):
            continue
        for item in items:
            a_name = (item.get("name") or "").strip()
            url = (item.get("picture_xl") or item.get("picture_big") or "").strip()
            preview = (item.get("picture_medium") or item.get("picture_big") or url).strip()
            if not url.startswith("https://") or url in seen_urls:
                continue
            seen_urls.add(url)
            exact = _key(a_name) == wanted
            partial = wanted in _key(a_name) or _key(a_name) in wanted
            if not exact and not partial and len(out) >= 4:
                continue
            out.append({
                "id": f"deezer:{item.get('id') or len(out)}",
                "url": url,
                "preview_url": preview,
                "source": "Deezer",
                "artist": a_name or name,
                "label": "Portrait",
                "confidence": 0.94 if exact else (0.76 if partial else 0.58),
            })
        if any(c["confidence"] >= 0.9 for c in out):
            break
    return out


def _search_wikipedia_photos(name: str) -> list[dict[str, Any]]:
    wanted = _key(name)
    seen_urls: set[str] = set()
    out: list[dict[str, Any]] = []
    for variant in _query_variants(name)[:2]:
        try:
            search = httpx.get(
                "https://en.wikipedia.org/w/api.php",
                params={
                    "action": "query",
                    "list": "search",
                    "srsearch": f"{variant} musician band singer",
                    "srlimit": 5,
                    "format": "json",
                },
                headers=HEADERS,
                timeout=TIMEOUT,
            )
            if search.status_code != 200:
                continue
            hits = search.json().get("query", {}).get("search", [])
        except (httpx.HTTPError, ValueError):
            continue

        for hit in hits:
            title = str(hit.get("title") or "").strip()
            if not title:
                continue
            clean_t = re.sub(r"\s*\(.*?\)$", "", title)
            exact = _key(clean_t) == wanted
            if not exact and wanted not in _key(clean_t):
                continue
            try:
                page = httpx.get(
                    f"https://en.wikipedia.org/api/rest_v1/page/summary/{title.replace(' ', '_')}",
                    headers=HEADERS,
                    timeout=TIMEOUT,
                )
                if page.status_code != 200:
                    continue
                data = page.json()
            except (httpx.HTTPError, ValueError):
                continue
            if not MUSIC_WORDS.search(f"{data.get('description', '')} {data.get('extract', '')[:300]}"):
                continue
            thumb = (data.get("thumbnail") or {}).get("source") or ""
            orig = (data.get("originalimage") or {}).get("source") or thumb
            if not orig.startswith("https://") or orig in seen_urls:
                continue
            seen_urls.add(orig)
            out.append({
                "id": f"wikipedia:{hashlib.sha1(orig.encode()).hexdigest()[:10]}",
                "url": orig,
                "preview_url": thumb or orig,
                "source": "Wikipedia",
                "artist": clean_t,
                "label": "Wiki photo",
                "confidence": 0.9 if exact else 0.72,
            })
        if out:
            break
    return out


def search_artist_photo_candidates(
    name: str,
    *,
    sources: Optional[list[str]] = None,
    limit: int = 12,
) -> list[dict[str, Any]]:
    clean = name.strip()
    if not clean or _key(clean) in ("unknown artist", "various artists"):
        return []

    allowed = {s.strip().lower() for s in (sources or ["deezer", "audiodb", "wikipedia"])}
    jobs: list[tuple[str, Any]] = []
    if "deezer" in allowed:
        jobs.append(("Deezer", _search_deezer_photos))
    if "audiodb" in allowed or "theaudiodb" in allowed:
        jobs.append(("TheAudioDB", _search_audiodb_photos))
    if "wikipedia" in allowed:
        jobs.append(("Wikipedia", _search_wikipedia_photos))
    if not jobs:
        return []

    collected: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=len(jobs)) as pool:
        futures = {pool.submit(fn, clean): label for label, fn in jobs}
        for fut in as_completed(futures):
            try:
                collected.extend(fut.result())
            except Exception as exc:
                logger.debug("[ArtistPhotoSearch] %s failed: %s", futures[fut], exc)

    seen: set[str] = set()
    unique: list[dict[str, Any]] = []
    for item in collected:
        u = str(item.get("url") or "")
        if not u or u in seen:
            continue
        seen.add(u)
        unique.append(item)

    unique.sort(key=lambda item: float(item.get("confidence") or 0.0), reverse=True)
    return unique[:limit]


def _write_artist_photo_locked(photo_id: str, data: bytes, suffix: str) -> Path:
    PHOTO_DIR.mkdir(parents=True, exist_ok=True)
    target = PHOTO_DIR / f"{photo_id}{suffix}"
    tmp = PHOTO_DIR / f".{photo_id}.{os.getpid()}.{threading.get_ident()}{suffix}"
    tmp.write_bytes(data)
    try:
        for ext in PHOTO_SUFFIXES:
            existing = PHOTO_DIR / f"{photo_id}{ext}"
            if existing != target and existing.exists():
                existing.unlink(missing_ok=True)
        os.replace(tmp, target)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise
    return target


def save_artist_photo_bytes(name: str, raw_bytes: bytes, base_url: str = "") -> dict[str, Any]:
    clean = name.strip()
    key = _key(clean)
    if not key:
        raise ValueError("Artist name is required")
    data, suffix = _normalize_uploaded_photo(raw_bytes)
    photo_id = _photo_id(clean)

    with _photo_locks[int(photo_id[:8], 16) % len(_photo_locks)]:
        saved_path = _write_artist_photo_locked(photo_id, data, suffix)

    local_url = _photo_url_with_version(photo_id, saved_path, base_url)
    with _lock:
        cache = _load()
        prev_data = dict((cache.get(key) or {}).get("data") or {})
    merged = {
        "name": prev_data.get("name") or clean,
        "bio": prev_data.get("bio"),
        "photo_url": local_url,
        "source_url": prev_data.get("source_url"),
        "sources": prev_data.get("sources") or [],
    }
    _save_cache_entry(key, {**merged, "photo_url": None}, extra={"custom_photo": True, "photo_removed": False})
    return merged


def apply_artist_photo_url(name: str, url: str, base_url: str = "") -> dict[str, Any]:
    clean = name.strip()
    key = _key(clean)
    if not key:
        raise ValueError("Artist name is required")
    data, suffix = _download_photo(url)
    photo_id = _photo_id(clean)

    with _photo_locks[int(photo_id[:8], 16) % len(_photo_locks)]:
        saved_path = _write_artist_photo_locked(photo_id, data, suffix)

    local_url = _photo_url_with_version(photo_id, saved_path, base_url)
    with _lock:
        cache = _load()
        prev_data = dict((cache.get(key) or {}).get("data") or {})
    merged = {
        "name": prev_data.get("name") or clean,
        "bio": prev_data.get("bio"),
        "photo_url": local_url,
        "source_url": prev_data.get("source_url"),
        "sources": prev_data.get("sources") or [],
    }
    _save_cache_entry(key, {**merged, "photo_url": url}, extra={"custom_photo": True, "photo_removed": False})
    return merged


def clear_artist_photo(name: str) -> dict[str, Any]:
    clean = name.strip()
    key = _key(clean)
    if not key:
        raise ValueError("Artist name is required")
    photo_id = _photo_id(clean)

    with _photo_locks[int(photo_id[:8], 16) % len(_photo_locks)]:
        for ext in PHOTO_SUFFIXES:
            (PHOTO_DIR / f"{photo_id}{ext}").unlink(missing_ok=True)

    with _lock:
        cache = _load()
        prev_data = dict((cache.get(key) or {}).get("data") or {})
    merged = {
        "name": prev_data.get("name") or clean,
        "bio": prev_data.get("bio"),
        "photo_url": None,
        "source_url": prev_data.get("source_url"),
        "sources": prev_data.get("sources") or [],
    }
    _save_cache_entry(key, merged, extra={"custom_photo": False, "photo_removed": True})
    return merged


def get_artist_info(name: str, folder: Optional[str] = None, base_url: str = "") -> dict[str, Any]:
    key = _key(name)
    if not key or key in ("unknown artist", "various artists"):
        return {"name": name, "bio": None, "photo_url": None, "source_url": None, "sources": []}

    now = time.time()
    with _lock:
        cache = _load()
    entry = cache.get(key)
    photo_removed = bool(entry.get("photo_removed")) if isinstance(entry, dict) else False
    custom_photo = bool(entry.get("custom_photo")) if isinstance(entry, dict) else False

    if entry and isinstance(entry.get("data"), dict):
        ttl = (
            FOUND_TTL_SECONDS
            if (entry["data"].get("bio") or entry["data"].get("photo_url") or custom_photo or photo_removed)
            else MISSING_TTL_SECONDS
        )
        data = entry["data"] if (now - float(entry.get("ts") or 0)) < ttl else None
    else:
        data = None

    if data is None:
        data = _lookup(name)
        _save_cache_entry(
            key,
            data,
            extra={"custom_photo": custom_photo, "photo_removed": photo_removed},
        )

    local_url = _local_photo(
        name,
        folder,
        None if photo_removed else data.get("photo_url"),
        base_url,
        suppress_auto=photo_removed,
    )
    if photo_removed:
        return {**data, "photo_url": None}
    if local_url:
        return {**data, "photo_url": local_url}
    return data