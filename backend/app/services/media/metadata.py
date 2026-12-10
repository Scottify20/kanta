import copy
import logging
import re
from pathlib import Path
from typing import Any, Optional

import mutagen
from mutagen.easyid3 import EasyID3, EasyID3KeyError
from mutagen.flac import FLAC, Picture
from mutagen.id3 import APIC, ID3, TXXX
from mutagen.oggopus import OggOpus

from app.services.core.paths import run_ffmpeg
from app.services.media.audio_file import read_audio_file
from app.services.config.settings import audio_extension, get_output_quality
from app.services.media.tagging import decode_vorbis_picture, detect_mime, embed_cover

_WINDOWS_RESERVED = {
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}
_LOSSLESS_SUFFIXES = {".flac", ".wav", ".wave", ".aif", ".aiff", ".alac", ".wv", ".ape"}
_LOSSLESS_MUTAGEN_TYPES = {"FLAC", "WAVE", "AIFF", "WavPack", "TrueAudio", "MonkeysAudio"}
_MP3_TIERS = (96, 128, 160, 192, 256, 320)
_OPUS_TIERS = (64, 96, 128, 160, 192)
MAX_NAME_LENGTH = 120
logger = logging.getLogger(__name__)


def _iter_tag_items(tags: Any) -> list[tuple[str, list[str]]]:
    """Safely iterate key/value pairs from Mutagen tag containers."""
    items_fn = getattr(tags, "items", None)
    if not callable(items_fn):
        return []
    raw_items: Any = items_fn()
    result: list[tuple[str, list[str]]] = []
    for key, values in raw_items:
        if isinstance(values, (list, tuple)):
            result.append((str(key), [str(v) for v in values]))
        elif values is not None:
            result.append((str(key), [str(values)]))
    return result


def sanitize_filename(name: str) -> str:
    """Makes a name safe as a single path component on Windows, macOS and Linux."""
    if not name:
        return "Unknown"
    sanitized = re.sub(r'[\\/*?:"<>|\x00-\x1f]', "_", str(name))
    sanitized = sanitized.strip(". ")
    if len(sanitized) > MAX_NAME_LENGTH:
        sanitized = sanitized[:MAX_NAME_LENGTH].rstrip(". ")
    if sanitized.split(".")[0].strip().upper() in _WINDOWS_RESERVED:
        sanitized = f"_{sanitized}"
    return sanitized


def _nearest_tier(kbps: int, tiers: tuple[int, ...], max_kbps: int) -> int:
    capped = min(kbps, max_kbps)
    for tier in tiers:
        if tier >= capped or tier >= max_kbps:
            return min(tier, max_kbps)
    return min(tiers[-1], max_kbps)


def _inspect_source_audio(input_file: Path, audio_info: Any = None) -> dict[str, Any]:
    """Detect whether the source audio is lossless and estimate its bitrate in kbps."""
    info_obj = audio_info if audio_info is not None else read_audio_file(input_file)
    suffix = input_file.suffix.lower()
    type_name = type(info_obj).__name__ if info_obj is not None else ""
    stream_info = getattr(info_obj, "info", None) if info_obj is not None else None
    codec = str(getattr(stream_info, "codec", "") or "").lower()
    bits_per_sample = getattr(stream_info, "bits_per_sample", None)
    raw_bitrate = getattr(stream_info, "bitrate", None)

    bitrate_kbps: Optional[int] = None
    if isinstance(raw_bitrate, (int, float)) and raw_bitrate > 0:
        bitrate_kbps = int(round(float(raw_bitrate) / 1000.0))
    elif stream_info is not None:
        length = getattr(stream_info, "length", None)
        if isinstance(length, (int, float)) and length > 1.0:
            try:
                size_bytes = input_file.stat().st_size
                if size_bytes > 0:
                    bitrate_kbps = int(round((size_bytes * 8.0) / float(length) / 1000.0))
            except OSError:
                pass

    is_lossless = (
        suffix in _LOSSLESS_SUFFIXES
        or type_name in _LOSSLESS_MUTAGEN_TYPES
        or "alac" in codec
        or "flac" in codec
        or "pcm" in codec
        or (suffix in (".m4a", ".mp4") and isinstance(bits_per_sample, int) and bits_per_sample >= 16 and not codec.startswith("mp4a"))
        or (bitrate_kbps is not None and bitrate_kbps >= 700)
    )
    return {
        "suffix": suffix,
        "lossless": is_lossless,
        "bitrate_kbps": bitrate_kbps,
    }


def resolve_effective_output_plan(
    input_file: Path,
    max_quality: Optional[str] = None,
    *,
    audio_info: Any = None,
) -> dict[str, Any]:
    """
    Treat configured output_quality as a MAX quality ceiling:
      - Lossless sources encode at the full selected quality (FLAC / Opus 192k / MP3 320k / etc.).
      - Lossy sources never upscale into FLAC or exceed their source bitrate, falling back cleanly
        to equivalent/source quality so storage isn't wasted without real fidelity gain.
    """
    configured = max_quality or get_output_quality()
    src = _inspect_source_audio(input_file, audio_info=audio_info)
    lossless: bool = src["lossless"]
    src_kbps: Optional[int] = src["bitrate_kbps"]
    src_suffix: str = src["suffix"]

    # Default (uncapped) targets per preset.
    default_ext = audio_extension(configured)
    if configured == "high":
        if lossless:
            return {
                "max_quality": configured,
                "effective_quality": "high",
                "ext": ".flac",
                "bitrate_kbps": None,
                "lossless_source": True,
                "source_bitrate_kbps": src_kbps,
                "capped_to_source": False,
            }
        # Lossy source with Max = FLAC -> avoid inflating into FLAC; match source codec/quality cleanly.
        if src_suffix == ".mp3":
            target_kbps = _nearest_tier(src_kbps, _MP3_TIERS, 320) if src_kbps else 320
            eff_quality = "low" if target_kbps <= 128 else "standard"
            return {
                "max_quality": configured,
                "effective_quality": eff_quality,
                "ext": ".mp3",
                "bitrate_kbps": target_kbps,
                "lossless_source": False,
                "source_bitrate_kbps": src_kbps,
                "capped_to_source": True,
            }
        # Non-MP3 lossy (AAC/M4A/Opus/OGG/WMA) -> transparent Opus capped at source bitrate.
        target_kbps = _nearest_tier(src_kbps, _OPUS_TIERS, 192) if src_kbps else 192
        eff_quality = "opus_compact" if target_kbps <= 128 else "opus_high"
        return {
            "max_quality": configured,
            "effective_quality": eff_quality,
            "ext": ".opus",
            "bitrate_kbps": target_kbps,
            "lossless_source": False,
            "source_bitrate_kbps": src_kbps,
            "capped_to_source": True,
        }

    if configured in ("opus_high", "opus_compact"):
        max_kbps = 128 if configured == "opus_compact" else 192
        if lossless or src_kbps is None:
            return {
                "max_quality": configured,
                "effective_quality": configured,
                "ext": ".opus",
                "bitrate_kbps": max_kbps,
                "lossless_source": lossless,
                "source_bitrate_kbps": src_kbps,
                "capped_to_source": False,
            }
        target_kbps = _nearest_tier(src_kbps, _OPUS_TIERS, max_kbps)
        eff_quality = "opus_compact" if target_kbps <= 128 else "opus_high"
        return {
            "max_quality": configured,
            "effective_quality": eff_quality,
            "ext": ".opus",
            "bitrate_kbps": target_kbps,
            "lossless_source": False,
            "source_bitrate_kbps": src_kbps,
            "capped_to_source": target_kbps < max_kbps,
        }

    if configured in ("standard", "low"):
        max_kbps = 128 if configured == "low" else 320
        if lossless or src_kbps is None:
            return {
                "max_quality": configured,
                "effective_quality": configured,
                "ext": ".mp3",
                "bitrate_kbps": max_kbps,
                "lossless_source": lossless,
                "source_bitrate_kbps": src_kbps,
                "capped_to_source": False,
            }
        # Modern codecs (Opus/AAC/OGG) carry ~1.3x perceptual density vs MP3; MP3 maps 1:1.
        equiv_mp3_kbps = src_kbps if src_suffix == ".mp3" else int(round(src_kbps * 1.3))
        target_kbps = _nearest_tier(equiv_mp3_kbps, _MP3_TIERS, max_kbps)
        eff_quality = "low" if target_kbps <= 128 else "standard"
        return {
            "max_quality": configured,
            "effective_quality": eff_quality,
            "ext": ".mp3",
            "bitrate_kbps": target_kbps,
            "lossless_source": False,
            "source_bitrate_kbps": src_kbps,
            "capped_to_source": target_kbps < max_kbps,
        }

    return {
        "max_quality": configured,
        "effective_quality": configured,
        "ext": default_ext,
        "bitrate_kbps": None,
        "lossless_source": lossless,
        "source_bitrate_kbps": src_kbps,
        "capped_to_source": False,
    }


def extract_raw_metadata(input_file: Path):
    """Read display/API metadata before a file enters the processing queue."""
    audio_info = read_audio_file(input_file)
    if audio_info is None:
        raise ValueError("The uploaded file is not a supported audio file.")
    raw_artist = "Unknown Artist"
    raw_album = "Unknown Album"
    raw_title = input_file.stem

    easy_audio = read_audio_file(input_file, easy=True)
    if easy_audio and easy_audio.tags:
        tags = easy_audio.tags

        def get_tag(name: str, fallback: str) -> str:
            value = tags.get(name) or tags.get(name.upper())
            if isinstance(value, list):
                value = value[0] if value else fallback
            return str(value).strip() if value else fallback

        raw_artist = get_tag("artist", raw_artist)
        raw_album = get_tag("album", raw_album)
        raw_title = get_tag("title", raw_title)

    return {
        "raw_artist": raw_artist,
        "raw_album": raw_album,
        "raw_title": raw_title,
        "artist": sanitize_filename(raw_artist),
        "album": sanitize_filename(raw_album),
        "title": sanitize_filename(raw_title),
    }


def remove_title_annotations(title: str) -> str:
    """Removes matched parentheses and brackets from title string for cleaner queries."""
    opening_to_closing = {"(": ")", "[": "]"}
    closing_characters = set(opening_to_closing.values())
    open_groups = []
    removable_ranges = []

    for index, character in enumerate(title):
        if character in opening_to_closing:
            open_groups.append((character, index))
        elif character in closing_characters and open_groups:
            opening, opening_index = open_groups[-1]
            if opening_to_closing[opening] == character:
                open_groups.pop()
                removable_ranges.append((opening_index, index))

    removable_indexes = {
        idx for start, end in removable_ranges for idx in range(start, end + 1)
    }
    cleaned = "".join(
        char for idx, char in enumerate(title) if idx not in removable_indexes
    )
    return re.sub(r"\s+", " ", cleaned).strip()


def extract_metadata_and_setup_dirs(input_file: Path, song_dir: Path):
    """Parses metadata, sanitizes path names, creates folder tree, and extracts cover art."""
    audio_info = read_audio_file(input_file)
    metadata = extract_raw_metadata(input_file)
    raw_artist, raw_album, raw_title = metadata["raw_artist"], metadata["raw_album"], metadata["raw_title"]
    artist, album, title = metadata["artist"], metadata["album"], metadata["title"]

    covers_dir, lyrics_dir, stems_dir = (
        song_dir / "covers",
        song_dir / "lyrics",
        song_dir / "stems",
    )
    for d in [covers_dir, lyrics_dir, stems_dir]:
        d.mkdir(parents=True, exist_ok=True)

    cover_path = covers_dir / "cover.jpg"
    if not cover_path.exists() and audio_info and audio_info.tags:
        if hasattr(audio_info, "pictures") and audio_info.pictures:
            cover_path.write_bytes(audio_info.pictures[0].data)
        elif "metadata_block_picture" in audio_info.tags and audio_info.tags["metadata_block_picture"]:
            raw_pic = decode_vorbis_picture(audio_info.tags["metadata_block_picture"][0])
            if raw_pic:
                cover_path.write_bytes(raw_pic)
        elif hasattr(audio_info.tags, "getall"):
            apic_frames = audio_info.tags.getall("APIC")
            if apic_frames:
                cover_path.write_bytes(apic_frames[0].data)
        elif "covr" in audio_info.tags and audio_info.tags["covr"]:
            cover_path.write_bytes(bytes(audio_info.tags["covr"][0]))

    return raw_artist, raw_album, raw_title, artist, album, title, stems_dir, cover_path


def convert_and_tag_stem(
    wav_path: Path,
    output_path: Path,
    artist: str,
    album: str,
    title: str,
    metadata_source: Path,
    cover_path: Path,
    *,
    bitrate_kbps: Optional[int] = None,
):
    """Converts a WAV stem to Opus/MP3/FLAC (capped to source quality), preserving metadata and cover art."""
    resolved_kbps = bitrate_kbps
    if resolved_kbps is None and output_path.suffix.lower() != ".flac" and metadata_source.is_file():
        plan = resolve_effective_output_plan(metadata_source)
        if plan["ext"] == output_path.suffix.lower():
            resolved_kbps = plan["bitrate_kbps"]

    cmd = [
        "-v",
        "error",
        "-y",
        "-i",
        str(wav_path),
        "-i",
        str(metadata_source),
        "-map",
        "0:a:0",
        "-map_metadata",
        "1",
        "-map_chapters",
        "1",
        *_encoding_args(output_path, bitrate_kbps=resolved_kbps),
        str(output_path),
    ]
    run_ffmpeg(cmd)
    _preserve_compatible_metadata(metadata_source, output_path)
    _set_basic_tags(output_path, artist, album, title, stem=True)
    _embed_cover_art(output_path, cover_path)

    if wav_path.exists():
        wav_path.unlink()


def _encoding_args(output_path: Path, *, bitrate_kbps: Optional[int] = None) -> list[str]:
    """ffmpeg codec arguments for the output file type and effective bitrate (always stereo)."""
    suffix = output_path.suffix.lower()
    quality = get_output_quality()
    if suffix == ".flac":
        return ["-vn", "-ac", "2", "-c:a", "flac", "-sample_fmt", "s16", "-ar", "44100"]
    if suffix == ".opus":
        kbps = bitrate_kbps if (bitrate_kbps and bitrate_kbps > 0) else (128 if quality == "opus_compact" else 192)
        return [
            "-vn",
            "-ac",
            "2",
            "-c:a",
            "libopus",
            "-b:a",
            f"{kbps}k",
            "-vbr",
            "on",
            "-application",
            "audio",
        ]
    kbps = bitrate_kbps if (bitrate_kbps and bitrate_kbps > 0) else (128 if quality == "low" else 320)
    return ["-vn", "-ac", "2", "-c:a", "libmp3lame", "-b:a", f"{kbps}k"]


def _set_basic_tags(path: Path, artist: str, album: str, title: str, *, stem: bool = False) -> None:
    suffix = path.suffix.lower()
    if suffix in (".flac", ".opus"):
        audio = FLAC(path) if suffix == ".flac" else OggOpus(path)
        for key, value in (("artist", artist), ("album", album), ("title", title)):
            if not audio.get(key) or (key == "title" and stem):
                audio[key] = [value]
        audio.save()
        return
    try:
        tags = EasyID3(path)
    except mutagen.MutagenError:
        tags = read_audio_file(path, easy=True)
        if tags is None:
            raise ValueError(f"Could not read converted audio file: {path}")
        tags.add_tags()
    for key, value in (("artist", artist), ("album", album), ("title", title)):
        if not tags.get(key) or (key == "title" and stem):
            tags[key] = value
    tags.save()


def _embed_cover_art(output_path: Path, cover_path: Path) -> None:
    if not cover_path.exists():
        return

    suffix = output_path.suffix.lower()
    if suffix == ".flac":
        flac = FLAC(output_path)
        if not flac.pictures:
            embed_cover(output_path, cover_path.read_bytes())
        return

    if suffix == ".opus":
        opus = OggOpus(output_path)
        if not opus.get("metadata_block_picture"):
            embed_cover(output_path, cover_path.read_bytes())
        return

    audio = ID3(output_path)
    if any(isinstance(frame, APIC) for frame in audio.values()):
        return

    image_data = cover_path.read_bytes()
    audio.add(
        APIC(
            encoding=3,
            mime=detect_mime(image_data),
            type=3,
            desc="Cover",
            data=image_data,
        )
    )
    audio.save()


def _preserve_compatible_metadata(metadata_source: Path, output_path: Path) -> None:
    source = read_audio_file(metadata_source)
    if source is None:
        return
    out_suffix = output_path.suffix.lower()

    if out_suffix == ".opus":
        opus = OggOpus(output_path)
        if isinstance(source, (FLAC, OggOpus)):
            for key, values in _iter_tag_items(source.tags):
                if key.lower() != "metadata_block_picture" and re.fullmatch(r"[ -<>-~]+", key):
                    opus[key] = values
            opus.save()
            if isinstance(source, FLAC) and source.pictures:
                embed_cover(output_path, source.pictures[0].data)
            elif isinstance(source, OggOpus) and source.get("metadata_block_picture"):
                opus["metadata_block_picture"] = list(source["metadata_block_picture"])
                opus.save()
            return
        easy_source = read_audio_file(metadata_source, easy=True)
        if easy_source and easy_source.tags:
            for key, values in _iter_tag_items(easy_source.tags):
                if re.fullmatch(r"[ -<>-~]+", key):
                    opus[key] = values
        if isinstance(source.tags, ID3):
            for frame in source.tags.getall("TXXX"):
                if re.fullmatch(r"[ -<>-~]+", frame.desc):
                    opus[frame.desc] = [str(v) for v in frame.text]
            opus.save()
            apics = source.tags.getall("APIC")
            if apics:
                embed_cover(output_path, apics[0].data)
            return
        opus.save()
        return

    if isinstance(source, FLAC) and out_suffix == ".flac":
        output = FLAC(output_path)
        for key, values in _iter_tag_items(source.tags):
            output[key] = values
        output.clear_pictures()
        for picture in source.pictures:
            output.add_picture(copy.deepcopy(picture))
        output.save()
    elif isinstance(source.tags, ID3) and out_suffix == ".mp3":
        output_tags = ID3(output_path)
        for frame in source.tags.values():
            output_tags.add(copy.deepcopy(frame))
        output_tags.save()
    elif isinstance(source, FLAC) and out_suffix == ".mp3":
        easy = EasyID3(output_path)
        custom: list[tuple[str, list[str]]] = []
        for key, values in _iter_tag_items(source.tags):
            try:
                easy[key] = values
            except EasyID3KeyError:
                custom.append((key, values))
        easy.save()
        tags = ID3(output_path)
        for key, values in custom:
            tags.add(TXXX(encoding=3, desc=key, text=values))
        for picture in source.pictures:
            tags.add(APIC(encoding=3, mime=picture.mime, type=picture.type,
                          desc=picture.desc, data=picture.data))
        tags.save()
    elif isinstance(source.tags, ID3) and out_suffix == ".flac":
        output = FLAC(output_path)
        easy_source = read_audio_file(metadata_source, easy=True)
        if easy_source and easy_source.tags:
            for key, values in _iter_tag_items(easy_source.tags):
                output[key] = values
        for frame in source.tags.getall("TXXX"):
            if re.fullmatch(r"[ -<>-~]+", frame.desc):
                output[frame.desc] = [str(v) for v in frame.text]
        output.clear_pictures()
        for frame in source.tags.getall("APIC"):
            picture = Picture()
            picture.type = frame.type
            picture.mime = frame.mime
            picture.desc = frame.desc
            picture.data = frame.data
            output.add_picture(picture)
        output.save()
    else:
        easy_source = read_audio_file(metadata_source, easy=True)
        if easy_source and easy_source.tags:
            if out_suffix == ".flac":
                output = FLAC(output_path)
                for key, values in _iter_tag_items(easy_source.tags):
                    if re.fullmatch(r"[ -<>-~]+", key):
                        output[key] = values
                    else:
                        logger.warning("Cannot preserve tag %r as a FLAC field in %s", key, output_path)
                output.save()
            elif out_suffix == ".mp3":
                easy = EasyID3(output_path)
                for key, values in _iter_tag_items(easy_source.tags):
                    try:
                        easy[key] = values
                    except EasyID3KeyError:
                        logger.debug("Tag %r is not a standard ID3 field; retaining FFmpeg's mapping", key)
                        continue
                easy.save()


def create_compressed_original_with_cover(
    input_file: Path,
    output_path: Path,
    cover_path: Path,
    artist: str,
    album: str,
    title: str,
    *,
    bitrate_kbps: Optional[int] = None,
):
    """Create a stereo master capped to source quality with compatible metadata and cover art."""
    resolved_kbps = bitrate_kbps
    if resolved_kbps is None and output_path.suffix.lower() != ".flac":
        plan = resolve_effective_output_plan(input_file)
        if plan["ext"] == output_path.suffix.lower():
            resolved_kbps = plan["bitrate_kbps"]

    cmd = [
        "-v",
        "error",
        "-y",
        "-i",
        str(input_file),
        "-map",
        "0:a:0",
        *_encoding_args(output_path, bitrate_kbps=resolved_kbps),
        "-map_metadata",
        "0",
        "-map_chapters",
        "0",
        str(output_path),
    ]
    run_ffmpeg(cmd)
    _preserve_compatible_metadata(input_file, output_path)
    _set_basic_tags(output_path, artist, album, title)
    _embed_cover_art(output_path, cover_path)