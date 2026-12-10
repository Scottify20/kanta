"""Read/write extended tags and cover art for MP3 (ID3), FLAC, and Opus (VorbisComment) files."""
import base64
import re
from pathlib import Path
from typing import Any, Optional

from mutagen.flac import FLAC, Picture, error as FLACError
from mutagen.id3 import (
    APIC,
    COMM,
    ID3,
    ID3NoHeaderError,
    TALB,
    TBPM,
    TCOM,
    TCON,
    TDRC,
    TKEY,
    TIT2,
    TPE1,
    TPE2,
    TPOS,
    TRCK,
    TXXX,
)
from mutagen.oggopus import OggOpus

from app.services.media.audio_file import read_audio_file

AUDIO_SUFFIXES = {".mp3", ".flac", ".opus"}

_STEM_SUFFIX_RE = re.compile(
    r"\s*[\(\[]\s*(?:"
    r"lead\s+vocals?"
    r"|backing\s+vocals?"
    r"|background\s+vocals?"
    r"|no\s+vocals?"
    r"|vocals?"
    r"|instrumental"
    r"|drums"
    r"|bass"
    r"|guitar"
    r"|piano"
    r"|other"
    r")\s*[\)\]]\s*$",
    re.IGNORECASE,
)

EXTENDED_FIELDS = (
    "album_artist",
    "year",
    "genre",
    "track_number",
    "disc_number",
    "comment",
    "composer",
    "bpm",
    "musical_key",
    "replaygain_track_gain",
    "replaygain_track_peak",
    "replaygain_album_gain",
    "replaygain_album_peak",
)

_SIMPLE_FRAMES = {"artist": TPE1, "album": TALB, "title": TIT2}
_ID3_FRAMES = {
    "album_artist": TPE2,
    "year": TDRC,
    "genre": TCON,
    "track_number": TRCK,
    "disc_number": TPOS,
    "composer": TCOM,
    "bpm": TBPM,
    "musical_key": TKEY,
}
_VORBIS_KEYS = {
    "album_artist": "albumartist",
    "year": "date",
    "genre": "genre",
    "track_number": "tracknumber",
    "disc_number": "discnumber",
    "comment": "comment",
    "composer": "composer",
    "bpm": "bpm",
    "musical_key": "initialkey",
    "replaygain_track_gain": "replaygain_track_gain",
    "replaygain_track_peak": "replaygain_track_peak",
    "replaygain_album_gain": "replaygain_album_gain",
    "replaygain_album_peak": "replaygain_album_peak",
}
_TXXX_DESCS = {
    "replaygain_track_gain": "REPLAYGAIN_TRACK_GAIN",
    "replaygain_track_peak": "REPLAYGAIN_TRACK_PEAK",
    "replaygain_album_gain": "REPLAYGAIN_ALBUM_GAIN",
    "replaygain_album_peak": "REPLAYGAIN_ALBUM_PEAK",
}


def strip_stem_suffix(title: Optional[str]) -> Optional[str]:
    """Strip trailing stem tags like '(Backing Vocals)', '(Lead Vocals)', or '(Instrumental)'."""
    if not title:
        return title
    raw = str(title).strip()
    cleaned = _STEM_SUFFIX_RE.sub("", raw).strip()
    return cleaned or raw


def _first_number(value: Any) -> Optional[float]:
    match = re.search(r"-?\d+(?:\.\d+)?", str(value)) if value is not None else None
    return float(match.group()) if match else None


def _normalize(field: str, raw: Any) -> Any:
    if raw is None or str(raw).strip() == "":
        return None
    if field == "year":
        match = re.search(r"\d{4}", str(raw))
        return int(match.group()) if match else None
    if field in {"track_number", "disc_number"}:
        number = _first_number(raw)
        return int(number) if number is not None else None
    if field == "bpm":
        number = _first_number(raw)
        if number is None:
            return None
        return int(number) if number == int(number) else round(number, 2)
    if field.startswith("replaygain_"):
        return _first_number(raw)
    return str(raw).strip()


def _extract_vorbis_extended(audio: Any) -> dict[str, Any]:
    result: dict[str, Any] = {field: None for field in EXTENDED_FIELDS}
    for field, key in _VORBIS_KEYS.items():
        values = audio.get(key)
        if field == "musical_key" and not values:
            values = audio.get("key")
        if field == "comment" and not values:
            values = audio.get("description")
        if values:
            result[field] = _normalize(field, values[0])
    return result


def _extract_id3_extended(tags: ID3) -> dict[str, Any]:
    result: dict[str, Any] = {field: None for field in EXTENDED_FIELDS}
    for field, frame_cls in _ID3_FRAMES.items():
        frame = tags.get(frame_cls.__name__)
        if frame is not None and frame.text:
            result[field] = _normalize(field, str(frame.text[0]))
    if result["musical_key"] is None:
        for frame in tags.getall("TXXX"):
            if frame.desc.casefold() in {"key", "initialkey", "musicalkey"} and frame.text:
                result["musical_key"] = _normalize("musical_key", frame.text[0])
                break
    comments = tags.getall("COMM")
    if comments and comments[0].text:
        result["comment"] = _normalize("comment", comments[0].text[0])
    for field, desc in _TXXX_DESCS.items():
        for frame in tags.getall("TXXX"):
            if frame.desc.upper() == desc and frame.text:
                result[field] = _normalize(field, frame.text[0])
                break
    return result


def read_audio_summary(path: Path) -> tuple[dict[str, Any], dict[str, Optional[str]], Optional[float]]:
    """Single-open helper returning (extended_tags, display_names, duration_seconds)."""
    tags: dict[str, Any] = {field: None for field in EXTENDED_FIELDS}
    names: dict[str, Optional[str]] = {"title": None, "artist": None, "album": None}
    duration: Optional[float] = None
    try:
        suffix = path.suffix.lower()
        if suffix == ".flac":
            audio = FLAC(path)
            duration = float(audio.info.length) if audio.info else None
            tags = _extract_vorbis_extended(audio)
            for key in names:
                values = audio.get(key)
                if values and str(values[0]).strip():
                    names[key] = str(values[0]).strip()
            names["title"] = strip_stem_suffix(names["title"])
            return tags, names, duration
        if suffix == ".opus":
            audio = OggOpus(path)
            duration = float(audio.info.length) if audio.info else None
            tags = _extract_vorbis_extended(audio)
            for key in names:
                values = audio.get(key)
                if values and str(values[0]).strip():
                    names[key] = str(values[0]).strip()
            names["title"] = strip_stem_suffix(names["title"])
            return tags, names, duration

        audio = read_audio_file(path)
        if audio is None:
            return tags, names, None
        duration = float(audio.info.length) if audio.info else None
        if isinstance(audio.tags, ID3):
            tags = _extract_id3_extended(audio.tags)
            for key, frame_cls in _SIMPLE_FRAMES.items():
                frame = audio.tags.get(frame_cls.__name__)
                if frame is not None and frame.text and str(frame.text[0]).strip():
                    names[key] = str(frame.text[0]).strip()
        elif audio.tags:
            tags = _extract_vorbis_extended(audio.tags)
            for key in names:
                values = audio.tags.get(key)
                if values and str(values[0]).strip():
                    names[key] = str(values[0]).strip()
        names["title"] = strip_stem_suffix(names["title"])
    except Exception:
        pass
    return tags, names, duration


def read_tags(path: Path) -> dict[str, Any]:
    """Return the extended tag fields (None when absent) for a single audio file."""
    return read_audio_summary(path)[0]


def read_display_names(path: Path) -> dict[str, Optional[str]]:
    """Return the real title/artist/album tags (with any trailing stem suffix removed)."""
    return read_audio_summary(path)[1]


def read_duration(path: Path) -> Optional[float]:
    try:
        audio = read_audio_file(path)
        return float(audio.info.length) if audio and audio.info else None
    except Exception:
        return None


def format_field(field: str, value: Any) -> str:
    if field in {"replaygain_track_gain", "replaygain_album_gain"}:
        return f"{float(value):.2f} dB"
    if field.endswith("_peak"):
        return f"{float(value):.6f}"
    if field == "bpm":
        number = float(value)
        return str(int(number)) if number == int(number) else str(number)
    return str(value)


def write_tags(path: Path, updates: dict[str, Any]) -> None:
    """Apply updates. Keys: artist/album/title plus EXTENDED_FIELDS; None removes the tag."""
    if not updates:
        return
    suffix = path.suffix.lower()
    if suffix == ".flac":
        _write_vorbis(FLAC(path), updates)
    elif suffix == ".opus":
        _write_vorbis(OggOpus(path), updates)
    else:
        _write_id3(path, updates)


def _write_id3(path: Path, updates: dict[str, Any]) -> None:
    try:
        tags = ID3(path)
    except ID3NoHeaderError:
        tags = ID3()
    for field, value in updates.items():
        if field in _SIMPLE_FRAMES:
            if value is not None:
                frame_cls = _SIMPLE_FRAMES[field]
                tags.setall(frame_cls.__name__, [frame_cls(encoding=3, text=[str(value)])])
        elif field == "musical_key":
            tags.delall("TKEY")
            for frame in list(tags.getall("TXXX")):
                if frame.desc.casefold() in {"key", "initialkey", "musicalkey"}:
                    tags.delall(frame.HashKey)
            if value is not None:
                tags.add(TKEY(encoding=3, text=[str(value)]))
        elif field in _ID3_FRAMES:
            frame_cls = _ID3_FRAMES[field]
            tags.delall(frame_cls.__name__)
            if value is not None:
                tags.add(frame_cls(encoding=3, text=[format_field(field, value)]))
        elif field == "comment":
            tags.delall("COMM")
            if value is not None:
                tags.add(COMM(encoding=3, lang="eng", desc="", text=[str(value)]))
        elif field in _TXXX_DESCS:
            desc = _TXXX_DESCS[field]
            for frame in list(tags.getall("TXXX")):
                if frame.desc.upper() == desc:
                    tags.delall(frame.HashKey)
            if value is not None:
                tags.add(TXXX(encoding=3, desc=desc, text=[format_field(field, value)]))
    tags.save(path)


def _write_vorbis(audio: Any, updates: dict[str, Any]) -> None:
    for field, value in updates.items():
        key = field if field in _SIMPLE_FRAMES else _VORBIS_KEYS.get(field)
        if key is None:
            continue
        if value is None:
            if key in audio:
                del audio[key]
        else:
            audio[key] = [format_field(field, value)]
    audio.save()


def get_basic_tag(path: Path, key: str) -> Optional[str]:
    try:
        suffix = path.suffix.lower()
        if suffix == ".flac":
            values = FLAC(path).get(key)
            return str(values[0]) if values else None
        if suffix == ".opus":
            values = OggOpus(path).get(key)
            return str(values[0]) if values else None
        frame = ID3(path).get(_SIMPLE_FRAMES[key].__name__)
        return str(frame.text[0]) if frame is not None and frame.text else None
    except Exception:
        return None


def detect_mime(data: bytes) -> str:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "image/webp"
    return "image/jpeg"


def encode_vorbis_picture(image_data: bytes, mime: Optional[str] = None, desc: str = "Cover") -> str:
    picture = Picture()
    picture.type = 3
    picture.mime = mime or detect_mime(image_data)
    picture.desc = desc
    picture.data = image_data
    return base64.b64encode(picture.write()).decode("ascii")


def decode_vorbis_picture(encoded: str) -> Optional[bytes]:
    try:
        raw = base64.b64decode(encoded)
        return Picture(raw).data
    except (ValueError, TypeError, FLACError):
        return None


def embed_cover(path: Path, image_data: bytes) -> None:
    """Replace any embedded pictures with the given image."""
    mime = detect_mime(image_data)
    suffix = path.suffix.lower()
    if suffix == ".flac":
        audio = FLAC(path)
        audio.clear_pictures()
        picture = Picture()
        picture.type = 3
        picture.mime = mime
        picture.desc = "Cover"
        picture.data = image_data
        audio.add_picture(picture)
        audio.save()
        return
    if suffix == ".opus":
        audio = OggOpus(path)
        audio["metadata_block_picture"] = [encode_vorbis_picture(image_data, mime=mime)]
        audio.save()
        return
    try:
        tags = ID3(path)
    except ID3NoHeaderError:
        tags = ID3()
    tags.delall("APIC")
    tags.add(APIC(encoding=3, mime=mime, type=3, desc="Cover", data=image_data))
    tags.save(path)


def remove_cover(path: Path) -> None:
    suffix = path.suffix.lower()
    if suffix == ".flac":
        audio = FLAC(path)
        audio.clear_pictures()
        audio.save()
        return
    if suffix == ".opus":
        audio = OggOpus(path)
        if "metadata_block_picture" in audio:
            del audio["metadata_block_picture"]
        audio.save()
        return
    try:
        tags = ID3(path)
    except ID3NoHeaderError:
        return
    tags.delall("APIC")
    tags.save(path)


def audio_files(song_dir: Path) -> list[Path]:
    return sorted(
        file
        for file in song_dir.rglob("*")
        if file.is_file() and file.suffix.lower() in AUDIO_SUFFIXES
    )