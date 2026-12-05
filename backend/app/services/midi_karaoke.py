"""Playable .mid / .kar karaoke ingestion, bucketed standalone storage, SQLite-backed promotion & facade."""
from __future__ import annotations

import errno
import logging
import os
from pathlib import Path
import shutil
import stat
import time
from typing import Any, Optional, Sequence

import numpy as np

from app.services import library_db
from app.services.fsutil import atomic_write_json
from app.services.library_record import is_midi_bucket_dir, midi_bucket_name
from app.services.lyrics import classify_lyrics_file, get_lyrics_offset_ms
from app.services.melody_guide import melody_dir, melody_path, save_melody_guide
from app.services.metadata import sanitize_filename
from app.services.midi_align import (
    align_midi_detailed,
    align_midi_to_song_audio,
    inverse_warp_studio_ttml,
    load_song_lyric_lines,
    verify_midi_lyrics_against_song,
)
from app.services.midi_metadata import (
    MAX_MIDI_BYTES,
    MIDI_DIR_NAME,
    MIDI_LYRICS_TTML_NAME,
    MIDI_MELODY_JSON_NAME,
    MIDI_SUFFIXES,
    artist_match_variants,
    clean_midi_display_name,
    extract_filename_pair_candidates,
    extract_lyric_shingles,
    extract_parsed_pair_candidates,
    find_song_midi_file,
    is_midi_filename,
    midi_dir,
    midi_lyrics_path,
    midi_melody_path,
    norm_match_key,
    read_sidecar,
    song_has_audio,
)
from app.services.midi_parser import (
    build_melody_guide_from_notes,
    generate_ttml_from_midi_lyrics,
    parse_midi_karaoke,
    summarize_midi_vocal_range,
)

logger = logging.getLogger("uvicorn")

__all__ = [
    "MAX_MIDI_BYTES",
    "MIDI_DIR_NAME",
    "MIDI_LYRICS_TTML_NAME",
    "MIDI_MELODY_JSON_NAME",
    "MIDI_SUFFIXES",
    "align_midi_to_song_audio",
    "build_melody_guide_from_notes",
    "clean_midi_display_name",
    "extract_filename_pair_candidates",
    "extract_lyric_shingles",
    "extract_parsed_pair_candidates",
    "extract_saved_melody_streams",
    "find_song_midi_file",
    "generate_ttml_from_midi_lyrics",
    "ingest_midi_karaoke_file",
    "is_melody_disabled",
    "is_midi_filename",
    "load_song_lyric_lines",
    "midi_dir",
    "midi_lyrics_path",
    "midi_melody_path",
    "parse_midi_karaoke",
    "promote_all_matching_standalone_midi",
    "promote_standalone_midi_to_studio",
    "summarize_midi_vocal_range",
    "verify_midi_lyrics_against_song",
]


def is_melody_disabled(midi_meta: dict[str, Any]) -> bool:
    """Return True if the user explicitly set this song's MIDI to 'None (Backing only)'."""
    return bool(midi_meta.get("melody_disabled"))


def extract_saved_melody_streams(midi_meta: dict[str, Any]) -> Optional[list[tuple[int, int]]]:
    """Read exact saved (track, channel) pairs from sidecar midi_karaoke metadata."""
    if is_melody_disabled(midi_meta):
        return None
    layers = midi_meta.get("melody_layers")
    if isinstance(layers, list) and layers:
        pairs: list[tuple[int, int]] = []
        seen: set[tuple[int, int]] = set()
        for item in layers:
            if not isinstance(item, dict):
                continue
            t = item.get("track")
            c = item.get("channel")
            if isinstance(t, int) and isinstance(c, int) and 0 <= c <= 15 and c != 9:
                pair = (t, c)
                if pair not in seen:
                    seen.add(pair)
                    pairs.append(pair)
        if pairs:
            return pairs

    pt = midi_meta.get("melody_track")
    pc = midi_meta.get("melody_channel")
    if isinstance(pt, int) and isinstance(pc, int) and 0 <= pc <= 15 and pc != 9:
        return [(pt, pc)]
    return None


def _warp_midi_ms_to_audio(
    t_ms: float,
    anchors: list[tuple[float, float]],
    tempo_ratio: float,
    offset_ms: float,
) -> int:
    if len(anchors) >= 2:
        xs = [a[0] for a in anchors]
        ys = [a[1] for a in anchors]
        if t_ms <= xs[0]:
            return max(0, int(round(ys[0] + (t_ms - xs[0]) * tempo_ratio)))
        if t_ms >= xs[-1]:
            return max(0, int(round(ys[-1] + (t_ms - xs[-1]) * tempo_ratio)))
        return max(0, int(round(float(np.interp(t_ms, xs, ys)))))
    return max(0, int(round(t_ms * tempo_ratio + offset_ms)))


def ingest_midi_karaoke_file(
    midi_bytes: bytes,
    filename: str,
    *,
    target_song_dir: Optional[Path] = None,
    output_root: Optional[Path] = None,
    artist_override: Optional[str] = None,
    album_override: Optional[str] = None,
    title_override: Optional[str] = None,
    preferred_track: Optional[int] = None,
    preferred_channel: Optional[int] = None,
    preferred_streams: Optional[Sequence[tuple[int, int]]] = None,
    preferred_channels: Optional[Sequence[int]] = None,
    disable_melody: bool = False,
    apply_aligned_melody: bool = True,
    fill_missing_lyrics: bool = True,
    prefer_studio_ttml: bool = True,
) -> dict[str, Any]:
    parsed = parse_midi_karaoke(
        midi_bytes,
        filename=filename,
        preferred_track=None if disable_melody else preferred_track,
        preferred_channel=None if disable_melody else preferred_channel,
        preferred_streams=None if disable_melody else preferred_streams,
        preferred_channels=None if disable_melody else preferred_channels,
        disable_melody=disable_melody,
    )

    ext = Path(filename).suffix.lower()
    if ext not in MIDI_SUFFIXES:
        ext = ".kar" if parsed["lyric_kind"] != "none" else ".mid"

    creating_new = target_song_dir is None
    if creating_new:
        from app.services.settings import get_midi_library_dir

        midi_library_root = get_midi_library_dir().resolve()
        if output_root is None:
            output_root = midi_library_root
        else:
            output_root = output_root.resolve()

        raw_artist = clean_midi_display_name(artist_override or parsed["raw_artist"]) or "Unknown Artist"
        raw_title = clean_midi_display_name(title_override or parsed["raw_title"]) or Path(filename).stem
        raw_album = (album_override or "MIDI Karaoke").strip() or "MIDI Karaoke"
        artist_dir = sanitize_filename(raw_artist) or "Unknown Artist"
        album_dir = sanitize_filename(raw_album) or "MIDI Karaoke"
        title_dir = sanitize_filename(raw_title) or "Untitled"

        if output_root == midi_library_root:
            bucket = midi_bucket_name(artist_dir, title_dir)
            song_dir = (output_root / bucket / artist_dir / album_dir / title_dir).resolve()
        else:
            song_dir = (output_root / artist_dir / album_dir / title_dir).resolve()
        song_dir.mkdir(parents=True, exist_ok=True)
    else:
        assert target_song_dir is not None
        song_dir = target_song_dir.resolve()
        artist_dir = song_dir.parent.parent.name
        album_dir = song_dir.parent.name
        title_dir = song_dir.name
        raw_artist = artist_override or artist_dir
        raw_album = album_override or album_dir
        raw_title = title_override or title_dir

    has_audio = song_has_audio(song_dir)
    is_midi_only = creating_new or not has_audio

    # 1. Save raw playable .mid/.kar file inside song_dir/midi/.
    mdir = midi_dir(song_dir)
    mdir.mkdir(parents=True, exist_ok=True)
    for old in list(mdir.iterdir()):
        if old.is_file() and old.suffix.lower() in MIDI_SUFFIXES:
            old.unlink(missing_ok=True)
    midi_dest = mdir / f"{title_dir}{ext}"
    midi_dest.write_bytes(midi_bytes)

    # 2. Build MIDI-native syllable TTML (always tick-exact to this MIDI file).
    kar_ttml_xml = generate_ttml_from_midi_lyrics(
        parsed["lyric_lines"],
        parsed["duration_ms"],
        lang=parsed.get("kar_lang") or "en",
    )

    # 3. Save unwarped MIDI-timeline melody guide (melody/melody_midi.json).
    midi_guide: Optional[dict[str, Any]] = None
    if parsed["notes"]:
        midi_guide = build_melody_guide_from_notes(
            parsed["notes"],
            source="midi_karaoke",
            engine="midi_karaoke",
            source_stem=midi_dest.name,
            bpm=parsed.get("bpm"),
            duration_ms=parsed["duration_ms"],
            midi_channel=parsed.get("melody_channel"),
            midi_track=parsed.get("melody_track"),
            midi_channels=parsed.get("melody_channels"),
        )
        mel_dir = melody_dir(song_dir)
        mel_dir.mkdir(parents=True, exist_ok=True)
        atomic_write_json(midi_melody_path(song_dir), midi_guide, indent=None)
    else:
        midi_melody_path(song_dir).unlink(missing_ok=True)

    # 4. Handle studio-audio alignment (hybrid) vs direct unwarped save (MIDI-only).
    alignment_info: Optional[dict[str, Any]] = None
    anchors: list[tuple[float, float]] = []
    applied_to_original = False
    filled_lyrics = False
    final_midi_ttml: Optional[str] = kar_ttml_xml
    midi_lyrics_source = "midi_kar" if kar_ttml_xml else "none"

    if is_midi_only:
        if midi_guide is not None:
            save_melody_guide(song_dir, midi_guide, lock=False)
            applied_to_original = True
        else:
            melody_path(song_dir).unlink(missing_ok=True)
        if kar_ttml_xml and fill_missing_lyrics:
            ldir = song_dir / "lyrics"
            ldir.mkdir(parents=True, exist_ok=True)
            (ldir / f"{title_dir}.ttml").write_text(kar_ttml_xml, encoding="utf-8")
            filled_lyrics = True
    else:
        warped_guide, alignment_info, anchors = align_midi_detailed(
            parsed,
            song_dir,
            source_name=midi_dest.name,
        )
        if apply_aligned_melody:
            if warped_guide is not None and alignment_info["confidence"] >= 0.40:
                (melody_dir(song_dir) / ".custom").unlink(missing_ok=True)
                save_melody_guide(song_dir, warped_guide, lock=False)
                applied_to_original = True
            else:
                (melody_dir(song_dir) / ".custom").unlink(missing_ok=True)
                melody_path(song_dir).unlink(missing_ok=True)

        has_rich_kar_lyrics = bool(kar_ttml_xml and len(parsed.get("lyric_lines") or []) >= 4)
        if prefer_studio_ttml and not has_rich_kar_lyrics and alignment_info is not None:
            ldir = song_dir / "lyrics"
            studio_ttmls = sorted(ldir.glob("*.ttml")) if ldir.is_dir() else []
            if studio_ttmls:
                studio_ttml_path = studio_ttmls[0]
                studio_level = classify_lyrics_file(studio_ttml_path)
                conf = float(alignment_info.get("confidence", 0.0))
                if studio_level != "none" and conf >= 0.55:
                    warped_studio_ttml = inverse_warp_studio_ttml(
                        studio_ttml_path,
                        get_lyrics_offset_ms(ldir),
                        anchors=anchors,
                        tempo_ratio=float(alignment_info.get("tempo_ratio", 1.0)),
                        offset_ms=float(alignment_info.get("offset_ms", 0)),
                        midi_duration_ms=parsed["duration_ms"],
                    )
                    if warped_studio_ttml:
                        final_midi_ttml = warped_studio_ttml
                        midi_lyrics_source = "studio_ttml_warped"

        if (
            fill_missing_lyrics
            and kar_ttml_xml
            and alignment_info is not None
            and alignment_info["confidence"] >= 0.50
        ):
            ldir = song_dir / "lyrics"
            existing_lyrics = (
                [f for f in ldir.iterdir() if f.is_file() and f.suffix.lower() in {".ttml", ".lrc"}]
                if ldir.is_dir()
                else []
            )
            if not existing_lyrics:
                scale = float(alignment_info.get("tempo_ratio", 1.0))
                off = float(alignment_info.get("offset_ms", 0))
                shifted_lines = []
                for ln in parsed["lyric_lines"]:
                    toks = []
                    for t in ln.get("tokens") or ():
                        s_ms = _warp_midi_ms_to_audio(float(t["start_ms"]), anchors, scale, off)
                        e_ms = max(s_ms + 40, _warp_midi_ms_to_audio(float(t["end_ms"]), anchors, scale, off))
                        toks.append({"start_ms": s_ms, "end_ms": e_ms, "text": t["text"]})
                    if toks:
                        shifted_lines.append({
                            "start_ms": toks[0]["start_ms"],
                            "end_ms": max(t["end_ms"] for t in toks),
                            "text": ln["text"],
                            "tokens": toks,
                        })
                shifted_ttml = generate_ttml_from_midi_lyrics(
                    shifted_lines,
                    parsed["duration_ms"],
                    lang=parsed.get("kar_lang") or "en",
                )
                if shifted_ttml:
                    ldir.mkdir(parents=True, exist_ok=True)
                    (ldir / f"{title_dir}.ttml").write_text(shifted_ttml, encoding="utf-8")
                    filled_lyrics = True

    if final_midi_ttml:
        midi_lyrics_path(song_dir).write_text(final_midi_ttml, encoding="utf-8")
    else:
        midi_lyrics_path(song_dir).unlink(missing_ok=True)

    # 5. Persist MIDI karaoke metadata in .kanta.json.
    sidecar = read_sidecar(song_dir)
    if "date_added" not in sidecar:
        sidecar["date_added"] = round(time.time(), 3)

    melody_channels = list(parsed.get("melody_channels") or [])
    melody_tracks = list(parsed.get("melody_tracks") or [])
    melody_layers = list(parsed.get("melody_layers") or [])

    sidecar["midi_karaoke"] = {
        "file": midi_dest.name,
        "verdict": parsed["verdict"],
        "duration_seconds": parsed["duration_seconds"],
        "bpm": parsed["bpm"],
        "melody_disabled": bool(disable_melody),
        "melody_track": parsed["melody_track"],
        "melody_channel": parsed["melody_channel"],
        "melody_tracks": melody_tracks,
        "melody_channels": melody_channels,
        "melody_layers": melody_layers,
        "melody_track_name": parsed["melody_track_name"],
        "note_count": len(parsed["notes"]),
        "has_lyrics": bool(final_midi_ttml),
        "lyric_kind": parsed["lyric_kind"],
        "midi_lyrics_source": midi_lyrics_source,
        "alignment": alignment_info,
        "applied_to_original": applied_to_original,
    }

    if is_midi_only:
        sidecar.setdefault("display_title", raw_title)
        sidecar.setdefault("display_artist", raw_artist)
        sidecar.setdefault("display_album", raw_album)
        sidecar["duration_seconds"] = parsed["duration_seconds"]
        if parsed["bpm"]:
            sidecar["bpm"] = int(round(parsed["bpm"]))
        if parsed["notes"]:
            vrange = summarize_midi_vocal_range(parsed["notes"])
            if vrange:
                sidecar["vocal_range"] = vrange
        sidecar.setdefault(
            "processing",
            {
                "mode": "midi_only",
                "output_quality": "midi",
                "models_used": ["MIDI / KAR Karaoke"],
            },
        )

    atomic_write_json(song_dir / ".kanta.json", sidecar, indent=None)

    return {
        "song_dir": str(song_dir),
        "artist": artist_dir,
        "album": album_dir,
        "title": title_dir,
        "display_artist": str(sidecar.get("display_artist") or raw_artist),
        "display_album": str(sidecar.get("display_album") or raw_album),
        "display_title": str(sidecar.get("display_title") or raw_title),
        "is_standalone": is_midi_only,
        "midi_file": midi_dest.name,
        "verdict": parsed["verdict"],
        "duration_seconds": parsed["duration_seconds"],
        "note_count": len(parsed["notes"]),
        "has_midi_lyrics": bool(final_midi_ttml),
        "midi_lyrics_source": midi_lyrics_source,
        "melody_disabled": bool(disable_melody),
        "melody_channel": parsed["melody_channel"],
        "melody_track": parsed["melody_track"],
        "melody_channels": melody_channels,
        "melody_tracks": melody_tracks,
        "melody_layers": melody_layers,
        "alignment": alignment_info,
        "applied_to_original": applied_to_original,
        "filled_lyrics": filled_lyrics,
    }


# ---------------------------------------------------------------------------
# Standalone MIDI -> Studio Audio Promotion (Bucket- & SQLite-Aware)
# ---------------------------------------------------------------------------

def _remove_standalone_dir(song_dir: Path, midi_root: Path) -> None:
    def _make_writable(func, path, _exc):
        os.chmod(path, stat.S_IWRITE)
        func(path)

    shutil.rmtree(song_dir, onerror=_make_writable)
    resolved_root = midi_root.resolve()
    parent = song_dir.parent
    for _ in range(3):
        if parent == resolved_root or not parent.is_relative_to(resolved_root):
            break
        try:
            parent.rmdir()
        except OSError as exc:
            if exc.errno not in (errno.ENOTEMPTY, errno.EEXIST):
                logger.debug("Could not prune empty MIDI parent %s: %s", parent, exc)
            break
        parent = parent.parent


def _is_leaf_song_dir(directory: Path) -> bool:
    return (
        (directory / "midi").is_dir()
        or (directory / "stems").is_dir()
        or (directory / ".kanta.json").is_file()
    )


def _iter_standalone_midi_dirs(midi_root: Path) -> list[tuple[Path, str, str, str]]:
    if not midi_root.is_dir():
        return []
    resolved_root = midi_root.resolve()

    if library_db.get_meta(f"scanned_root:{resolved_root}") is not None:
        records = library_db.list_all_records([str(resolved_root)])
        found_db: list[tuple[Path, str, str, str]] = []
        for rec in records:
            if not rec.get("is_midi_only"):
                continue
            p = Path(rec["path"])
            if p.is_dir():
                found_db.append((p, str(rec["artist"]), str(rec["album"]), str(rec["title"])))
        return found_db

    found: list[tuple[Path, str, str, str]] = []
    try:
        for d1 in sorted((p for p in resolved_root.iterdir() if p.is_dir()), key=lambda p: p.name.casefold()):
            if d1.name.startswith((".", "$")):
                continue
            bucket_cand = is_midi_bucket_dir(d1.name)
            for d2 in sorted((p for p in d1.iterdir() if p.is_dir()), key=lambda p: p.name.casefold()):
                for d3 in sorted((p for p in d2.iterdir() if p.is_dir()), key=lambda p: p.name.casefold()):
                    if not bucket_cand or _is_leaf_song_dir(d3):
                        resolved = d3.resolve()
                        if not song_has_audio(resolved) and find_song_midi_file(resolved) is not None:
                            found.append((resolved, d1.name, d2.name, d3.name))
                        continue
                    for d4 in sorted((p for p in d3.iterdir() if p.is_dir()), key=lambda p: p.name.casefold()):
                        resolved = d4.resolve()
                        if not song_has_audio(resolved) and find_song_midi_file(resolved) is not None:
                            found.append((resolved, d2.name, d3.name, d4.name))
    except OSError:
        pass
    return found


def _standalone_pair_candidates(
    s_dir: Path, s_artist: str, s_title: str, sidecar: dict[str, Any]
) -> list[tuple[str, str]]:
    pairs: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()

    def _push(a: str, t: str) -> None:
        a_s = "" if a.casefold() == "unknown artist" else a.strip()
        t_s = t.strip()
        if not t_s:
            return
        for cand in ((a_s, t_s), (t_s, a_s)) if a_s else ((a_s, t_s),):
            key = (cand[0].casefold(), cand[1].casefold())
            if key not in seen:
                seen.add(key)
                pairs.append(cand)

    disp_a = str(sidecar.get("display_artist") or "")
    disp_t = str(sidecar.get("display_title") or "")
    if disp_t:
        _push(disp_a, disp_t)
    _push(s_artist, s_title)
    midi_file = find_song_midi_file(s_dir)
    if midi_file is not None:
        for fa, ft in extract_filename_pair_candidates(midi_file.name):
            _push(fa, ft)
    return pairs


def _promote_dir_into_studio(
    standalone_dir: Path,
    standalone_key: tuple[str, str, str],
    studio_song_dir: Path,
    midi_root: Path,
    *,
    overwrite: bool = False,
) -> Optional[dict[str, Any]]:
    resolved_studio = studio_song_dir.resolve()
    resolved_standalone = standalone_dir.resolve()
    if resolved_studio == resolved_standalone or not song_has_audio(resolved_studio):
        return None
    if not overwrite and find_song_midi_file(resolved_studio) is not None:
        return None

    midi_file = find_song_midi_file(resolved_standalone)
    if midi_file is None:
        return None

    midi_bytes = midi_file.read_bytes()
    old_sidecar = read_sidecar(resolved_standalone)
    old_midi_meta = old_sidecar.get("midi_karaoke")
    old_midi_meta = old_midi_meta if isinstance(old_midi_meta, dict) else {}

    melody_off = is_melody_disabled(old_midi_meta)
    pref_streams = extract_saved_melody_streams(old_midi_meta)

    result = ingest_midi_karaoke_file(
        midi_bytes,
        midi_file.name,
        target_song_dir=resolved_studio,
        preferred_streams=pref_streams,
        disable_melody=melody_off,
        apply_aligned_melody=True,
        fill_missing_lyrics=True,
        prefer_studio_ttml=True,
    )

    old_cover = resolved_standalone / "covers" / "cover.jpg"
    new_cover = resolved_studio / "covers" / "cover.jpg"
    if old_cover.is_file() and old_cover.stat().st_size > 0 and (
        not new_cover.is_file() or new_cover.stat().st_size == 0
    ):
        new_cover.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(old_cover, new_cover)

    new_key = (
        resolved_studio.parent.parent.name,
        resolved_studio.parent.name,
        resolved_studio.name,
    )
    if standalone_key != new_key:
        try:
            from app.services import playlists

            playlists.rename_song(standalone_key, new_key)
        except Exception as exc:
            logger.debug("Playlist migration during MIDI promotion skipped: %s", exc)

    _remove_standalone_dir(resolved_standalone, midi_root)

    from app.services import library

    library.invalidate(resolved_standalone, refresh=False)
    library.invalidate(resolved_studio, refresh=False)

    return {
        **result,
        "promoted_from": str(resolved_standalone),
        "old_key": list(standalone_key),
        "new_key": list(new_key),
    }


def _candidate_standalone_entries_for_song(
    midi_root: Path,
    raw_artist: str,
    raw_title: str,
) -> list[tuple[Path, str, str, str]]:
    resolved_root = midi_root.resolve()
    root_str = str(resolved_root)
    if library_db.get_meta(f"scanned_root:{root_str}") is None:
        return _iter_standalone_midi_dirs(midi_root)

    from app.services.library_search import normalize_text

    by_path: dict[str, tuple[Path, str, str, str]] = {}
    norm_t = normalize_text(raw_title)
    norm_a = normalize_text(raw_artist)

    def _collect(recs: list[dict[str, Any]]) -> None:
        for rec in recs:
            if not rec.get("is_midi_only"):
                continue
            p_str = str(rec["path"])
            if p_str in by_path:
                continue
            p = Path(p_str)
            if p.is_dir():
                by_path[p_str] = (p, str(rec["artist"]), str(rec["album"]), str(rec["title"]))

    if norm_t:
        _collect(library_db.find_candidates_by_norm_titles([norm_t], [root_str]))
        _collect(library_db.search_fts([root_str], norm_t, limit=30)["songs"])
    if norm_a and norm_t:
        _collect(library_db.search_fts([root_str], f"{norm_a} {norm_t}", limit=20)["songs"])
    return list(by_path.values())


def promote_standalone_midi_to_studio(
    studio_song_dir: Path,
    raw_artist: str,
    raw_title: str,
    *,
    overwrite: bool = False,
) -> Optional[dict[str, Any]]:
    from app.services.settings import get_midi_library_dir

    midi_root = get_midi_library_dir()
    if not midi_root.is_dir():
        return None
    if not overwrite and find_song_midi_file(studio_song_dir) is not None:
        return None

    want_title = norm_match_key(raw_title)
    if not want_title:
        return None
    want_exact_a, want_prim_a = artist_match_variants(raw_artist)

    best_match: Optional[tuple[int, Path, tuple[str, str, str]]] = None
    candidates = _candidate_standalone_entries_for_song(midi_root, raw_artist, raw_title)

    for s_dir, s_artist, s_album, s_title in candidates:
        sidecar = read_sidecar(s_dir)
        cand_pairs = _standalone_pair_candidates(s_dir, s_artist, s_title, sidecar)

        rank = 0
        title_hit = False
        for ca, ct in cand_pairs:
            if norm_match_key(ct) != want_title:
                continue
            title_hit = True
            c_exact, c_prim = artist_match_variants(ca)
            if want_exact_a & c_exact:
                rank = max(rank, 3)
            elif (want_exact_a | want_prim_a) & (c_exact | c_prim):
                rank = max(rank, 2)

        if rank == 0 and title_hit:
            midi_file = find_song_midi_file(s_dir)
            if midi_file is not None:
                try:
                    parsed = parse_midi_karaoke(midi_file.read_bytes(), filename=midi_file.name)
                    ok, _conf, _n = verify_midi_lyrics_against_song(parsed, studio_song_dir)
                    if ok:
                        rank = 1
                except Exception:
                    rank = 0

        if rank > 0 and (best_match is None or rank > best_match[0]):
            best_match = (rank, s_dir, (s_artist, s_album, s_title))

    if best_match is None:
        return None

    _, matched_dir, matched_key = best_match
    return _promote_dir_into_studio(
        matched_dir,
        matched_key,
        studio_song_dir,
        midi_root,
        overwrite=overwrite,
    )


def promote_all_matching_standalone_midi(*, overwrite: bool = False) -> dict[str, Any]:
    from app.services import library
    from app.services.settings import get_midi_library_dir

    midi_root = get_midi_library_dir()
    standalone_entries = _iter_standalone_midi_dirs(midi_root)
    if not standalone_entries:
        return {"promoted": 0, "skipped": 0, "failed": 0, "items": []}

    studio_records = [rec for rec in library.list_songs("") if not rec.get("is_midi_only")]
    if not studio_records:
        return {"promoted": 0, "skipped": len(standalone_entries), "failed": 0, "items": []}

    by_exact: dict[tuple[str, str], dict[str, Any]] = {}
    by_primary: dict[tuple[str, str], dict[str, Any]] = {}
    by_title: dict[str, list[dict[str, Any]]] = {}

    for rec in studio_records:
        titles = {
            norm_match_key(rec.get("display_title") or ""),
            norm_match_key(rec.get("title") or ""),
        }
        titles.discard("")
        ea, pa = artist_match_variants(rec.get("display_artist") or "")
        ea2, pa2 = artist_match_variants(rec.get("artist") or "")
        ea |= ea2
        pa |= pa2
        for t in titles:
            by_title.setdefault(t, []).append(rec)
            for a in ea:
                by_exact.setdefault((a, t), rec)
            for a in ea | pa:
                by_primary.setdefault((a, t), rec)

    promoted_items: list[dict[str, Any]] = []
    skipped = 0
    failed = 0

    for s_dir, s_artist, s_album, s_title in standalone_entries:
        sidecar = read_sidecar(s_dir)
        cand_pairs = _standalone_pair_candidates(s_dir, s_artist, s_title, sidecar)

        target_rec: Optional[dict[str, Any]] = None
        for ca, ct in cand_pairs:
            nt = norm_match_key(ct)
            if not nt:
                continue
            ea, _ = artist_match_variants(ca)
            for av in ea:
                target_rec = by_exact.get((av, nt))
                if target_rec is not None:
                    break
            if target_rec is not None:
                break

        if target_rec is None:
            for ca, ct in cand_pairs:
                nt = norm_match_key(ct)
                if not nt:
                    continue
                ea, pa = artist_match_variants(ca)
                for av in ea | pa:
                    target_rec = by_primary.get((av, nt))
                    if target_rec is not None:
                        break
                if target_rec is not None:
                    break

        if target_rec is None:
            midi_file = find_song_midi_file(s_dir)
            if midi_file is not None:
                parsed: Optional[dict[str, Any]] = None
                seen_paths: set[str] = set()
                for _ca, ct in cand_pairs:
                    nt = norm_match_key(ct)
                    if len(nt) < 4:
                        continue
                    for cand_rec in by_title.get(nt, ()):
                        p_str = str(cand_rec["path"])
                        if p_str in seen_paths:
                            continue
                        seen_paths.add(p_str)
                        if parsed is None:
                            try:
                                parsed = parse_midi_karaoke(midi_file.read_bytes(), filename=midi_file.name)
                            except Exception:
                                break
                        ok, _conf, _n = verify_midi_lyrics_against_song(parsed, Path(p_str))
                        if ok:
                            target_rec = cand_rec
                            break
                    if target_rec is not None:
                        break

        if target_rec is None:
            skipped += 1
            continue

        try:
            promoted = _promote_dir_into_studio(
                s_dir,
                (s_artist, s_album, s_title),
                Path(target_rec["path"]),
                midi_root,
                overwrite=overwrite,
            )
            if promoted:
                promoted_items.append(promoted)
            else:
                skipped += 1
        except Exception as exc:
            logger.warning("[MidiPromote] Failed promoting %s: %s", s_dir, exc)
            failed += 1

    return {
        "promoted": len(promoted_items),
        "skipped": skipped,
        "failed": failed,
        "items": promoted_items,
    }