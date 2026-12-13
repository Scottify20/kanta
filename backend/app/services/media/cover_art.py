"""Multi-provider album cover art search and validated download (iTunes, Deezer, MusicBrainz CAA)."""
from concurrent.futures import ThreadPoolExecutor, as_completed
import io
import logging
import re
import threading
import time
from pathlib import Path
from typing import Any, Optional
from urllib.parse import urljoin, urlsplit

import httpx
from PIL import Image, UnidentifiedImageError

from app.services.media.metadata import remove_title_annotations

logger = logging.getLogger("uvicorn")

USER_AGENT = "Kanta/1.0 (https://github.com/Scottify20/kanta)"
HEADERS = {"User-Agent": USER_AGENT}
TIMEOUT = 8.0
MAX_COVER_BYTES = 12 * 1024 * 1024
MAX_REDIRECTS = 5

ALLOWED_COVER_DOMAINS: tuple[str, ...] = (
    "mzstatic.com",
    "apple.com",
    "dzcdn.net",
    "deezer.com",
    "coverartarchive.org",
    "archive.org",
    "theaudiodb.com",
    "wikimedia.org",
)

_PROVIDER_MIN_INTERVAL: dict[str, float] = {
    "itunes": 0.30,
    "deezer": 0.25,
    "musicbrainz": 1.10,
}

_rate_lock = threading.Lock()
_last_request_at: dict[str, float] = {}
_http_lock = threading.Lock()
_http_client: Optional[httpx.Client] = None


def _client() -> httpx.Client:
    global _http_client
    with _http_lock:
        if _http_client is None or _http_client.is_closed:
            _http_client = httpx.Client(
                timeout=TIMEOUT,
                follow_redirects=False,
                limits=httpx.Limits(max_connections=16, max_keepalive_connections=8),
                headers=HEADERS,
            )
        return _http_client


def close_http_client() -> None:
    global _http_client
    with _http_lock:
        client = _http_client
        _http_client = None
    if client is not None and not client.is_closed:
        try:
            client.close()
        except Exception:
            pass


def _pace(provider: str) -> None:
    min_interval = _PROVIDER_MIN_INTERVAL.get(provider, 0.30)
    while True:
        with _rate_lock:
            now = time.monotonic()
            last = _last_request_at.get(provider, 0.0)
            wait = min_interval - (now - last)
            if wait <= 0:
                _last_request_at[provider] = now
                return
        time.sleep(min(wait, 1.2))


def _norm(text: str) -> str:
    return re.sub(r"[^\w]+", " ", text or "", flags=re.UNICODE).casefold().strip()


def _clean_unknown(value: str, *unknown_labels: str) -> str:
    cleaned = (value or "").strip()
    folded = cleaned.casefold()
    return "" if any(folded == label.casefold() for label in unknown_labels) else cleaned


def is_trusted_cover_url(url: str) -> bool:
    if not isinstance(url, str) or not url.strip():
        return False
    parsed = urlsplit(url.strip())
    host = (parsed.hostname or "").lower()
    return (
        parsed.scheme == "https"
        and parsed.port in (None, 443)
        and not parsed.username
        and not parsed.password
        and any(host == domain or host.endswith("." + domain) for domain in ALLOWED_COVER_DOMAINS)
    )


def _score_match(
    wanted_artist: str,
    wanted_album: str,
    wanted_title: str,
    cand_artist: str,
    cand_album: str,
    cand_title: str,
) -> float:
    wa = _norm(wanted_artist)
    wal = _norm(wanted_album)
    wt = _norm(wanted_title)
    ca = _norm(cand_artist)
    cal = _norm(cand_album)
    ct = _norm(cand_title)

    score = 0.0
    if wa:
        if ca == wa:
            score += 4.0
        elif ca and (wa in ca or ca in wa):
            score += 2.6
        else:
            return 0.0

    if wt and ct:
        if ct == wt:
            score += 4.0
        elif wt in ct or ct in wt:
            score += 2.5
        else:
            w_set = set(wt.split())
            c_set = set(ct.split())
            overlap = len(w_set & c_set) / max(1, len(w_set))
            if overlap >= 0.55:
                score += 2.2 * overlap

    if wal and cal:
        if cal == wal:
            score += 2.5
        elif wal in cal or cal in wal:
            score += 1.4

    return round(min(1.0, score / 9.5), 2)


def _search_itunes(artist: str, album: str, title: str, limit: int) -> list[dict[str, Any]]:
    clean_title = remove_title_annotations(title)
    clean_album = _clean_unknown(album, "Unknown Album", "MIDI Karaoke")
    clean_artist = _clean_unknown(artist, "Unknown Artist")
    term = " ".join(part for part in (clean_artist, clean_title or clean_album) if part).strip()
    if not term:
        return []

    entity = "song" if clean_title else "album"
    _pace("itunes")
    try:
        resp = _client().get(
            "https://itunes.apple.com/search",
            params={"term": term, "entity": entity, "limit": max(6, limit)},
            timeout=TIMEOUT,
        )
        if resp.status_code != 200:
            return []
        results = resp.json().get("results") or []
    except (httpx.HTTPError, ValueError):
        return []

    hits: list[dict[str, Any]] = []
    for item in results:
        art = item.get("artworkUrl100") or item.get("artworkUrl60")
        if not isinstance(art, str) or not art.startswith("https://"):
            continue
        hires = re.sub(r"\d+x\d+bb\.", "1200x1200bb.", art)
        preview = re.sub(r"\d+x\d+bb\.", "600x600bb.", art)
        if not is_trusted_cover_url(hires):
            continue
        cand_artist = (item.get("artistName") or "").strip()
        cand_album = (item.get("collectionName") or "").strip()
        cand_title = (item.get("trackName") or cand_album).strip()
        conf = _score_match(clean_artist, clean_album, clean_title, cand_artist, cand_album, cand_title)
        if conf < 0.35:
            continue
        hits.append({
            "url": hires,
            "preview_url": preview,
            "source": "iTunes",
            "artist": cand_artist,
            "album": cand_album,
            "title": cand_title,
            "confidence": conf,
            "width": 1200,
            "height": 1200,
        })
    return hits


def _search_deezer(artist: str, album: str, title: str, limit: int) -> list[dict[str, Any]]:
    clean_title = remove_title_annotations(title)
    clean_album = _clean_unknown(album, "Unknown Album", "MIDI Karaoke")
    clean_artist = _clean_unknown(artist, "Unknown Artist")
    query_parts = []
    if clean_artist:
        query_parts.append(f'artist:"{clean_artist}"')
    if clean_title:
        query_parts.append(f'track:"{clean_title}"')
    elif clean_album:
        query_parts.append(f'album:"{clean_album}"')
    query = " ".join(query_parts).strip()
    if not query:
        return []

    _pace("deezer")
    try:
        resp = _client().get(
            "https://api.deezer.com/search",
            params={"q": query, "limit": max(6, limit)},
            timeout=TIMEOUT,
        )
        if resp.status_code != 200:
            return []
        items = resp.json().get("data") or []
    except (httpx.HTTPError, ValueError):
        return []

    hits: list[dict[str, Any]] = []
    for item in items:
        album_obj = item.get("album") or {}
        artist_obj = item.get("artist") or {}
        hires = album_obj.get("cover_xl") or album_obj.get("cover_big")
        preview = album_obj.get("cover_big") or album_obj.get("cover_xl") or album_obj.get("cover_medium")
        dim = 1000 if album_obj.get("cover_xl") else 500
        if not isinstance(hires, str) or not is_trusted_cover_url(hires):
            continue
        cand_artist = (artist_obj.get("name") or "").strip()
        cand_album = (album_obj.get("title") or "").strip()
        cand_title = (item.get("title") or cand_album).strip()
        conf = _score_match(clean_artist, clean_album, clean_title, cand_artist, cand_album, cand_title)
        if conf < 0.35:
            continue
        hits.append({
            "url": hires,
            "preview_url": preview if isinstance(preview, str) and is_trusted_cover_url(preview) else hires,
            "source": "Deezer",
            "artist": cand_artist,
            "album": cand_album,
            "title": cand_title,
            "confidence": conf,
            "width": dim,
            "height": dim,
        })
    return hits


def _fetch_caa_front(mbid: str) -> Optional[tuple[str, str, Optional[int]]]:
    """Query Cover Art Archive metadata JSON for a release-group and return (hires_url, preview_url, dim)."""
    current_url = f"https://coverartarchive.org/release-group/{mbid}"
    try:
        for _ in range(MAX_REDIRECTS):
            if not is_trusted_cover_url(current_url):
                return None
            resp = _client().get(current_url, timeout=TIMEOUT, follow_redirects=False)
            if resp.is_redirect:
                loc = resp.headers.get("location")
                if not loc:
                    return None
                current_url = urljoin(current_url, loc)
                continue
            if resp.status_code != 200:
                return None
            images = resp.json().get("images") or []
            front = next((img for img in images if img.get("front")), None) or (images[0] if images else None)
            if not isinstance(front, dict):
                return None
            thumbs = front.get("thumbnails") or {}
            raw_hires = thumbs.get("1200") or front.get("image") or thumbs.get("large") or thumbs.get("500")
            raw_prev = thumbs.get("500") or thumbs.get("large") or thumbs.get("250") or thumbs.get("small") or raw_hires
            dim = 1200 if thumbs.get("1200") else (500 if (thumbs.get("500") or thumbs.get("large")) else None)
            if not isinstance(raw_hires, str):
                return None
            hires = raw_hires.replace("http://", "https://", 1)
            preview = (raw_prev if isinstance(raw_prev, str) else hires).replace("http://", "https://", 1)
            if is_trusted_cover_url(hires):
                return hires, (preview if is_trusted_cover_url(preview) else hires), dim
            return None
    except (httpx.HTTPError, ValueError):
        return None
    return None


def _search_musicbrainz(artist: str, album: str, title: str, limit: int) -> list[dict[str, Any]]:
    clean_title = remove_title_annotations(title)
    clean_album = _clean_unknown(album, "Unknown Album", "MIDI Karaoke")
    clean_artist = _clean_unknown(artist, "Unknown Artist")
    if not clean_artist and not clean_album and not clean_title:
        return []

    _pace("musicbrainz")
    candidates: list[tuple[str, str, str, str, float]] = []
    try:
        if clean_album:
            q_parts = [f'releasegroup:"{clean_album}"']
            if clean_artist:
                q_parts.append(f'artist:"{clean_artist}"')
            resp = _client().get(
                "https://musicbrainz.org/ws/2/release-group",
                params={"query": " AND ".join(q_parts), "fmt": "json", "limit": 4},
                timeout=TIMEOUT,
            )
            if resp.status_code == 200:
                for rg in resp.json().get("release-groups") or []:
                    mbid = rg.get("id")
                    if not mbid:
                        continue
                    rg_title = (rg.get("title") or "").strip()
                    credit = rg.get("artist-credit") or []
                    rg_artist = "".join(
                        (c.get("name") or (c.get("artist") or {}).get("name") or "") + (c.get("joinphrase") or "")
                        for c in credit
                        if isinstance(c, dict)
                    ).strip()
                    conf = _score_match(clean_artist, clean_album, clean_title, rg_artist, rg_title, rg_title)
                    if conf >= 0.35:
                        candidates.append((mbid, rg_artist, rg_title, clean_title or rg_title, conf))
        elif clean_title:
            q_parts = [f'recording:"{clean_title}"']
            if clean_artist:
                q_parts.append(f'artist:"{clean_artist}"')
            resp = _client().get(
                "https://musicbrainz.org/ws/2/recording",
                params={"query": " AND ".join(q_parts), "fmt": "json", "limit": 4},
                timeout=TIMEOUT,
            )
            if resp.status_code == 200:
                seen_rg: set[str] = set()
                for rec in resp.json().get("recordings") or []:
                    rec_title = (rec.get("title") or "").strip()
                    credit = rec.get("artist-credit") or []
                    rec_artist = "".join(
                        (c.get("name") or (c.get("artist") or {}).get("name") or "") + (c.get("joinphrase") or "")
                        for c in credit
                        if isinstance(c, dict)
                    ).strip()
                    for rel in rec.get("releases") or []:
                        rg = rel.get("release-group") or {}
                        mbid = rg.get("id")
                        if not mbid or mbid in seen_rg:
                            continue
                        seen_rg.add(mbid)
                        rel_album = (rel.get("title") or "").strip()
                        conf = _score_match(clean_artist, clean_album, clean_title, rec_artist, rel_album, rec_title)
                        if conf >= 0.4:
                            candidates.append((mbid, rec_artist, rel_album, rec_title, conf))
                            break
    except (httpx.HTTPError, ValueError):
        return []

    hits: list[dict[str, Any]] = []
    for mbid, cand_artist, cand_album, cand_title, conf in candidates[: min(3, limit)]:
        urls = _fetch_caa_front(mbid)
        if not urls:
            continue
        hires, preview, dim = urls
        hits.append({
            "url": hires,
            "preview_url": preview,
            "source": "MusicBrainz",
            "artist": cand_artist,
            "album": cand_album,
            "title": cand_title,
            "confidence": conf,
            "width": dim,
            "height": dim,
        })
    return hits


def _dedupe_and_rank(hits: list[dict[str, Any]], limit: int) -> list[dict[str, Any]]:
    source_rank = {"iTunes": 0, "Deezer": 1, "MusicBrainz": 2}
    hits.sort(key=lambda h: (-float(h.get("confidence") or 0), source_rank.get(str(h.get("source")), 9)))
    seen_urls: set[str] = set()
    seen_keys: set[tuple[str, str, str]] = set()
    deduped: list[dict[str, Any]] = []
    for hit in hits:
        url = hit["url"]
        key = (hit["source"], _norm(hit.get("artist") or ""), _norm(hit.get("album") or ""))
        if url in seen_urls or (key[2] and key in seen_keys):
            continue
        seen_urls.add(url)
        seen_keys.add(key)
        deduped.append(hit)
        if len(deduped) >= limit:
            break
    return deduped


def search_cover_candidates(
    artist: str,
    album: str,
    title: str,
    *,
    limit: int = 8,
    include_musicbrainz: bool = True,
) -> list[dict[str, Any]]:
    """Query cover providers concurrently and return ranked, deduplicated candidates."""
    tasks = [_search_itunes, _search_deezer]
    if include_musicbrainz:
        tasks.append(_search_musicbrainz)

    all_hits: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=len(tasks), thread_name_prefix="kanta-cover") as pool:
        futures = [pool.submit(fn, artist, album, title, limit) for fn in tasks]
        for fut in as_completed(futures):
            try:
                all_hits.extend(fut.result())
            except Exception as exc:
                logger.debug("[CoverArt] Provider lookup error: %s", exc)

    return _dedupe_and_rank(all_hits, limit)


def find_best_cover_candidate(
    artist: str,
    album: str,
    title: str,
    *,
    min_confidence: float = 0.55,
) -> Optional[dict[str, Any]]:
    """Fast tiered lookup for batch/auto-fetch: tries iTunes+Deezer first, falls back to MusicBrainz."""
    fast_hits = search_cover_candidates(artist, album, title, limit=4, include_musicbrainz=False)
    if fast_hits and float(fast_hits[0]["confidence"]) >= min_confidence:
        return fast_hits[0]

    mb_hits = _search_musicbrainz(artist, album, title, limit=3)
    combined = _dedupe_and_rank([*fast_hits, *mb_hits], limit=4)
    if combined and float(combined[0]["confidence"]) >= min_confidence:
        return combined[0]
    return None


def download_cover_jpeg(url: str, client: Optional[httpx.Client] = None) -> Optional[bytes]:
    """Download an artwork URL with per-hop HTTPS allowlist validation, byte cap, and JPEG normalization."""
    active_client = client or _client()
    current_url = url.strip()
    try:
        for _ in range(MAX_REDIRECTS):
            if not is_trusted_cover_url(current_url):
                return None
            with active_client.stream("GET", current_url, timeout=12.0, follow_redirects=False) as resp:
                if resp.is_redirect:
                    location = resp.headers.get("location")
                    if not location:
                        return None
                    current_url = urljoin(current_url, location)
                    continue
                resp.raise_for_status()
                buf = bytearray()
                for chunk in resp.iter_bytes(chunk_size=64 * 1024):
                    buf.extend(chunk)
                    if len(buf) > MAX_COVER_BYTES:
                        return None
                raw = bytes(buf)
                with Image.open(io.BytesIO(raw)) as image:
                    image.load()
                    if image.format == "JPEG":
                        return raw
                    out = io.BytesIO()
                    image.convert("RGB").save(out, format="JPEG", quality=92)
                    return out.getvalue()
        return None
    except (httpx.HTTPError, UnidentifiedImageError, OSError, Image.DecompressionBombError):
        return None


def fetch_and_save_cover(song_dir: Path, artist: str, album: str, title: str) -> bool:
    """Best-effort cover art fallback during separation when the source audio lacks embedded art."""
    covers_dir = song_dir / "covers"
    cover_path = covers_dir / "cover.jpg"
    if cover_path.is_file() and cover_path.stat().st_size > 0:
        return True
    try:
        candidate = find_best_cover_candidate(artist, album, title, min_confidence=0.60)
        if not candidate:
            return False
        jpeg = download_cover_jpeg(candidate["url"])
        if not jpeg:
            return False
        covers_dir.mkdir(parents=True, exist_ok=True)
        cover_path.write_bytes(jpeg)
        logger.info("[CoverArt] Auto-fetched cover from %s for: %s", candidate["source"], title)
        return True
    except Exception as exc:
        logger.debug("[CoverArt] Auto-fetch skipped for '%s': %s", title, exc)
        return False