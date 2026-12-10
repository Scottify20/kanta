"""Lyrics transliteration and Better Lyrics provider proxy routes."""
import asyncio
from typing import Optional

import httpx
from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, model_validator

from app.services.catalog import service as library
from app.services.config.settings import find_song_directory
from app.services.lyrics.service import (
    classify_lyrics_file,
    lyrics_locked,
    save_lyrics_result,
    saved_lyrics_files,
)
from app.services.media.metadata import sanitize_filename

router = APIRouter(prefix="/api/lyrics", tags=["Lyrics"])
blyrics_router = APIRouter(tags=["Lyrics"])

MAX_TEXTS = 300
MAX_TOTAL_CHARACTERS = 30_000
TRANSLITERATION_TIMEOUT_SECONDS = 20.0
MAX_CONCURRENT_TRANSLITERATIONS = 6
GOOGLE_WEB_URL = "https://translate.googleapis.com/translate_a/single"


class LyricsTransliterationRequest(BaseModel):
    texts: list[str] = Field(min_length=1, max_length=MAX_TEXTS)

    @model_validator(mode="after")
    def validate_total_characters(self):
        if sum(len(text) for text in self.texts) > MAX_TOTAL_CHARACTERS:
            raise ValueError("Lyrics exceed the transliteration size limit.")
        return self


def _romanized_line(payload: object) -> str | None:
    if not isinstance(payload, list) or not payload or not isinstance(payload[0], list):
        raise HTTPException(status_code=502, detail="Google Translate returned an invalid response.")
    parts = payload[0]
    if len(parts) < 2 or not isinstance(parts[1], list):
        return None

    part = parts[1]
    for index in (-2, 2):
        if (
            -len(part) <= index < len(part)
            and isinstance(part[index], str)
            and part[index].strip()
        ):
            return part[index].strip()
    return None


async def _transliterate_with_google(
    client: httpx.AsyncClient, texts: list[str]
) -> list[str | None]:
    semaphore = asyncio.Semaphore(MAX_CONCURRENT_TRANSLITERATIONS)

    async def transliterate(text: str) -> str | None:
        async with semaphore:
            response = await client.get(
                GOOGLE_WEB_URL,
                params={
                    "client": "gtx",
                    "sl": "auto",
                    "tl": "en",
                    "dt": ["rm", "t"],
                    "q": text,
                },
            )
        if response.status_code in (403, 429):
            raise HTTPException(status_code=429, detail="Google transliteration is rate-limited.")
        if response.status_code >= 400:
            raise HTTPException(status_code=502, detail="Google transliteration is unavailable.")
        return _romanized_line(response.json())

    return await asyncio.gather(*(transliterate(text) for text in texts))


@router.post("/transliterate")
async def transliterate_lyrics(
    request: LyricsTransliterationRequest,
) -> dict[str, list[str | None]]:
    try:
        async with httpx.AsyncClient(timeout=TRANSLITERATION_TIMEOUT_SECONDS) as client:
            transliterations = await _transliterate_with_google(client, request.texts)
    except HTTPException:
        raise
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="Could not reach Google transliteration.") from exc
    return {"transliterations": transliterations}


def _inspect_local_lyrics(artist: str, album: str, title: str):
    song_location = find_song_directory(artist, album, title)
    song_dir = song_location[0] if song_location else None
    local_lyrics_dir = song_dir / "lyrics" if song_dir else None
    local_files = saved_lyrics_files(local_lyrics_dir) if local_lyrics_dir else []
    word_ttml = next(
        (
            path
            for path in local_files
            if path.suffix.lower() == ".ttml" and classify_lyrics_file(path) == "word"
        ),
        None,
    )
    if word_ttml:
        return ("hit", {"ttml": word_ttml.read_text(encoding="utf-8"), "lrc": None}, song_dir, None)
    if local_lyrics_dir is not None and lyrics_locked(local_lyrics_dir):
        local_line = next(iter(local_files), None)
        if local_line is None:
            return ("locked_empty", None, song_dir, None)
        payload: dict[str, Optional[str]] = {"ttml": None, "lrc": None}
        payload["ttml" if local_line.suffix.lower() == ".ttml" else "lrc"] = (
            local_line.read_text(encoding="utf-8")
        )
        return ("hit", payload, song_dir, None)
    saved_line = next((path for path in local_files if classify_lyrics_file(path) == "line"), None)
    return ("fetch", None, song_dir, saved_line)


@blyrics_router.get("/api/blyrics/getLyrics")
async def get_better_lyrics(
    s: str,
    a: str,
    d: int = 1,
    al: Optional[str] = None,
):
    artist = sanitize_filename(a)
    album = sanitize_filename(al or "Unknown Album")
    title = sanitize_filename(s)
    state, local_payload, song_dir, saved_line = await asyncio.to_thread(
        _inspect_local_lyrics, artist, album, title
    )
    if state == "hit" and local_payload is not None:
        return local_payload
    if state == "locked_empty":
        raise HTTPException(status_code=404, detail="No lyrics available")

    params = {"s": s, "a": a, "d": d}
    if al:
        params["al"] = al
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            response = await client.get("https://lyrics-api.boidu.dev/getLyrics", params=params)
        data = response.json()
        saved_result = None
        if response.status_code == 200 and isinstance(data, dict) and song_dir is not None:
            def _persist():
                ldir = song_dir / "lyrics"
                ldir.mkdir(parents=True, exist_ok=True)
                res = save_lyrics_result(ldir, title, data.get("ttml"), data.get("lrc"))
                if res:
                    library.invalidate(song_dir)
                return res

            saved_result = await asyncio.to_thread(_persist)
        if saved_result:
            return JSONResponse(content=saved_result, status_code=response.status_code)
        if saved_line:
            text = await asyncio.to_thread(saved_line.read_text, "utf-8")
            payload: dict[str, Optional[str]] = {"ttml": None, "lrc": None}
            payload["ttml" if saved_line.suffix.lower() == ".ttml" else "lrc"] = text
            return JSONResponse(content=payload, status_code=response.status_code)
        return JSONResponse(content=data, status_code=response.status_code)
    except (httpx.HTTPError, ValueError) as exc:
        if saved_line:
            text = await asyncio.to_thread(saved_line.read_text, "utf-8")
            payload = {"ttml": None, "lrc": None}
            payload["ttml" if saved_line.suffix.lower() == ".ttml" else "lrc"] = text
            return payload
        raise HTTPException(status_code=502, detail=f"Lyrics provider request failed: {exc}") from exc
