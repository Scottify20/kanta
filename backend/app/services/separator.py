import gc
import json
import logging
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import TYPE_CHECKING, Optional
import tqdm

if TYPE_CHECKING:
    from audio_separator.separator import Separator

from app.tasks import check_cancellation_and_update
from app.services.audio_file import read_audio_file
from app.services.metadata import (
    extract_metadata_and_setup_dirs,
    create_compressed_original_with_cover,
    convert_and_tag_stem,
)
from app.services.vocal_analysis import analyze_and_save_vocal_range
from app.services.lyrics import (
    consolidate_best_lyrics,
    fetch_and_save_lyrics,
    lyrics_locked,
)
from app.services.paths import (
    configure_environment,
    ffprobe_path,
    output_root_for_input,
    processing_dir,
    run_ffmpeg,
    seed_bundled_models,
    subprocess_kwargs,
)
from app.services.storage import ensure_output_root_available
from app.services.settings import (
    audio_extension,
    device_availability,
    find_song_directory,
    get_inference_device,
    get_keep_original,
    get_model_dir,
    get_output_dir,
)
from app.services.tagging import AUDIO_SUFFIXES


logger = logging.getLogger(__name__)


def _release_separator_memory(separator: Optional["Separator"] = None) -> None:
    """Explicitly release model weights and VRAM to prevent CUDA/WSL2 OOM crashes."""
    if separator is not None:
        try:
            if hasattr(separator, "model_instance"):
                separator.model_instance = None
        except Exception:
            pass
    gc.collect()
    torch = sys.modules.get("torch")
    if torch is not None:
        try:
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
                torch.cuda.ipc_collect()
        except Exception:
            pass


def _rmtree_safe(target: Path) -> None:
    """Remove a directory tree even when Windows/WSL files carry read-only bits."""
    for root, dirs, files in os.walk(target):
        for name in (*dirs, *files):
            try:
                os.chmod(os.path.join(root, name), stat.S_IWRITE | stat.S_IREAD)
            except OSError:
                pass
    shutil.rmtree(target)


class TaskProgressTqdm(tqdm.tqdm):
    """Interception wrapper for tqdm to update tasks_db during audio-separator inference."""
    _current_task_id: Optional[str] = None
    _start_pct: int = 0
    _end_pct: int = 100
    _step_prefix: str = "Processing"
    _last_log: float = 0.0

    @classmethod
    def set_task_context(cls, task_id: Optional[str], start_pct: int, end_pct: int, prefix: str):
        cls._current_task_id = task_id
        cls._start_pct = start_pct
        cls._end_pct = end_pct
        cls._step_prefix = prefix
        cls._last_log = 0.0

    def update(self, n=1):
        displayed = super().update(n)
        if self._current_task_id and self.total:
            fraction = self.n / self.total
            scaled_pct = int(self._start_pct + fraction * (self._end_pct - self._start_pct))

            rate = self.format_dict.get("rate")
            remaining = (self.total - self.n) / rate if rate else None
            eta_str = f" - ~{int(remaining)}s left" if remaining and remaining > 0 else ""

            step_text = f"{self._step_prefix} [{self.n}/{self.total} chunks]{eta_str}"
            check_cancellation_and_update(self._current_task_id, step_text, scaled_pct)
            now = time.monotonic()
            if rate and (now - self._last_log >= 5 or self.n >= self.total):
                logger.info(
                    "Task %s: %s, %.2f s/it",
                    self._current_task_id, step_text, 1 / rate,
                )
                type(self)._last_log = now
        return displayed


# Patch tqdm globally for audio-separator calls
tqdm.tqdm = TaskProgressTqdm


def _patch_librosa_compat() -> None:
    """audio-separator still calls librosa.get_duration(filename=...), removed in librosa 1.0."""
    import inspect
    import librosa

    if getattr(librosa.get_duration, "_kanta_patched", False):
        return
    if "filename" in inspect.signature(librosa.get_duration).parameters:
        return
    original = librosa.get_duration

    def get_duration(*args, filename=None, **kwargs):
        if filename is not None:
            kwargs.setdefault("path", filename)
        return original(*args, **kwargs)

    get_duration._kanta_patched = True  # type: ignore[attr-defined]
    librosa.get_duration = get_duration


def _separate(separator: "Separator", input_path: Path, expected: int, temp_dir: Path) -> list[Path]:
    """Run a separation and return absolute stem paths, failing loudly if nothing was written."""
    try:
        names = separator.separate(str(input_path))
    finally:
        TaskProgressTqdm.set_task_context(None, 0, 100, "Processing")
    paths = [
        Path(n) if Path(n).is_absolute() else temp_dir / n for n in (names or [])
    ]
    missing = [p for p in paths if not p.is_file()]
    if len(paths) < expected or missing:
        raise RuntimeError(
            f"Stem separation produced no usable output for {input_path.name} "
            f"(got {len(paths)} of {expected} files); see the backend log for the cause."
        )
    return paths


def _separator_input_path(input_path: Path, temp_dir: Path) -> Path:
    """Normalize formats that librosa/libsndfile cannot reliably decode for separation."""
    try:
        probe = subprocess.run(
            [
                ffprobe_path(),
                "-v",
                "error",
                "-select_streams",
                "a:0",
                "-show_entries",
                "stream=codec_name",
                "-of",
                "json",
                str(input_path),
            ],
            check=True,
            capture_output=True,
            text=True,
            **subprocess_kwargs(),
        )
        streams = json.loads(probe.stdout).get("streams", [])
    except (OSError, subprocess.CalledProcessError, json.JSONDecodeError) as exc:
        detail = getattr(exc, "stderr", None) or str(exc)
        raise RuntimeError(f"Could not inspect audio file {input_path.name}: {detail.strip()}") from exc

    codec = streams[0].get("codec_name") if streams else None
    if not codec:
        raise RuntimeError(f"No readable audio stream was found in {input_path.name}.")

    suffix = input_path.suffix.casefold()
    if (
        (suffix == ".flac" and codec == "flac")
        or (suffix == ".mp3" and codec == "mp3")
        or (suffix == ".wav" and codec.startswith("pcm_"))
    ):
        return input_path

    normalized = temp_dir / "separator_input.wav"
    try:
        run_ffmpeg(
            [
                "-v",
                "error",
                "-y",
                "-i",
                str(input_path),
                "-map",
                "0:a:0",
                "-vn",
                "-c:a",
                "pcm_s16le",
                "-ar",
                "44100",
                str(normalized),
            ],
            capture_output=True,
            text=True,
        )
    except (OSError, subprocess.CalledProcessError) as exc:
        detail = getattr(exc, "stderr", None) or str(exc)
        raise RuntimeError(f"Could not decode audio file {input_path.name}: {detail.strip()}") from exc
    if not normalized.is_file() or normalized.stat().st_size == 0:
        raise RuntimeError(f"FFmpeg produced no decoded audio for {input_path.name}.")
    return normalized


def _create_separator(temp_dir: Path) -> "Separator":
    from audio_separator.separator import Separator

    configure_environment()
    _patch_librosa_compat()
    temp_dir.mkdir(parents=True, exist_ok=True)
    seed_bundled_models(get_model_dir())
    separator = Separator(
        model_file_dir=str(get_model_dir()), output_dir=str(temp_dir), output_format="wav"
    )
    _apply_inference_device(separator)
    return separator


def _apply_inference_device(separator: "Separator") -> None:
    """Override audio-separator's auto-detected device with the configured one."""
    device = get_inference_device()
    if device == "cpu":
        separator.torch_device = separator.torch_device_cpu
        separator.onnx_execution_provider = ["CPUExecutionProvider"]
    elif device == "mps" and device_availability().get("mps"):
        import torch

        separator.torch_device = torch.device("mps")
        separator.onnx_execution_provider = ["CoreMLExecutionProvider", "CPUExecutionProvider"]
    elif device == "directml" and device_availability().get("directml"):
        separator.torch_device = separator.torch_device_cpu
        separator.onnx_execution_provider = ["DmlExecutionProvider", "CPUExecutionProvider"]
    elif device == "vulkan" and device_availability().get("vulkan"):
        import torch

        separator.torch_device = torch.device("vulkan")
        separator.onnx_execution_provider = ["CPUExecutionProvider"]


def _prepare_song_directory(
    output_root: Path,
    artist: str,
    album: str,
    title: str,
    temp_song_dir: Path,
) -> Path:
    """Merge into an existing incomplete song folder when present, preserving stems, cover & sidecar."""
    existing = find_song_directory(artist, album, title)
    if existing and os.access(existing[0], os.W_OK):
        final_song_dir = existing[0]
    else:
        final_song_dir = output_root / artist / album / title

    if final_song_dir.exists():
        for sub in ("covers", "lyrics", "stems"):
            (final_song_dir / sub).mkdir(parents=True, exist_ok=True)
        temp_cover = temp_song_dir / "covers" / "cover.jpg"
        existing_cover = final_song_dir / "covers" / "cover.jpg"
        if temp_cover.is_file() and (not existing_cover.is_file() or existing_cover.stat().st_size == 0):
            shutil.copy2(temp_cover, existing_cover)
        _rmtree_safe(temp_song_dir)
    else:
        final_song_dir.parent.mkdir(parents=True, exist_ok=True)
        temp_song_dir.rename(final_song_dir)
    return final_song_dir


def _merge_input_lyrics(input_file_path: Path, song_dir: Path, title: str) -> None:
    """Compare any uploaded lyrics sidecars against existing lyrics and keep the single best file."""
    lyrics_dir = song_dir / "lyrics"
    lyrics_dir.mkdir(parents=True, exist_ok=True)
    uploaded = [
        input_file_path.with_suffix(suffix)
        for suffix in (".ttml", ".lrc")
        if input_file_path.with_suffix(suffix).is_file()
    ]
    if lyrics_locked(lyrics_dir) and not uploaded:
        return
    if uploaded:
        consolidate_best_lyrics(lyrics_dir, title, extra_candidates=uploaded)
    else:
        consolidate_best_lyrics(lyrics_dir, title)


def _prune_stale_stem_variants(stems_dir: Path, stem_label: str, keep_path: Path) -> None:
    """Remove older stems for the same role with a different extension (e.g. .mp3 vs .flac)."""
    suffix_tag = f"({stem_label})".casefold()
    try:
        for existing in stems_dir.iterdir():
            if (
                existing.is_file()
                and existing != keep_path
                and existing.suffix.lower() in AUDIO_SUFFIXES
                and existing.stem.casefold().endswith(suffix_tag)
            ):
                existing.unlink(missing_ok=True)
    except OSError:
        pass


def run_basic_pipeline(input_file_path: Path, task_id: Optional[str] = None) -> Path:
    output_root = output_root_for_input(input_file_path, get_output_dir())
    ensure_output_root_available(output_root)
    temp_root = processing_dir(output_root)
    temp_root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="basic-", dir=temp_root) as temp:
        return _run_basic_pipeline(input_file_path, output_root, Path(temp), task_id)


def _run_basic_pipeline(input_file_path: Path, output_root: Path, temp_dir: Path, task_id: Optional[str]) -> Path:
    ext = audio_extension()
    check_cancellation_and_update(task_id, "Extracting audio metadata...", 5)
    separator_input = _separator_input_path(input_file_path, temp_dir)
    audio_info = read_audio_file(input_file_path)

    temp_song_dir = temp_dir / "song"
    (
        raw_artist,
        raw_album,
        raw_title,
        artist,
        album,
        title,
        stems_dir,
        cover_path,
    ) = extract_metadata_and_setup_dirs(input_file_path, temp_song_dir)

    final_song_dir = _prepare_song_directory(output_root, artist, album, title, temp_song_dir)
    _merge_input_lyrics(input_file_path, final_song_dir, title)

    stems_dir = final_song_dir / "stems"
    cover_path = final_song_dir / "covers" / "cover.jpg"

    check_cancellation_and_update(task_id, "Fetching lyrics (TTML/LRC)...", 15)
    fetch_and_save_lyrics(
        final_song_dir,
        raw_artist,
        raw_album,
        raw_title,
        title,
        audio_info.info.length if audio_info and audio_info.info else None,
    )

    check_cancellation_and_update(task_id, "Creating original audio...", 25)
    if get_keep_original():
        master_target = final_song_dir / f"{title}{ext}"
        if not master_target.is_file():
            create_compressed_original_with_cover(
                input_file_path,
                master_target,
                cover_path,
                raw_artist,
                raw_album,
                raw_title,
            )

    separator: Optional["Separator"] = None
    try:
        TaskProgressTqdm.set_task_context(task_id, 25, 80, "BS-RoFormer Separating")
        separator = _create_separator(temp_dir)
        separator.load_model("model_bs_roformer_ep_317_sdr_12.9755.ckpt")
        pass1_files = _separate(separator, separator_input, 2, temp_dir)
    finally:
        _release_separator_memory(separator)
        separator = None

    check_cancellation_and_update(task_id, "Converting stems...", 85)
    inst_stem_path = stems_dir / f"{title} (Instrumental){ext}"
    convert_and_tag_stem(
        pass1_files[0],
        inst_stem_path,
        raw_artist,
        raw_album,
        f"{raw_title} (Instrumental)",
        input_file_path,
        cover_path,
    )
    _prune_stale_stem_variants(stems_dir, "Instrumental", inst_stem_path)

    vocal_stem_path = stems_dir / f"{title} (Vocals){ext}"
    convert_and_tag_stem(
        pass1_files[1],
        vocal_stem_path,
        raw_artist,
        raw_album,
        f"{raw_title} (Vocals)",
        input_file_path,
        cover_path,
    )
    _prune_stale_stem_variants(stems_dir, "Vocals", vocal_stem_path)

    analyze_and_save_vocal_range(final_song_dir, vocal_stem_path)

    check_cancellation_and_update(task_id, "Finalizing...", 95)
    return final_song_dir


def run_karaoke_pipeline(input_file_path: Path, task_id: Optional[str] = None) -> Path:
    output_root = output_root_for_input(input_file_path, get_output_dir())
    ensure_output_root_available(output_root)
    temp_root = processing_dir(output_root)
    temp_root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="karaoke-", dir=temp_root) as temp:
        return _run_karaoke_pipeline(input_file_path, output_root, Path(temp), task_id)


def _run_karaoke_pipeline(input_file_path: Path, output_root: Path, temp_dir: Path, task_id: Optional[str]) -> Path:
    ext = audio_extension()
    check_cancellation_and_update(task_id, "Extracting metadata...", 5)
    separator_input = _separator_input_path(input_file_path, temp_dir)
    audio_info = read_audio_file(input_file_path)

    temp_song_dir = temp_dir / "song"
    (
        raw_artist,
        raw_album,
        raw_title,
        artist,
        album,
        title,
        stems_dir,
        cover_path,
    ) = extract_metadata_and_setup_dirs(input_file_path, temp_song_dir)

    final_song_dir = _prepare_song_directory(output_root, artist, album, title, temp_song_dir)
    _merge_input_lyrics(input_file_path, final_song_dir, title)

    stems_dir = final_song_dir / "stems"
    cover_path = final_song_dir / "covers" / "cover.jpg"

    check_cancellation_and_update(task_id, "Fetching lyrics...", 10)
    fetch_and_save_lyrics(
        final_song_dir,
        raw_artist,
        raw_album,
        raw_title,
        title,
        audio_info.info.length if audio_info and audio_info.info else None,
    )

    check_cancellation_and_update(task_id, "Creating master original...", 15)
    if get_keep_original():
        master_target = final_song_dir / f"{title}{ext}"
        if not master_target.is_file():
            create_compressed_original_with_cover(
                input_file_path,
                master_target,
                cover_path,
                raw_artist,
                raw_album,
                raw_title,
            )

    separator: Optional["Separator"] = None
    try:
        separator = _create_separator(temp_dir)

        # Pass 1: BS-RoFormer (15% -> 40%)
        TaskProgressTqdm.set_task_context(task_id, 15, 40, "Pass 1/3 (BS-RoFormer)")
        separator.load_model("model_bs_roformer_ep_317_sdr_12.9755.ckpt")
        pass1_files = _separate(separator, separator_input, 2, temp_dir)
        _release_separator_memory(separator)

        vocal_pass2_input = temp_dir / "vocal_temp.wav"
        shutil.copy(pass1_files[1], vocal_pass2_input)

        inst_stem_path = stems_dir / f"{title} (Instrumental){ext}"
        convert_and_tag_stem(
            pass1_files[0],
            inst_stem_path,
            raw_artist,
            raw_album,
            f"{raw_title} (Instrumental)",
            input_file_path,
            cover_path,
        )
        _prune_stale_stem_variants(stems_dir, "Instrumental", inst_stem_path)

        vocal_stem_path = stems_dir / f"{title} (Vocals){ext}"
        convert_and_tag_stem(
            pass1_files[1],
            vocal_stem_path,
            raw_artist,
            raw_album,
            f"{raw_title} (Vocals)",
            input_file_path,
            cover_path,
        )
        _prune_stale_stem_variants(stems_dir, "Vocals", vocal_stem_path)

        # Pass 2: Lead/Backing Vocals (40% -> 65%)
        TaskProgressTqdm.set_task_context(task_id, 40, 65, "Pass 2/3 (Karaoke Split)")
        separator.load_model("mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt")
        pass2_files = _separate(separator, vocal_pass2_input, 2, temp_dir)
        _release_separator_memory(separator)

        lead_vocal_stem_path = stems_dir / f"{title} (Lead Vocals){ext}"
        convert_and_tag_stem(
            pass2_files[1],
            lead_vocal_stem_path,
            raw_artist,
            raw_album,
            f"{raw_title} (Lead Vocals)",
            input_file_path,
            cover_path,
        )
        _prune_stale_stem_variants(stems_dir, "Lead Vocals", lead_vocal_stem_path)

        backing_vocal_stem_path = stems_dir / f"{title} (Backing Vocals){ext}"
        convert_and_tag_stem(
            pass2_files[0],
            backing_vocal_stem_path,
            raw_artist,
            raw_album,
            f"{raw_title} (Backing Vocals)",
            input_file_path,
            cover_path,
        )
        _prune_stale_stem_variants(stems_dir, "Backing Vocals", backing_vocal_stem_path)

        # Prefer Lead Vocals for monophonic accuracy, falling back to full Vocals if sparse or duet-split.
        analyze_and_save_vocal_range(
            final_song_dir,
            lead_vocal_stem_path,
            fallback_audio_path=vocal_stem_path,
        )
        if vocal_pass2_input.exists():
            vocal_pass2_input.unlink()

        # Pass 3: Multi-Instruments (65% -> 90%)
        TaskProgressTqdm.set_task_context(task_id, 65, 90, "Pass 3/3 (Demucs 6s)")
        separator.load_model("htdemucs_6s.yaml")
        pass3_files = _separate(separator, separator_input, 1, temp_dir)
    finally:
        _release_separator_memory(separator)
        separator = None

    for wav_file in pass3_files:
        stem_type = wav_file.name.split("_(")[-1].split(")")[0].title()
        if stem_type.lower() in ["vocals", "instrumental"]:
            if wav_file.exists():
                wav_file.unlink()
            continue
        stem_target = stems_dir / f"{title} ({stem_type}){ext}"
        convert_and_tag_stem(
            wav_file,
            stem_target,
            raw_artist,
            raw_album,
            f"{raw_title} ({stem_type})",
            input_file_path,
            cover_path,
        )
        _prune_stale_stem_variants(stems_dir, stem_type, stem_target)

    check_cancellation_and_update(task_id, "Finalizing files...", 95)
    return final_song_dir