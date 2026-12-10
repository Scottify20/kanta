"""Shared song directory lookup helper for song routers."""
from pathlib import Path

from fastapi import HTTPException

from app.services.config.settings import find_song_directory


def locate_song(artist: str, album: str, title: str) -> tuple[Path, Path, int]:
    location = find_song_directory(artist, album, title)
    if location is None:
        raise HTTPException(status_code=404, detail="Song not found")
    return location
