# 1. Dry-run preview (shows counts and skipped reasons)
#       python scripts\convert_mp3_to_opus.py "D:\Path\To\Separated" --show-skipped

# 2. Fast NVMe/SSD run using default workers (CPU threads - 2), keeping MP3 backups
#       python scripts\convert_mp3_to_opus.py "D:\Path\To\Separated" --apply --backup-dir "D:\Kanta_MP3_Backup"

# 3. Faster run for huge libraries (complexity 8 instead of 10, explicit worker count)
#       python scripts\convert_mp3_to_opus.py "D:\Path\To\Separated" --apply --workers 14 --compression-level 8 --backup-dir "D:\Kanta_MP3_Backup"

# 4. Gentler run for a mechanical HDD or external USB drive
#       python scripts\convert_mp3_to_opus.py "D:\Path\To\Separated" --apply --workers 4 --backup-dir "D:\Kanta_MP3_Backup"

# 5. Resume after Ctrl+C (already-converted songs are skipped automatically)
#       python scripts\convert_mp3_to_opus.py "D:\Path\To\Separated" --apply --backup-dir "D:\Kanta_MP3_Backup"

# 6. Convert all MP3 bitrates (including 128k–256k) to 128k Opus without keeping backups
#       python scripts\convert_mp3_to_opus.py "D:\Path\To\Separated" --apply --min-bitrate 0 --bitrate 128 --delete-source


#!/usr/bin/env python3
"""Recursively convert MP3 files to Opus with Kanta-compatible tags and configurable hardware/codec flags."""
from __future__ import annotations

import argparse
import base64
from concurrent.futures import Future, ThreadPoolExecutor, as_completed
from dataclasses import dataclass
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import threading
from typing import Optional

import mutagen
from mutagen.flac import Picture
from mutagen.id3 import ID3
from mutagen.mp3 import MP3
from mutagen.oggopus import OggOpus

_SKIP_DIR_NAMES = {"temp", "uploads", "system volume information"}
_VALID_VORBIS_KEY = re.compile(r"[ -<>-~]+")
_ID3_TO_VORBIS = {
    "TIT2": "title",          # Preserves raw stem suffixes like "(Lead Vocals)"
    "TPE1": "artist",
    "TALB": "album",
    "TPE2": "albumartist",
    "TDRC": "date",
    "TCON": "genre",
    "TRCK": "tracknumber",
    "TPOS": "discnumber",
    "TCOM": "composer",
    "TBPM": "bpm",
    "TKEY": "initialkey",
}
_KEY_TXXX_NAMES = {"key", "initialkey", "musicalkey"}
_REPLAYGAIN_TXXX = {
    "REPLAYGAIN_TRACK_GAIN": "replaygain_track_gain",
    "REPLAYGAIN_TRACK_PEAK": "replaygain_track_peak",
    "REPLAYGAIN_ALBUM_GAIN": "replaygain_album_gain",
    "REPLAYGAIN_ALBUM_PEAK": "replaygain_album_peak",
}


@dataclass
class FileResult:
    status: str  # "converted" | "dry_run" | "skipped" | "failed" | "cancelled"
    src: Path
    dst: Optional[Path] = None
    src_bytes: int = 0
    dst_bytes: int = 0
    reason: str = ""


class ProcessController:
    """Coordinates graceful Ctrl+C shutdown and cleanup of active FFmpeg subprocesses."""

    def __init__(self) -> None:
        self.stop_event = threading.Event()
        self._lock = threading.Lock()
        self._active: set[subprocess.Popen[str]] = set()

    def register(self, proc: subprocess.Popen[str]) -> bool:
        with self._lock:
            if self.stop_event.is_set():
                return False
            self._active.add(proc)
            return True

    def unregister(self, proc: subprocess.Popen[str]) -> None:
        with self._lock:
            self._active.discard(proc)

    def stop_all(self, *, force: bool = False) -> None:
        self.stop_event.set()
        with self._lock:
            procs = list(self._active)
        for proc in procs:
            try:
                if proc.poll() is None:
                    proc.kill() if force else proc.terminate()
            except OSError:
                pass


def default_workers() -> int:
    cpu_count = os.cpu_count() or 2
    return max(1, cpu_count - 2)


def resolve_ffmpeg(explicit: Optional[str]) -> str:
    candidates: list[str] = []
    if explicit:
        candidates.append(explicit)
    env_ff = os.environ.get("KANTA_FFMPEG")
    if env_ff:
        candidates.append(env_ff)
    which_ff = shutil.which("ffmpeg")
    if which_ff:
        candidates.append(which_ff)

    appdata = os.environ.get("APPDATA")
    if appdata:
        candidates.append(str(Path(appdata) / "Kanta" / "bin" / "ffmpeg.exe"))

    for cand in candidates:
        p = Path(cand)
        if p.is_file():
            return str(p)
        found = shutil.which(cand)
        if found:
            return found

    raise FileNotFoundError(
        "FFmpeg not found. Pass --ffmpeg, set KANTA_FFMPEG, or add ffmpeg to PATH."
    )


def iter_mp3_files(root: Path) -> list[Path]:
    """Walk subfolders while skipping Kanta work directories (temp, uploads, hidden dirs)."""
    found: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(
            d for d in dirnames
            if d.casefold() not in _SKIP_DIR_NAMES and not d.startswith((".", "$"))
        )
        for name in sorted(filenames):
            if name.lower().endswith(".mp3") and not name.startswith("."):
                found.append(Path(dirpath) / name)
    return found


def detect_mime(data: bytes) -> str:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "image/webp"
    return "image/jpeg"


def encode_vorbis_picture(image_data: bytes, mime: Optional[str] = None, desc: str = "Cover") -> str:
    pic = Picture()
    pic.type = 3
    pic.mime = mime or detect_mime(image_data)
    pic.desc = desc
    pic.data = image_data
    return base64.b64encode(pic.write()).decode("ascii")


def inspect_mp3(path: Path) -> tuple[Optional[int], Optional[float], Optional[MP3]]:
    """Return (bitrate_kbps, duration_seconds, mutagen_mp3) if readable MP3."""
    try:
        audio = mutagen.File(path)
    except mutagen.MutagenError:
        return None, None, None
    if not isinstance(audio, MP3) or audio.info is None:
        return None, None, None

    duration = float(audio.info.length) if audio.info.length else None
    raw_bitrate = getattr(audio.info, "bitrate", None)
    kbps: Optional[int] = None
    if isinstance(raw_bitrate, (int, float)) and raw_bitrate > 0:
        kbps = int(round(float(raw_bitrate) / 1000.0))
    elif duration and duration > 1.0:
        try:
            kbps = int(round((path.stat().st_size * 8.0) / duration / 1000.0))
        except OSError:
            kbps = None

    return kbps, duration, audio


def copy_id3_tags_to_opus(src_mp3: Path, src_audio: MP3, dst_opus: Path) -> None:
    """Copy standard, extended Kanta tags (incl. TKEY/COMM/ReplayGain), TXXX, and APIC cover art."""
    opus = OggOpus(dst_opus)

    try:
        easy = mutagen.File(src_mp3, easy=True)
        if easy and easy.tags:
            for key, values in easy.tags.items():
                k = str(key)
                if not _VALID_VORBIS_KEY.fullmatch(k):
                    continue
                vals = [str(v) for v in values] if isinstance(values, (list, tuple)) else [str(values)]
                if vals:
                    opus[k] = vals
    except mutagen.MutagenError:
        pass

    tags = src_audio.tags
    if isinstance(tags, ID3):
        for frame_id, vorbis_key in _ID3_TO_VORBIS.items():
            frame = tags.get(frame_id)
            if frame is not None and getattr(frame, "text", None):
                vals = [str(v) for v in frame.text if str(v).strip() != ""]
                if vals:
                    opus[vorbis_key] = vals

        comments = tags.getall("COMM")
        if comments and getattr(comments[0], "text", None):
            c_vals = [str(v) for v in comments[0].text if str(v).strip() != ""]
            if c_vals:
                opus["comment"] = c_vals

        for frame in tags.getall("TXXX"):
            desc = (frame.desc or "").strip()
            vals = [str(v) for v in frame.text if str(v).strip() != ""]
            if not desc or not vals:
                continue
            upper_desc = desc.upper()
            if upper_desc in _REPLAYGAIN_TXXX:
                opus[_REPLAYGAIN_TXXX[upper_desc]] = vals
            elif desc.casefold() in _KEY_TXXX_NAMES and "initialkey" not in opus:
                opus["initialkey"] = vals
            elif _VALID_VORBIS_KEY.fullmatch(desc):
                opus[desc] = vals

        apics = tags.getall("APIC")
        if apics:
            chosen = next((a for a in apics if getattr(a, "type", None) == 3), apics[0])
            if getattr(chosen, "data", None):
                opus["metadata_block_picture"] = [
                    encode_vorbis_picture(
                        chosen.data,
                        mime=getattr(chosen, "mime", None) or None,
                        desc=getattr(chosen, "desc", "") or "Cover",
                    )
                ]

    opus.save()


def convert_one(
    src: Path,
    *,
    root: Path,
    ffmpeg_bin: str,
    min_bitrate: int,
    target_bitrate: int,
    vbr_mode: str,
    compression_level: int,
    application: str,
    ffmpeg_threads: int,
    overwrite: bool,
    delete_source: bool,
    backup_dir: Optional[Path],
    dry_run: bool,
    controller: ProcessController,
) -> FileResult:
    if controller.stop_event.is_set():
        return FileResult("cancelled", src, reason="interrupted")

    try:
        src_size = src.stat().st_size
    except OSError as exc:
        return FileResult("failed", src, reason=f"stat failed: {exc}")

    kbps, src_duration, src_audio = inspect_mp3(src)
    if src_audio is None or kbps is None:
        return FileResult("skipped", src, src_bytes=src_size, reason="not a readable MP3")

    if kbps < min_bitrate:
        return FileResult("skipped", src, src_bytes=src_size, reason=f"{kbps} kbps < {min_bitrate} kbps")

    dst = src.with_suffix(".opus")
    if dst.exists() and not overwrite:
        return FileResult("skipped", src, dst=dst, src_bytes=src_size, reason="target .opus already exists")

    if dry_run:
        return FileResult(
            "dry_run",
            src,
            dst=dst,
            src_bytes=src_size,
            reason=f"{kbps}k -> {target_bitrate}k opus (vbr={vbr_mode}, comp={compression_level})",
        )

    # Ends in .part so Kanta's AUDIO_SUFFIXES scanner ignores leftover files even after a hard kill.
    tmp_out = dst.with_name(f".{dst.stem}.{os.getpid()}.tmp.opus.part")
    proc: Optional[subprocess.Popen[str]] = None
    try:
        thread_arg = str(ffmpeg_threads)
        cmd = [
            ffmpeg_bin,
            "-hide_banner",
            "-v", "error",
            "-y",
            "-threads", thread_arg,
            "-i", str(src),
            "-map", "0:a:0",
            "-vn",
            "-ac", "2",
            "-threads", thread_arg,
            "-c:a", "libopus",
            "-b:a", f"{target_bitrate}k",
            "-vbr", vbr_mode,
            "-compression_level", str(compression_level),
            "-application", application,
            "-map_metadata", "0",
            "-map_chapters", "0",
            "-f", "opus",
            str(tmp_out),
        ]
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        if not controller.register(proc):
            try:
                proc.terminate()
                proc.communicate(timeout=2)
            except (OSError, subprocess.TimeoutExpired):
                try:
                    proc.kill()
                except OSError:
                    pass
            return FileResult("cancelled", src, dst=dst, src_bytes=src_size, reason="interrupted")

        _stdout, stderr = proc.communicate()
        returncode = proc.returncode
        controller.unregister(proc)
        proc = None

        if controller.stop_event.is_set():
            raise InterruptedError("interrupted")
        if returncode != 0:
            raise RuntimeError(stderr.strip() or f"ffmpeg exited with {returncode}")

        copy_id3_tags_to_opus(src, src_audio, tmp_out)

        # Verify output integrity & duration before committing.
        out_audio = OggOpus(tmp_out)
        out_len = float(out_audio.info.length) if out_audio.info else 0.0
        out_size = tmp_out.stat().st_size
        if out_size <= 0 or out_len <= 0:
            raise RuntimeError("Encoded Opus file is empty or unreadable")
        if src_duration and abs(out_len - src_duration) > max(1.5, src_duration * 0.02):
            raise RuntimeError(f"Duration mismatch (src={src_duration:.2f}s, opus={out_len:.2f}s)")

        if controller.stop_event.is_set():
            raise InterruptedError("interrupted")

        os.replace(tmp_out, dst)

        if backup_dir is not None:
            backup_target = backup_dir / src.relative_to(root)
            backup_target.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(src), str(backup_target))
        elif delete_source:
            src.unlink()

        return FileResult(
            "converted",
            src,
            dst=dst,
            src_bytes=src_size,
            dst_bytes=out_size,
            reason=f"{kbps}k -> {target_bitrate}k",
        )
    except InterruptedError:
        if tmp_out.exists():
            try:
                tmp_out.unlink()
            except OSError:
                pass
        return FileResult("cancelled", src, dst=dst, src_bytes=src_size, reason="interrupted")
    except Exception as exc:
        if proc is not None:
            controller.unregister(proc)
            try:
                if proc.poll() is None:
                    proc.kill()
            except OSError:
                pass
        if tmp_out.exists():
            try:
                tmp_out.unlink()
            except OSError:
                pass
        if controller.stop_event.is_set():
            return FileResult("cancelled", src, dst=dst, src_bytes=src_size, reason="interrupted")
        return FileResult("failed", src, dst=dst, src_bytes=src_size, reason=str(exc))


def format_mb(num_bytes: int) -> str:
    return f"{num_bytes / (1024 * 1024):.1f} MB"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Recursively convert MP3 files to Opus (Kanta-compatible)."
    )
    parser.add_argument("root", type=Path, help="Root folder containing Kanta song subfolders")
    parser.add_argument("--min-bitrate", type=int, default=300, help="Minimum MP3 bitrate in kbps (0 converts all; default: 300)")
    parser.add_argument("--bitrate", type=int, default=192, help="Target Opus bitrate in kbps, 6-510 (default: 192)")
    parser.add_argument("--vbr", choices=("on", "constrained", "off"), default="on", help="Opus VBR mode (default: on)")
    parser.add_argument(
        "--compression-level",
        type=int,
        default=10,
        help="libopus complexity 0-10; 10 = best quality, 7-8 = faster (default: 10)",
    )
    parser.add_argument(
        "--application",
        choices=("audio", "voip", "lowdelay"),
        default="audio",
        help="libopus tuning mode (default: audio)",
    )
    parser.add_argument(
        "--workers",
        type=int,
        default=default_workers(),
        help=f"Parallel FFmpeg jobs (default: {default_workers()}, i.e. CPU threads - 2)",
    )
    parser.add_argument(
        "--ffmpeg-threads",
        type=int,
        default=1,
        help="Threads per FFmpeg process; 0 = auto (default: 1)",
    )
    parser.add_argument("--ffmpeg", type=str, default=None, help="Explicit path to ffmpeg executable")
    parser.add_argument("--apply", action="store_true", help="Actually convert files (default is dry-run preview)")
    parser.add_argument("--overwrite", action="store_true", help="Overwrite existing .opus files")
    parser.add_argument("--show-skipped", action="store_true", help="Print skipped files and reasons")

    source_action = parser.add_mutually_exclusive_group()
    source_action.add_argument(
        "--backup-dir",
        type=Path,
        default=None,
        help="Move verified original .mp3 files here (preserving folder structure, outside root)",
    )
    source_action.add_argument(
        "--delete-source",
        action="store_true",
        help="Permanently delete original .mp3 after verified conversion (requires --apply)",
    )
    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()

    if args.min_bitrate < 0:
        parser.error("--min-bitrate must be >= 0")
    if not (6 <= args.bitrate <= 510):
        parser.error("--bitrate must be between 6 and 510 kbps")
    if not (0 <= args.compression_level <= 10):
        parser.error("--compression-level must be between 0 and 10")
    if args.workers < 1:
        parser.error("--workers must be >= 1")
    if args.ffmpeg_threads < 0:
        parser.error("--ffmpeg-threads must be >= 0")

    root = Path(args.root).expanduser().resolve()
    if not root.is_dir():
        print(f"Error: directory not found: {root}", file=sys.stderr)
        return 2

    backup_dir: Optional[Path] = None
    if args.backup_dir is not None:
        resolved_backup = Path(args.backup_dir).expanduser().resolve()
        if resolved_backup == root or resolved_backup.is_relative_to(root):
            print("Error: --backup-dir must be outside the target library root.", file=sys.stderr)
            return 2
        backup_dir = resolved_backup

    dry_run = not args.apply
    if not dry_run and not args.delete_source and backup_dir is None:
        print(
            "Warning: keeping .mp3 files inside the library alongside .opus will cause duplicate stems in Kanta.\n"
            "Pass --backup-dir <outside-folder> (recommended) or --delete-source.\n",
            file=sys.stderr,
        )

    ffmpeg_bin = "ffmpeg" if dry_run else resolve_ffmpeg(args.ffmpeg)
    mp3_files = iter_mp3_files(root)
    if not mp3_files:
        print(f"No .mp3 files found under {root}")
        return 0

    if dry_run:
        mode_label = "DRY RUN"
    elif backup_dir is not None:
        mode_label = f"CONVERT + MOVE MP3 -> {backup_dir}"
    elif args.delete_source:
        mode_label = "CONVERT + DELETE MP3"
    else:
        mode_label = "CONVERT (KEEP MP3 IN PLACE)"

    print(
        f"[{mode_label}] Scanning {len(mp3_files)} MP3 file(s) under {root}\n"
        f"  min={args.min_bitrate}k -> {args.bitrate}k opus | vbr={args.vbr} | "
        f"comp={args.compression_level} | app={args.application} | "
        f"workers={args.workers} | ffmpeg-threads={args.ffmpeg_threads}\n"
    )

    counts = {"converted": 0, "dry_run": 0, "skipped": 0, "failed": 0, "cancelled": 0}
    total_src = 0
    total_dst = 0
    failures: list[FileResult] = []
    interrupted = False
    controller = ProcessController()

    pool = ThreadPoolExecutor(max_workers=args.workers)
    futures: list[Future[FileResult]] = []
    try:
        futures = [
            pool.submit(
                convert_one,
                path,
                root=root,
                ffmpeg_bin=ffmpeg_bin,
                min_bitrate=args.min_bitrate,
                target_bitrate=args.bitrate,
                vbr_mode=args.vbr,
                compression_level=args.compression_level,
                application=args.application,
                ffmpeg_threads=args.ffmpeg_threads,
                overwrite=args.overwrite,
                delete_source=args.delete_source,
                backup_dir=backup_dir,
                dry_run=dry_run,
                controller=controller,
            )
            for path in mp3_files
        ]
        for idx, fut in enumerate(as_completed(futures), start=1):
            res = fut.result()
            counts[res.status] += 1
            rel = res.src.relative_to(root)
            if res.status == "converted":
                total_src += res.src_bytes
                total_dst += res.dst_bytes
                saved_pct = (1.0 - (res.dst_bytes / max(1, res.src_bytes))) * 100.0
                print(
                    f"[{idx}/{len(mp3_files)}] OK   {rel} "
                    f"({format_mb(res.src_bytes)} -> {format_mb(res.dst_bytes)}, -{saved_pct:.0f}%)"
                )
            elif res.status == "dry_run":
                total_src += res.src_bytes
                print(f"[{idx}/{len(mp3_files)}] PLAN {rel} ({format_mb(res.src_bytes)}, {res.reason})")
            elif res.status == "skipped" and args.show_skipped:
                print(f"[{idx}/{len(mp3_files)}] SKIP {rel} ({res.reason})")
            elif res.status == "failed":
                failures.append(res)
                print(f"[{idx}/{len(mp3_files)}] FAIL {rel}: {res.reason}", file=sys.stderr)
        pool.shutdown(wait=True)
    except KeyboardInterrupt:
        interrupted = True
        print("\nInterrupted (Ctrl+C). Stopping active FFmpeg jobs and cleaning temp files...", file=sys.stderr)
        controller.stop_all(force=False)
        try:
            pool.shutdown(wait=True, cancel_futures=True)
        except KeyboardInterrupt:
            controller.stop_all(force=True)
            pool.shutdown(wait=False, cancel_futures=True)

    print("\n--- Summary ---")
    if dry_run:
        print(f"Would convert: {counts['dry_run']} file(s) ({format_mb(total_src)} total source)")
        print(f"Would skip:    {counts['skipped']} file(s)")
        if interrupted:
            print("Stopped early before scanning all files.")
        else:
            print("Run again with --apply --backup-dir <folder> (or --delete-source) to execute.")
    else:
        saved = total_src - total_dst
        print(f"Converted: {counts['converted']} file(s)")
        print(f"Skipped:   {counts['skipped']} file(s)")
        print(f"Failed:    {counts['failed']} file(s)")
        if interrupted:
            print(f"Cancelled: {counts['cancelled']} active job(s) (re-run the same command to resume)")
        print(f"Size:      {format_mb(total_src)} -> {format_mb(total_dst)} (saved {format_mb(saved)})")

    if failures:
        print("\nFailed files:", file=sys.stderr)
        for f in failures:
            print(f"  - {f.src}: {f.reason}", file=sys.stderr)
        return 1
    return 130 if interrupted else 0


if __name__ == "__main__":
    raise SystemExit(main())