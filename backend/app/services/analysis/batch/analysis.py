"""Hardware-aware parallel batch & targeted audio analysis with GPU handoff, MIDI-safe skipping, and 3-stem upgrade."""
from __future__ import annotations

from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
import json
import logging
import os
import queue
import re
import tempfile
import threading
from pathlib import Path
from typing import Any, Callable, Dict, Optional

from app.services.catalog import service as library
from app.services.separation import pipeline as separator_service
from app.services.core.fsutil import atomic_write_json
from app.services.core.hardware import batch_analysis_budget
from app.services.media.metadata import convert_and_tag_stem
from app.services.midi.karaoke import (
    find_song_midi_file,
    midi_melody_path,
    parse_midi_karaoke,
    summarize_midi_vocal_range,
)
from app.services.core.paths import run_ffmpeg
from app.services.core.power_guard import background_worker_priority, configure_worker_cpu_threads
from app.services.separation.runtime import (
    SeparationYieldException,
    acquire_warm_separator,
    batch_gpu_use,
    mark_separation_active,
    register_batch_gpu_cleanup,
    unregister_batch_gpu_cleanup,
)
from app.services.config.model_registry import KARAOKE_MDX_MODEL
from app.services.config.settings import (
    audio_extension,
    get_analysis_karaoke_split,
    get_inference_device,
    get_output_quality,
    get_separation_quality,
    resolve_karaoke_split_model,
)
from app.services.media.tagging import AUDIO_SUFFIXES, audio_files, read_display_names, write_tags
from app.services.analysis.pitch_guide import schedule_pitch_guide_refresh
from app.services.analysis.vocal_fx import VOCAL_PROFILE_SCHEMA_VERSION
from app.services.analysis.vocal_analysis import (
    analyze_and_save_track_metadata,
    analyze_and_save_vocal_range,
    profile_needs_upgrade,
)
from app.tasks import (
    TaskCancelledException,
    check_cancellation_and_update,
    clear_task_control,
    tasks_db,
)

REFERENCE_LUFS = -18.0
logger = logging.getLogger("uvicorn")
_single_karaoke_lock = threading.Lock()


def find_vocal_stems(song_dir: Path) -> tuple[Optional[Path], Optional[Path], Optional[Path]]:
    stems_dir = song_dir / "stems"
    try:
        files = list(stems_dir.iterdir())
    except FileNotFoundError:
        return None, None, None

    def _by_suffix(suffix: str) -> Optional[Path]:
        stems = sorted(
            (
                path
                for path in files
                if path.is_file()
                and path.suffix.casefold() in AUDIO_SUFFIXES
                and path.stem.casefold().endswith(suffix)
            ),
            key=lambda path: path.name.casefold(),
        )
        return stems[0] if stems else None

    lead = _by_suffix("(lead vocals)")
    full = _by_suffix("(vocals)")
    backing = _by_suffix("(backing vocals)")
    if lead is not None:
        return lead, full, backing
    return full, None, backing


def has_karaoke_vocal_stems(song_dir: Path) -> bool:
    """True when both (Lead Vocals) and (Backing Vocals) already exist on disk."""
    primary, _, backing = find_vocal_stems(song_dir)
    return (
        primary is not None
        and "(lead vocals)" in primary.stem.casefold()
        and backing is not None
    )


def analysis_audio_path(song_dir: Path) -> Optional[Path]:
    masters = library.top_level_audio(song_dir)
    if masters:
        return masters[0]
    stems_dir = song_dir / "stems"
    try:
        instrumental_stems = sorted(
            (
                path
                for path in stems_dir.iterdir()
                if path.is_file()
                and path.suffix.casefold() in AUDIO_SUFFIXES
                and path.stem.casefold().endswith("(instrumental)")
            ),
            key=lambda path: path.name.casefold(),
        )
    except FileNotFoundError:
        return None
    return instrumental_stems[0] if instrumental_stems else None


def key_analysis_audio_path(song_dir: Path) -> Optional[Path]:
    return analysis_audio_path(song_dir) or find_vocal_stems(song_dir)[0]


def norm_path_key(raw: str | Path) -> str:
    """Fast syscall-free normalized path key for deduplication and set membership checks."""
    return os.path.normcase(os.path.normpath(str(raw)))


def read_sidecar_once(song_dir: Path) -> dict[str, Any]:
    """Read a song's .kanta.json sidecar at most once, returning {} if missing or invalid."""
    sidecar = song_dir / library.SIDECAR_NAME
    try:
        value = json.loads(sidecar.read_text(encoding="utf-8"))
    except (FileNotFoundError, OSError, json.JSONDecodeError):
        return {}
    return value if isinstance(value, dict) else {}


def _sidecar_profile_needs_upgrade(data: dict[str, Any]) -> bool:
    """In-memory equivalent of vocal_analysis.profile_needs_upgrade() using a pre-read sidecar dict."""
    if "vocal_range" not in data or "vocal_profile" not in data:
        return True
    vr = data.get("vocal_range")
    if isinstance(vr, dict) and vr.get("vocal_formant_hz") is None:
        return True
    profile = data.get("vocal_profile")
    if profile is None:
        return False
    if not isinstance(profile, dict):
        return True
    version = profile.get("schema_version")
    return not isinstance(version, int) or version < VOCAL_PROFILE_SCHEMA_VERSION


def sidecar_has_analysis(song_dir: Path, field: str) -> bool:
    data = read_sidecar_once(song_dir)
    return field in data


def _prune_stale_stem_variants(stems_dir: Path, stem_label: str, keep_path: Path) -> None:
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


def _save_karaoke_split_stems(
    song_dir: Path,
    source_vocals: Path,
    lead_wav: Path,
    backing_wav: Path,
    *,
    karaoke_model: str,
) -> tuple[Path, Path]:
    """Encode & tag (Lead Vocals) and (Backing Vocals) stems alongside existing stems."""
    stems_dir = song_dir / "stems"
    stems_dir.mkdir(parents=True, exist_ok=True)
    ext = audio_extension(get_output_quality())
    title = song_dir.name
    names = read_display_names(source_vocals)
    raw_artist = names.get("artist") or song_dir.parent.parent.name
    raw_album = names.get("album") or song_dir.parent.name
    raw_title = names.get("title") or title
    cover_path = song_dir / "covers" / "cover.jpg"

    lead_target = stems_dir / f"{title} (Lead Vocals){ext}"
    backing_target = stems_dir / f"{title} (Backing Vocals){ext}"

    convert_and_tag_stem(
        lead_wav,
        lead_target,
        raw_artist,
        raw_album,
        f"{raw_title} (Lead Vocals)",
        source_vocals,
        cover_path,
    )
    _prune_stale_stem_variants(stems_dir, "Lead Vocals", lead_target)

    convert_and_tag_stem(
        backing_wav,
        backing_target,
        raw_artist,
        raw_album,
        f"{raw_title} (Backing Vocals)",
        source_vocals,
        cover_path,
    )
    _prune_stale_stem_variants(stems_dir, "Backing Vocals", backing_target)

    sidecar_path = song_dir / library.SIDECAR_NAME
    try:
        raw = json.loads(sidecar_path.read_text(encoding="utf-8"))
        data = raw if isinstance(raw, dict) else {}
    except (OSError, json.JSONDecodeError):
        data = {}

    processing = dict(data.get("processing") or {}) if isinstance(data.get("processing"), dict) else {}
    if processing.get("mode") in (None, "basic"):
        processing["mode"] = "karaoke"
    models_used = list(processing.get("models_used") or [])
    if karaoke_model not in models_used:
        models_used.append(karaoke_model)
    processing["models_used"] = models_used

    stem_sizes: dict[str, int] = {}
    for f in sorted(stems_dir.iterdir(), key=lambda p: p.name.casefold()):
        if f.is_file() and f.suffix.lower() in AUDIO_SUFFIXES:
            try:
                stem_sizes[f.name] = f.stat().st_size
            except OSError:
                pass
    processing["stem_sizes_bytes"] = stem_sizes
    data["processing"] = processing
    try:
        atomic_write_json(sidecar_path, data, indent=None)
    except OSError as exc:
        logger.warning("[BatchAnalysis] Could not update provenance for %s: %s", song_dir.name, exc)

    return lead_target, backing_target


def upgrade_song_karaoke_stems(
    song_dir: Path,
    *,
    task_id: Optional[str] = None,
) -> tuple[Path, Path]:
    """Split a single song's (Vocals) stem into fresh (Lead Vocals) + (Backing Vocals) and refresh vocal analysis."""
    primary, full, _ = find_vocal_stems(song_dir)
    split_source = full or primary
    if split_source is None or not split_source.is_file():
        raise RuntimeError("Song has no vocal stem to split.")

    device = get_inference_device()
    sep_quality = get_separation_quality()
    karaoke_model = resolve_karaoke_split_model(device, sep_quality)
    is_onnx = karaoke_model.casefold().endswith(".onnx")

    if task_id:
        from app.services.separation.runtime import set_pipeline_telemetry

        set_pipeline_telemetry(
            task_id,
            mode="karaoke",
            separation_quality=sep_quality,
            device=device,
            pass_index=1,
            pass_total=1,
            stage="loading_model",
            active_model=karaoke_model,
        )
        check_cancellation_and_update(task_id, "Loading lead/backing model...", 10)

    with _single_karaoke_lock, mark_separation_active(task_id=task_id):
        with tempfile.TemporaryDirectory(prefix="kanta-single-kara-") as tmp:
            tmp_dir = Path(tmp)
            sep = acquire_warm_separator(
                tmp_dir,
                "fast" if is_onnx else sep_quality,
                karaoke_model,
                force_fp32=is_onnx,
                task_id=task_id,
            )
            setattr(sep, "_kanta_model_name", karaoke_model)
            temp_lead, temp_backing = separator_service.separate_lead_backing_temp(
                split_source,
                tmp_dir,
                shared_separator=sep,
                task_id=task_id,
                start_pct=15,
                end_pct=78,
            )
            if (
                temp_lead is None
                or temp_backing is None
                or not temp_lead.is_file()
                or not temp_backing.is_file()
            ):
                raise RuntimeError(f"Could not split lead & backing vocals for {song_dir.name}.")

            if task_id:
                from app.services.separation.runtime import set_pipeline_telemetry

                set_pipeline_telemetry(task_id, stage="encoding_stems")
                check_cancellation_and_update(task_id, "Encoding lead & backing stems...", 82)
            lead_target, backing_target = _save_karaoke_split_stems(
                song_dir,
                split_source,
                temp_lead,
                temp_backing,
                karaoke_model=karaoke_model,
            )

            # Re-analyze vocal range & FX directly on the clean new (Lead Vocals) stem.
            if task_id:
                from app.services.separation.runtime import set_pipeline_telemetry

                set_pipeline_telemetry(task_id, stage="analyzing_vocals")
                check_cancellation_and_update(task_id, "Analyzing lead vocals & FX...", 92)
            try:
                existing_bpm: Optional[float] = None
                sidecar_path = song_dir / library.SIDECAR_NAME
                if sidecar_path.is_file():
                    sidecar_data = json.loads(sidecar_path.read_text(encoding="utf-8"))
                    if isinstance(sidecar_data, dict) and isinstance(sidecar_data.get("bpm"), (int, float)):
                        existing_bpm = float(sidecar_data["bpm"])
                analyze_and_save_vocal_range(
                    song_dir,
                    lead_target,
                    fallback_audio_path=split_source,
                    backing_audio_path=backing_target,
                    bpm=existing_bpm,
                    analysis_source="lead_stem",
                )
            except Exception as exc:
                logger.warning("[BatchAnalysis] Post-upgrade vocal analysis skipped for %s: %s", song_dir.name, exc)

    try:
        schedule_pitch_guide_refresh(song_dir)
    except Exception as exc:
        logger.warning("[BatchAnalysis] Could not schedule pitch guide refresh for %s: %s", song_dir.name, exc)

    return lead_target, backing_target


def analyze_replaygain(song_dir: Path) -> Dict[str, float]:
    reference = library.reference_audio(song_dir)
    if reference is None:
        raise RuntimeError("Song has no audio file to analyze")
    result = run_ffmpeg(
        [
            "-hide_banner",
            "-nostats",
            "-i",
            str(reference),
            "-vn",
            "-af",
            "ebur128=peak=true",
            "-f",
            "null",
            "-",
        ],
        low_priority=True,
        threads=1,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=True,
    )
    summary = result.stderr.rsplit("Summary:", 1)[-1]
    loudness = re.search(r"I:\s*(-?\d+(?:\.\d+)?)\s*LUFS", summary)
    peak = re.search(r"Peak:\s*(-?\d+(?:\.\d+)?|-?inf)\s*dBFS", summary)
    if not loudness:
        raise RuntimeError("Could not measure loudness")
    peak_db = float(peak.group(1)) if peak and "inf" not in peak.group(1) else -120.0
    values = {
        "replaygain_track_gain": round(REFERENCE_LUFS - float(loudness.group(1)), 2),
        "replaygain_track_peak": round(10 ** (peak_db / 20), 6),
    }
    for audio_file in audio_files(song_dir):
        try:
            write_tags(audio_file, values)
        except Exception:
            continue
    return values


def _analyze_midi_only_vocal_range(song_dir: Path) -> bool:
    """Populate vocal_range in .kanta.json directly from MIDI melody notes without audio DSP."""
    notes: list[dict[str, Any]] = []
    mel_file = midi_melody_path(song_dir)
    if mel_file.is_file():
        try:
            loaded = json.loads(mel_file.read_text(encoding="utf-8"))
            if isinstance(loaded, dict) and isinstance(loaded.get("notes"), list):
                notes = loaded["notes"]
        except (OSError, ValueError):
            notes = []

    if not notes:
        midi_file = find_song_midi_file(song_dir)
        if midi_file is not None:
            try:
                parsed = parse_midi_karaoke(midi_file.read_bytes(), filename=midi_file.name)
                notes = parsed.get("notes") or []
            except Exception:
                notes = []

    vrange = summarize_midi_vocal_range(notes)
    if not vrange:
        return False

    sidecar_path = song_dir / library.SIDECAR_NAME
    try:
        raw = json.loads(sidecar_path.read_text(encoding="utf-8"))
        data = raw if isinstance(raw, dict) else {}
    except (OSError, json.JSONDecodeError):
        data = {}

    data["vocal_range"] = vrange
    atomic_write_json(sidecar_path, data, indent=None)
    return True


class _KaraokeSplitterPool:
    """Thread-safe pool of reusable Lead/Backing splitter sessions that yields VRAM on demand."""

    def __init__(self, max_sessions: int, model_name: str, separation_quality: str) -> None:
        self._max = max(1, max_sessions)
        self._model_name = model_name
        self._quality = separation_quality
        self._lock = threading.Lock()
        self._pool: queue.Queue[Any] = queue.Queue()
        self._created = 0
        self._slot_seq = 0
        self._failed = False
        self._tmp_root: Optional[tempfile.TemporaryDirectory[str]] = None
        register_batch_gpu_cleanup(self.evict_idle)

    @property
    def failed(self) -> bool:
        return self._failed

    @property
    def model_name(self) -> str:
        return self._model_name

    def acquire(self, is_cancelled: Callable[[], bool]) -> Any:
        def _check_cancel() -> None:
            if is_cancelled():
                raise TaskCancelledException("Cancelled")

        while True:
            if self._failed or is_cancelled():
                return None

            if separator_service.is_separation_active():
                self.evict_idle()
                separator_service.wait_while_separating(
                    check_cancel=_check_cancel,
                    poll_seconds=0.3,
                )
                continue

            try:
                sep = self._pool.get_nowait()
                if separator_service.is_separation_active() or is_cancelled():
                    self.release(sep, destroy=True)
                    continue
                return sep
            except queue.Empty:
                pass

            should_create = False
            tmp_base: Optional[Path] = None
            slot_id = 0
            with self._lock:
                if (
                    self._created < self._max
                    and not self._failed
                    and not is_cancelled()
                    and not separator_service.is_separation_active()
                ):
                    self._created += 1
                    self._slot_seq += 1
                    slot_id = self._slot_seq
                    should_create = True
                    if self._tmp_root is None:
                        self._tmp_root = tempfile.TemporaryDirectory(prefix="kanta-batch-kara-")
                    tmp_base = Path(self._tmp_root.name)

            if should_create and tmp_base is not None:
                sep = None
                try:
                    with batch_gpu_use():
                        if separator_service.is_separation_active() or is_cancelled():
                            with self._lock:
                                self._created = max(0, self._created - 1)
                            continue
                        slot_dir = tmp_base / f"slot-{slot_id}"
                        sep = separator_service.create_analysis_karaoke_separator(
                            slot_dir,
                            model_name=self._model_name,
                            separation_quality=self._quality,
                        )
                except Exception as exc:
                    logger.warning(
                        "[BatchAnalysis] Could not initialize karaoke splitter %s (%s); using full vocals.",
                        self._model_name,
                        exc,
                    )
                    with self._lock:
                        self._created = max(0, self._created - 1)
                        self._failed = True
                    return None

                if sep is not None and (separator_service.is_separation_active() or is_cancelled()):
                    self.release(sep, destroy=True)
                    continue
                return sep

            try:
                sep = self._pool.get(timeout=0.3)
                if separator_service.is_separation_active() or is_cancelled():
                    self.release(sep, destroy=True)
                    continue
                return sep
            except queue.Empty:
                continue

    def release(self, sep: Any, *, destroy: bool = False) -> None:
        if sep is None:
            return
        with self._lock:
            if destroy or separator_service.is_separation_active():
                self._created = max(0, self._created - 1)
                should_destroy = True
            else:
                self._pool.put(sep)
                should_destroy = False
        if should_destroy:
            separator_service._release_separator_memory(sep)

    def evict_idle(self) -> None:
        """Destroy all currently idle splitter sessions in the pool to free GPU VRAM immediately."""
        evicted: list[Any] = []
        with self._lock:
            while True:
                try:
                    evicted.append(self._pool.get_nowait())
                except queue.Empty:
                    break
            self._created = max(0, self._created - len(evicted))
        for sep in evicted:
            separator_service._release_separator_memory(sep)

    def close_all(self) -> None:
        unregister_batch_gpu_cleanup(self.evict_idle)
        self.evict_idle()
        with self._lock:
            self._created = 0
            if self._tmp_root is not None:
                self._tmp_root.cleanup()
                self._tmp_root = None


def _analyze_one_song(
    plan: dict[str, Any],
    *,
    allow_split: bool,
    kara_pool: Optional[_KaraokeSplitterPool],
    is_cancelled: Callable[[], bool],
) -> tuple[Path, str, str]:
    """Worker entrypoint for one song. Returns (song_dir, title, outcome['analyzed'|'skipped'|'failed'|'cancelled'])."""
    configure_worker_cpu_threads()
    with background_worker_priority():
        return _analyze_one_song_inner(
            plan,
            allow_split=allow_split,
            kara_pool=kara_pool,
            is_cancelled=is_cancelled,
        )


def _analyze_one_song_inner(
    plan: dict[str, Any],
    *,
    allow_split: bool,
    kara_pool: Optional[_KaraokeSplitterPool],
    is_cancelled: Callable[[], bool],
) -> tuple[Path, str, str]:
    song_dir: Path = plan["song_dir"]
    title: str = plan["title"]

    def _raise_if_cancelled() -> None:
        if is_cancelled():
            raise TaskCancelledException("Batch analysis cancelled.")

    def _raise_if_cancelled_or_yield() -> None:
        if is_cancelled():
            raise TaskCancelledException("Batch analysis cancelled.")
        if separator_service.is_separation_active():
            raise SeparationYieldException("Yielding GPU to active stem separation.")

    if is_cancelled():
        return song_dir, title, "cancelled"

    if plan.get("is_midi_only"):
        try:
            updated = _analyze_midi_only_vocal_range(song_dir)
            return song_dir, title, ("analyzed" if updated else "skipped")
        except Exception as exc:
            logger.warning("[BatchAnalysis] MIDI vocal range failed on '%s': %s", title, exc)
            return song_dir, title, "skipped"

    analyze_vocals: bool = plan["analyze_vocals"]
    save_karaoke_stems: bool = plan["save_karaoke_stems"]
    analyze_key: bool = plan["analyze_key"]
    analyze_bpm: bool = plan["analyze_bpm"]
    analyze_rg: bool = plan["analyze_rg"]
    detected_bpm: Optional[float] = plan["existing_bpm"]
    song_changed = False

    try:
        if analyze_key or analyze_bpm:
            _raise_if_cancelled()
            key_path = key_analysis_audio_path(song_dir) if analyze_key else None
            bpm_path = analysis_audio_path(song_dir) if analyze_bpm else None
            target_path = key_path or bpm_path
            if target_path is not None:
                bpm_override = bpm_path if (analyze_key and analyze_bpm and bpm_path != target_path) else None
                meta_res = analyze_and_save_track_metadata(
                    song_dir, target_path, analyze_key, analyze_bpm, bpm_override
                )
                if isinstance(meta_res, dict) and meta_res.get("bpm"):
                    detected_bpm = float(meta_res["bpm"])
                song_changed = True

        _raise_if_cancelled()

        if analyze_vocals or save_karaoke_stems:
            primary_vocal, full_vocal, _ = find_vocal_stems(song_dir)
            split_source = full_vocal or primary_vocal
            has_lead = primary_vocal is not None and "(lead vocals)" in primary_vocal.stem.casefold()
            needs_split_pass = (
                split_source is not None
                and kara_pool is not None
                and not kara_pool.failed
                and (save_karaoke_stems or (analyze_vocals and allow_split and not has_lead))
            )

            if needs_split_pass and split_source is not None and kara_pool is not None:
                with tempfile.TemporaryDirectory(prefix="kanta-vsplit-") as tmp:
                    tmp_dir = Path(tmp)
                    temp_lead: Optional[Path] = None
                    temp_backing: Optional[Path] = None

                    while not is_cancelled():
                        _raise_if_cancelled()
                        sep = kara_pool.acquire(is_cancelled)
                        if sep is None or is_cancelled():
                            kara_pool.release(sep, destroy=is_cancelled())
                            _raise_if_cancelled()
                            break

                        yielded = False
                        released = False
                        try:
                            with batch_gpu_use():
                                _raise_if_cancelled_or_yield()
                                temp_lead, temp_backing = separator_service.separate_lead_backing_temp(
                                    split_source,
                                    tmp_dir,
                                    shared_separator=sep,
                                    cancel_check=_raise_if_cancelled_or_yield,
                                )
                                kara_pool.release(sep, destroy=is_cancelled())
                                released = True
                        except SeparationYieldException:
                            yielded = True
                            temp_lead = None
                            temp_backing = None
                        finally:
                            if not released:
                                kara_pool.release(sep, destroy=(is_cancelled() or yielded))

                        if yielded:
                            for child in tmp_dir.iterdir():
                                if child.is_file():
                                    child.unlink(missing_ok=True)
                            continue
                        break

                    _raise_if_cancelled()

                    saved_lead: Optional[Path] = None
                    saved_backing: Optional[Path] = None
                    if (
                        save_karaoke_stems
                        and temp_lead is not None
                        and temp_backing is not None
                        and temp_lead.is_file()
                        and temp_backing.is_file()
                    ):
                        saved_lead, saved_backing = _save_karaoke_split_stems(
                            song_dir,
                            split_source,
                            temp_lead,
                            temp_backing,
                            karaoke_model=kara_pool.model_name,
                        )
                        song_changed = True

                    if analyze_vocals:
                        if saved_lead is not None:
                            analyze_and_save_vocal_range(
                                song_dir,
                                saved_lead,
                                fallback_audio_path=split_source,
                                backing_audio_path=saved_backing,
                                bpm=detected_bpm,
                                analysis_source="lead_stem",
                            )
                            song_changed = True
                        elif temp_lead is not None and temp_lead.is_file():
                            analyze_and_save_vocal_range(
                                song_dir,
                                temp_lead,
                                fallback_audio_path=split_source,
                                backing_audio_path=temp_backing,
                                bpm=detected_bpm,
                                analysis_source="temp_kara_split",
                            )
                            song_changed = True
                        else:
                            separator_service.analyze_song_vocals(
                                song_dir, allow_karaoke_split=False, bpm=detected_bpm
                            )
                            song_changed = True
            elif analyze_vocals and primary_vocal is not None:
                separator_service.analyze_song_vocals(
                    song_dir, allow_karaoke_split=False, bpm=detected_bpm
                )
                song_changed = True

        _raise_if_cancelled()

        if analyze_rg:
            analyze_replaygain(song_dir)
            song_changed = True

        return song_dir, title, ("analyzed" if song_changed else "skipped")
    except TaskCancelledException:
        return song_dir, title, "cancelled"
    except Exception as exc:
        logger.warning("[BatchAnalysis] Failed on '%s': %s", title, exc)
        return song_dir, title, "failed"


def _filter_target_records(
    records: list[dict[str, Any]],
    target_songs: Optional[list[dict[str, str]]],
) -> list[dict[str, Any]]:
    if not target_songs:
        return records
    wanted_exact = {
        (t.get("artist", ""), t.get("album", ""), t.get("title", ""))
        for t in target_songs
    }
    wanted_ci = {
        (t.get("artist", "").casefold(), t.get("album", "").casefold(), t.get("title", "").casefold())
        for t in target_songs
    }
    return [
        r
        for r in records
        if (r["artist"], r["album"], r["title"]) in wanted_exact
        or (r["artist"].casefold(), r["album"].casefold(), r["title"].casefold()) in wanted_ci
    ]


def _resolve_target_records_fast(
    target_songs: Optional[list[dict[str, str]]],
    source_scope: str = "all",
) -> list[dict[str, Any]]:
    """Use lightweight SQLite projections (no full JSON parsing) or O(K) targeted lookups."""
    if not target_songs:
        return library.list_analysis_records(source_scope=source_scope)
    resolved: list[dict[str, Any]] = []
    seen_paths: set[str] = set()
    for target in target_songs:
        rec = library.lookup(
            str(target.get("artist") or ""),
            str(target.get("album") or ""),
            str(target.get("title") or ""),
        )
        if rec is None:
            continue
        is_midi = bool(rec.get("is_midi_only"))
        if source_scope == "studio" and is_midi:
            continue
        if source_scope == "midi" and not is_midi:
            continue
        p = str(rec.get("path") or "")
        p_key = norm_path_key(p) if p else ""
        if p_key and p_key not in seen_paths:
            seen_paths.add(p_key)
            resolved.append(rec)
    return resolved


def run_library_reanalysis(
    task_id: str,
    *,
    vocal_range: bool,
    musical_key: bool,
    bpm: bool,
    replaygain: bool,
    missing_only: bool,
    save_karaoke_stems: bool = False,
    target_songs: Optional[list[dict[str, str]]] = None,
    skip_vocal_paths: Optional[set[str]] = None,
    source_scope: str = "all",
) -> None:
    """Hardware-aware parallel batch analyzer with MIDI-safe skipping, instant cancel/yield, and 3-stem upgrade."""
    task = tasks_db[task_id]
    cancel_event = threading.Event()
    analyzed = skipped = failed = processed = total = 0
    changed_any = False
    allow_split = get_analysis_karaoke_split()
    kara_pool: Optional[_KaraokeSplitterPool] = None
    skip_vocals = {norm_path_key(p) for p in (skip_vocal_paths or set())}

    def _is_cancelled() -> bool:
        return cancel_event.is_set() or bool(task.get("cancel_requested"))

    try:
        check_cancellation_and_update(task_id, "Scanning catalog...", 0)
        records = _resolve_target_records_fast(target_songs, source_scope=source_scope)
        total = len(records)
        task["total"] = total

        work_plans: list[dict[str, Any]] = []
        for idx, record in enumerate(records, start=1):
            if idx == 1 or idx % 250 == 0:
                scan_pct = int((idx / total) * 5) if total else 0
                check_cancellation_and_update(
                    task_id,
                    f"Scanning catalog ({idx}/{total})...",
                    scan_pct,
                )

            song_dir = Path(record["path"])
            path_key = norm_path_key(record["path"])

            if record.get("is_midi_only"):
                needs_midi_range = vocal_range and (
                    not missing_only
                    or record.get("vocal_min_hz") is None
                    or record.get("vocal_max_hz") is None
                )
                if needs_midi_range:
                    work_plans.append({
                        "song_dir": song_dir,
                        "title": record.get("display_title") or record.get("title", "song"),
                        "is_midi_only": True,
                        "analyze_vocals": True,
                        "save_karaoke_stems": False,
                        "analyze_key": False,
                        "analyze_bpm": False,
                        "analyze_rg": False,
                        "existing_bpm": None,
                    })
                else:
                    skipped += 1
                    processed += 1
                continue

            # Read sidecar at most once per studio song, and only when needed for missing_only checks.
            sidecar_data: Optional[dict[str, Any]] = None

            def _get_sidecar() -> dict[str, Any]:
                nonlocal sidecar_data
                if sidecar_data is None:
                    sidecar_data = read_sidecar_once(song_dir)
                return sidecar_data

            do_vocals = (
                vocal_range
                and path_key not in skip_vocals
                and not (missing_only and not _sidecar_profile_needs_upgrade(_get_sidecar()))
            )
            do_save_karaoke = save_karaoke_stems and not (
                missing_only and has_karaoke_vocal_stems(song_dir)
            )
            do_key = musical_key and not (
                missing_only
                and (
                    record.get("musical_key") is not None
                    or "musical_key" in _get_sidecar()
                )
            )
            do_bpm = bpm and not (
                missing_only
                and (record.get("bpm") is not None or "bpm" in _get_sidecar())
            )
            do_rg = replaygain and not (
                missing_only and record.get("replaygain_track_gain") is not None
            )

            if not (do_vocals or do_save_karaoke or do_key or do_bpm or do_rg):
                skipped += 1
                processed += 1
                continue

            existing_bpm = (
                float(record["bpm"])
                if isinstance(record.get("bpm"), (int, float)) and record["bpm"] > 0
                else None
            )
            work_plans.append({
                "song_dir": song_dir,
                "title": record.get("display_title") or record.get("title", "song"),
                "is_midi_only": False,
                "analyze_vocals": do_vocals,
                "save_karaoke_stems": do_save_karaoke,
                "analyze_key": do_key,
                "analyze_bpm": do_bpm,
                "analyze_rg": do_rg,
                "existing_bpm": existing_bpm,
            })

        task.update({"processed": processed, "skipped": skipped})
        if not work_plans:
            summary = f"Completed: 0 analyzed, {skipped} skipped."
            task.update({
                "status": "completed",
                "progress": 100,
                "step": summary,
                "result": {
                    "total": total,
                    "processed": processed,
                    "analyzed": 0,
                    "skipped": skipped,
                    "failed": 0,
                },
            })
            return

        active_device = get_inference_device()
        sep_quality = get_separation_quality()
        # Transient analysis-only splits always use fast ONNX MDX-Net; saved 3-stem upgrades keep the quality model.
        karaoke_model = (
            resolve_karaoke_split_model(active_device, sep_quality)
            if save_karaoke_stems
            else KARAOKE_MDX_MODEL
        )
        is_kara_onnx = karaoke_model.casefold().endswith(".onnx")

        budget = batch_analysis_budget(active_device=active_device, is_separating=False)
        safe_cpu_cap = max(1, (os.cpu_count() or 4) - 2)
        cpu_workers = min(budget["cpu_workers"], safe_cpu_cap, len(work_plans))
        gpu_workers = budget["gpu_workers"] if is_kara_onnx else 1
        has_gpu_vocal_work = any(
            not p.get("is_midi_only") and ((p["analyze_vocals"] and allow_split) or p["save_karaoke_stems"])
            for p in work_plans
        )

        if has_gpu_vocal_work:
            kara_pool = _KaraokeSplitterPool(gpu_workers, karaoke_model, sep_quality)

        worker_tag = f"{cpu_workers} workers" if cpu_workers > 1 else "1 worker"
        plan_iter = iter(work_plans)
        in_flight: dict[Future[tuple[Path, str, str]], dict[str, Any]] = {}
        exhausted = False

        def _drain_completed(done_futures: set[Future[tuple[Path, str, str]]]) -> None:
            nonlocal analyzed, skipped, failed, processed, changed_any
            for fut in done_futures:
                in_flight.pop(fut, None)
                try:
                    song_dir, title, outcome = fut.result()
                except Exception as exc:
                    logger.warning("[BatchAnalysis] Worker error: %s", exc)
                    title = "song"
                    song_dir = None
                    outcome = "failed"

                if outcome == "cancelled":
                    continue
                if outcome == "analyzed" and song_dir is not None:
                    library.invalidate(song_dir, refresh=False)
                    changed_any = True
                    analyzed += 1
                elif outcome == "failed":
                    failed += 1
                else:
                    skipped += 1

                processed += 1
                pct = int(processed * 100 / total) if total else 100
                task.update({
                    "processed": processed,
                    "analyzed": analyzed,
                    "skipped": skipped,
                    "failed": failed,
                    "progress": pct,
                    "step": f"Analyzed {processed}/{total} ({worker_tag}): {title}",
                })

        pool = ThreadPoolExecutor(max_workers=cpu_workers, thread_name_prefix="kanta-batch-dsp")
        cancelled_early = False
        try:
            while not exhausted or in_flight:
                if _is_cancelled():
                    cancel_event.set()
                    if kara_pool is not None:
                        kara_pool.evict_idle()
                    for f in list(in_flight):
                        f.cancel()
                    check_cancellation_and_update(
                        task_id, "Cancelling...", int(processed * 100 / total) if total else 0
                    )

                if separator_service.is_separation_active():
                    if kara_pool is not None:
                        kara_pool.evict_idle()
                    wait_pct = int(processed * 100 / total) if total else 0
                    wait_msg = f"Waiting for active stem separation ({processed}/{total})..."
                    check_cancellation_and_update(task_id, wait_msg, wait_pct)
                    if in_flight:
                        done, _ = wait(in_flight.keys(), timeout=0.3, return_when=FIRST_COMPLETED)
                        if done:
                            _drain_completed(done)
                    else:
                        separator_service.wait_while_separating(
                            check_cancel=lambda m=wait_msg, p=wait_pct: check_cancellation_and_update(
                                task_id, m, p
                            )
                        )
                    continue

                while not exhausted and len(in_flight) < cpu_workers:
                    nxt = next(plan_iter, None)
                    if nxt is None:
                        exhausted = True
                        break
                    fut = pool.submit(
                        _analyze_one_song,
                        nxt,
                        allow_split=allow_split,
                        kara_pool=kara_pool,
                        is_cancelled=_is_cancelled,
                    )
                    in_flight[fut] = nxt

                if not in_flight:
                    break

                done, _ = wait(in_flight.keys(), timeout=0.3, return_when=FIRST_COMPLETED)
                if done:
                    _drain_completed(done)
        except TaskCancelledException:
            cancelled_early = True
            cancel_event.set()
            for f in list(in_flight):
                f.cancel()
            pool.shutdown(wait=False, cancel_futures=True)
            raise
        finally:
            if not cancelled_early:
                pool.shutdown(wait=True)

        summary = (
            f"Completed: {analyzed} analyzed, {skipped} skipped"
            + (f", {failed} failed." if failed else ".")
        )
        check_cancellation_and_update(task_id, summary, 100)
        task.update({
            "status": "completed",
            "progress": 100,
            "step": summary,
            "result": {
                "total": total,
                "processed": processed,
                "analyzed": analyzed,
                "skipped": skipped,
                "failed": failed,
            },
        })
    except TaskCancelledException as exc:
        cancel_event.set()
        task.update({"status": "cancelled", "step": "Cancelled by user.", "error": str(exc)})
    except Exception as exc:
        cancel_event.set()
        logger.exception("Library re-analysis task %s failed", task_id)
        task.update({"status": "failed", "step": "Error.", "error": str(exc)})
    finally:
        cancel_event.set()
        if kara_pool is not None:
            kara_pool.close_all()
        if changed_any:
            library.schedule_refresh()
        clear_task_control(task_id)