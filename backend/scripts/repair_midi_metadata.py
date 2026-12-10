r"""Repair already-imported standalone MIDI folders with 6-digit videoke codes in Artist/Title.

Usage (from backend/):
  .\venv\Scripts\python scripts/repair_midi_metadata.py           # dry run (preview only)
  .\venv\Scripts\python scripts/repair_midi_metadata.py --apply   # move folders, update sidecars & rescan kanta.db
"""
from __future__ import annotations

import argparse
import errno
import re
import sys
from pathlib import Path

BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from app.services.catalog import service as library
from app.services.core.fsutil import atomic_write_json
from app.services.catalog.record import is_midi_bucket_dir, midi_bucket_name
from app.services.media.metadata import sanitize_filename
from app.services.midi.metadata import (
    clean_midi_display_name,
    find_song_midi_file,
    read_sidecar,
    song_has_audio,
)
from app.services.midi.parser import parse_midi_karaoke
from app.services.config.settings import get_midi_library_dir

_CODE_RE = re.compile(r"^\d{5,7}$")


def _prune_empty_parents(song_dir: Path, root: Path) -> None:
    resolved_root = root.resolve()
    parent = song_dir.parent
    for _ in range(4):
        if parent == resolved_root or not parent.is_relative_to(resolved_root):
            break
        try:
            parent.rmdir()
        except OSError as exc:
            if exc.errno not in (errno.ENOTEMPTY, errno.EEXIST):
                break
            break
        parent = parent.parent


def _iter_standalone_dirs(midi_root: Path) -> list[tuple[Path, str, str, str]]:
    out: list[tuple[Path, str, str, str]] = []
    if not midi_root.is_dir():
        return out
    for d1 in sorted((p for p in midi_root.iterdir() if p.is_dir()), key=lambda p: p.name.casefold()):
        if d1.name.startswith((".", "$")):
            continue
        bucket = is_midi_bucket_dir(d1.name)
        for d2 in sorted((p for p in d1.iterdir() if p.is_dir()), key=lambda p: p.name.casefold()):
            for d3 in sorted((p for p in d2.iterdir() if p.is_dir()), key=lambda p: p.name.casefold()):
                is_leaf = (d3 / "midi").is_dir() or (d3 / ".kanta.json").is_file()
                if not bucket or is_leaf:
                    if not song_has_audio(d3) and find_song_midi_file(d3) is not None:
                        out.append((d3.resolve(), d1.name, d2.name, d3.name))
                    continue
                for d4 in sorted((p for p in d3.iterdir() if p.is_dir()), key=lambda p: p.name.casefold()):
                    if not song_has_audio(d4) and find_song_midi_file(d4) is not None:
                        out.append((d4.resolve(), d2.name, d3.name, d4.name))
    return out


def _synthesize_filename(artist: str, title: str, midi_file: Path, sidecar: dict) -> str:
    disp_a = str(sidecar.get("display_artist") or artist).strip()
    disp_t = str(sidecar.get("display_title") or title).strip()
    ext = midi_file.suffix or ".mid"
    if _CODE_RE.match(disp_a) and disp_t:
        return f"{disp_a} - {disp_t}{ext}"
    if _CODE_RE.match(disp_t) and disp_a:
        return f"{disp_t} - {disp_a}{ext}"
    midi_meta = sidecar.get("midi_karaoke")
    if isinstance(midi_meta, dict) and midi_meta.get("source_filename"):
        return str(midi_meta["source_filename"])
    return midi_file.name


def main() -> None:
    parser = argparse.ArgumentParser(description="Repair imported standalone MIDI videoke metadata.")
    parser.add_argument("--apply", action="store_true", help="Apply renames, sidecar updates, and DB rescan.")
    parser.add_argument("--limit", type=int, default=25, help="Sample changes to print in output.")
    args = parser.parse_args()

    midi_root = get_midi_library_dir().resolve()
    entries = _iter_standalone_dirs(midi_root)
    print(f"Scanning {len(entries)} standalone MIDI song(s) in {midi_root} ...")

    renamed = 0
    sidecar_only = 0
    collisions = 0
    unchanged = 0
    errors = 0
    shown = 0

    for song_dir, cur_artist, cur_album, cur_title in entries:
        midi_file = find_song_midi_file(song_dir)
        if midi_file is None:
            continue
        sidecar = read_sidecar(song_dir)
        synth_name = _synthesize_filename(cur_artist, cur_title, midi_file, sidecar)
        try:
            parsed = parse_midi_karaoke(midi_file.read_bytes(), filename=synth_name)
        except Exception as exc:
            errors += 1
            print(f"  [ERROR] {song_dir}: {exc}")
            continue

        new_disp_artist = clean_midi_display_name(parsed["raw_artist"]) or "Unknown Artist"
        new_disp_title = clean_midi_display_name(parsed["raw_title"]) or cur_title
        new_disp_album = str(sidecar.get("display_album") or cur_album or "MIDI Karaoke").strip() or "MIDI Karaoke"
        new_code = parsed.get("karaoke_code")
        new_source = parsed.get("karaoke_source")

        artist_dir = sanitize_filename(new_disp_artist) or "Unknown Artist"
        album_dir = sanitize_filename(new_disp_album) or "MIDI Karaoke"
        title_dir = sanitize_filename(new_disp_title) or "Untitled"
        bucket = midi_bucket_name(artist_dir, title_dir)
        new_song_dir = (midi_root / bucket / artist_dir / album_dir / title_dir).resolve()

        cur_code = sidecar.get("karaoke_code")
        cur_source = sidecar.get("karaoke_source")
        cur_da = str(sidecar.get("display_artist") or cur_artist)
        cur_dt = str(sidecar.get("display_title") or cur_title)

        dir_changed = new_song_dir != song_dir
        meta_changed = (
            cur_da != new_disp_artist
            or cur_dt != new_disp_title
            or (new_code and cur_code != new_code)
            or (new_source and cur_source != new_source)
        )
        if not dir_changed and not meta_changed:
            unchanged += 1
            continue

        if dir_changed and new_song_dir.exists() and str(new_song_dir).casefold() != str(song_dir).casefold():
            collisions += 1
            if shown < args.limit:
                print(f"  [COLLISION] {cur_artist} / {cur_title} -> {artist_dir} / {title_dir} (target exists)")
                shown += 1
            continue

        if shown < args.limit:
            code_tag = f" [#{new_code}{(' · ' + new_source) if new_source else ''}]" if new_code else ""
            print(f"  {cur_artist} / {cur_title}  ->  {new_disp_artist} / {new_disp_title}{code_tag}")
            shown += 1

        if args.apply:
            midi_meta = sidecar.get("midi_karaoke")
            midi_meta = dict(midi_meta) if isinstance(midi_meta, dict) else {}
            if new_code:
                sidecar["karaoke_code"] = new_code
                midi_meta["karaoke_code"] = new_code
            if new_source:
                sidecar["karaoke_source"] = new_source
                midi_meta["karaoke_source"] = new_source
            midi_meta.setdefault("source_filename", synth_name)
            sidecar["display_artist"] = new_disp_artist
            sidecar["display_title"] = new_disp_title
            sidecar["display_album"] = new_disp_album

            ext = midi_file.suffix
            new_midi_name = f"{title_dir}{ext}"
            if midi_file.name != new_midi_name:
                target_midi = midi_file.with_name(new_midi_name)
                if not target_midi.exists():
                    midi_file.rename(target_midi)
                    midi_meta["file"] = new_midi_name
            sidecar["midi_karaoke"] = midi_meta

            # Keep lyrics filename synced when renamed.
            ldir = song_dir / "lyrics"
            if ldir.is_dir():
                old_ttml = ldir / f"{cur_title}.ttml"
                new_ttml = ldir / f"{title_dir}.ttml"
                if old_ttml.is_file() and old_ttml != new_ttml and not new_ttml.exists():
                    old_ttml.rename(new_ttml)

            atomic_write_json(song_dir / ".kanta.json", sidecar, indent=None)

            if dir_changed:
                new_song_dir.parent.mkdir(parents=True, exist_ok=True)
                song_dir.rename(new_song_dir)
                _prune_empty_parents(song_dir, midi_root)
                renamed += 1
            else:
                sidecar_only += 1
        else:
            if dir_changed:
                renamed += 1
            else:
                sidecar_only += 1

    mode_label = "APPLIED" if args.apply else "DRY RUN"
    print(
        f"\n[{mode_label}] renamed={renamed}, sidecar_updated={sidecar_only}, "
        f"unchanged={unchanged}, collisions={collisions}, errors={errors}"
    )
    if args.apply and (renamed or sidecar_only):
        print("Rescanning SQLite library index ...")
        records = library.refresh_now()
        print(f"Done. {len(records)} total songs indexed in kanta.db.")


if __name__ == "__main__":
    main()