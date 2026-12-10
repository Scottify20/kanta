"""Download runtime assets (separation models and/or ffmpeg) into the Kanta data directory.

Usage:
    python scripts/fetch_assets.py [models] [ffmpeg] [--mode basic|karaoke|full]
                                   [--quality fast|balanced|studio]
                                   [--device cuda|mps|directml|vulkan|cpu]
                                   [--full]

Defaults to your active settings (mode, quality, and detected accelerator).
"""
from __future__ import annotations

import argparse
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.services.config import assets  # noqa: E402
from app.services.core.hardware import INFERENCE_DEVICES  # noqa: E402
from app.services.config.settings import (  # noqa: E402
    OUTPUT_MODES,
    SEPARATION_QUALITIES,
    get_inference_device,
    get_output_mode,
    get_separation_quality,
)


def _format_mb(num_bytes: int) -> str:
    mb = num_bytes / 1_000_000
    return f"{mb / 1000:.2f} GB" if mb >= 1000 else f"{mb:.0f} MB"


class _CliProgress:
    def __init__(self, label: str, total_bytes: int) -> None:
        self.label = label
        self.total = max(total_bytes, 1)
        self.done = 0
        self.start = time.monotonic()
        self.last_print = 0.0

    def update(self, chunk_bytes: int, label: str | None = None) -> None:
        if label:
            self.label = label
        self.done += chunk_bytes
        now = time.monotonic()
        if now - self.last_print < 0.25 and self.done < self.total:
            return
        self.last_print = now
        pct = min(99, int(self.done / self.total * 100))
        elapsed = max(0.01, now - self.start)
        speed = (self.done / 1_000_000) / elapsed
        line = (
            f"\r  {self.label}: {_format_mb(self.done)} / ~{_format_mb(self.total)} "
            f"({pct}%, {speed:.1f} MB/s)   "
        )
        print(line, end="", flush=True)

    def finish(self, message: str) -> None:
        elapsed = time.monotonic() - self.start
        print(f"\r  {message} ({elapsed:.1f}s)" + " " * 24)


def main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(description="Download Kanta runtime assets (ffmpeg & AI models)")
    parser.add_argument(
        "targets",
        nargs="*",
        choices=["models", "ffmpeg"],
        help="Assets to fetch (defaults to both models and ffmpeg)",
    )
    parser.add_argument("--mode", choices=list(OUTPUT_MODES), default=None, help="Separation mode")
    parser.add_argument("--full", action="store_true", help="Shorthand for --mode full")
    parser.add_argument(
        "--quality",
        choices=list(SEPARATION_QUALITIES),
        default=None,
        help="Quality preset (fast, balanced, studio)",
    )
    parser.add_argument(
        "--device",
        choices=list(INFERENCE_DEVICES),
        default=None,
        help="Target accelerator for model resolution",
    )
    args = parser.parse_args(argv)

    targets = set(args.targets) if args.targets else {"models", "ffmpeg"}
    mode = "full" if args.full else (args.mode or get_output_mode())
    quality = args.quality or get_separation_quality()
    device = args.device or get_inference_device()

    if "ffmpeg" in targets:
        if assets.ffmpeg_available():
            print("ffmpeg: already available (skipped)")
        else:
            print("ffmpeg: downloading ...")
            prog = _CliProgress("ffmpeg", assets.SIZE_FFMPEG)
            assets.fetch_ffmpeg(on_chunk=prog.update)
            prog.finish("ffmpeg installed")

    if "models" in targets:
        missing = assets.missing_files_for_mode(mode, device=device, separation_quality=quality)
        if not missing:
            print(f"models ({mode}/{quality} on {device}): all required models already installed")
            return
        est = assets.estimate_files_bytes(missing)
        print(
            f"models ({mode}/{quality} on {device}): downloading {len(missing)} file(s) "
            f"(~{_format_mb(est)}) ..."
        )
        prog = _CliProgress("models", est)
        current_label = {"text": "models"}

        def _on_start(name: str, idx: int, total: int) -> None:
            current_label["text"] = f"[{idx}/{total}] {name}"

        assets.fetch_models(
            mode,
            on_chunk=lambda n: prog.update(n, current_label["text"]),
            on_model_start=_on_start,
            device=device,
            separation_quality=quality,
        )
        prog.finish("All models ready")


if __name__ == "__main__":
    main(sys.argv[1:])