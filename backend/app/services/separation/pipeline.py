"""High-level stem separation pipelines (Basic, Karaoke, Full) with source-aware max quality, Key/BPM/ReplayGain & MIDI promotion."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import logging
import os
import shutil
import tempfile
from pathlib import Path
from typing import TYPE_CHECKING, Any, Optional

if TYPE_CHECKING:
    from audio_separator.separator import Separator

from app.services.media.audio_file import read_audio_file
from app.services.media.cover_art import fetch_and_save_cover
from app.services.core.fsutil import atomic_write_json
from app.services.lyrics.service import consolidate_best_lyrics, fetch_and_save_lyrics, lyrics_locked
from app.services.media.metadata import (
    convert_and_tag_stem,
    create_compressed_original_with_cover,
    extract_metadata_and_setup_dirs,
    resolve_effective_output_plan,
)
from app.services.midi.karaoke import promote_standalone_midi_to_studio
from app.services.config.model_registry import (
    KARAOKE_MDX_MODEL,
)
from app.services.core.paths import output_root_for_input, processing_dir
from app.services.core.power_guard import background_worker_priority
from app.services.separation.runtime import (
    TaskProgressTqdm,
    acquire_warm_separator,
    create_analysis_karaoke_separator,
    create_separator,
    flush_separator_cache,
    is_separation_active,
    log_loaded_model,
    mark_separation_active,
    pick_stem,
    release_separator_memory as _release_separator_memory,
    resolve_runtime_tuning,
    rmtree_safe,
    separate_files,
    separate_lead_backing_temp,
    separator_input_path,
    set_pipeline_telemetry,
    wait_while_separating,
)
from app.services.config.settings import (
    MIDI_ROOT_INDEX,
    find_song_directory,
    get_analysis_karaoke_split,
    get_inference_device,
    get_keep_original,
    get_output_dir,
    get_output_quality,
    get_separation_quality,
    resolve_demucs_model,
    resolve_karaoke_split_model,
    resolve_primary_separation,
)
from app.services.core.storage import ensure_output_root_available
from app.services.media.tagging import AUDIO_SUFFIXES
from app.services.analysis.vocal_analysis import (
    analyze_and_save_track_metadata,
    analyze_and_save_vocal_range,
)
from app.tasks import check_cancellation_and_update

logger = logging.getLogger(__name__)

_KARAOKE_BACKING_TOKENS = ("(instrumental)", "(backing", "(no vocals)", "(no karaoke)", "(other)")
_KARAOKE_LEAD_TOKENS = ("(lead", "(karaoke)", "(vocals)")

__all__ = [
    "analyze_song_vocals",
    "create_analysis_karaoke_separator",
    "flush_separator_cache",
    "is_separation_active",
    "run_basic_pipeline",
    "run_karaoke_3stem_pipeline",
    "run_karaoke_pipeline",
    "separate_lead_backing_temp",
    "wait_while_separating",
    "_release_separator_memory",
]


def _find_song_vocal_stems(song_dir: Path) -> tuple[Optional[Path], Optional[Path], Optional[Path]]:
    stems_dir = song_dir / "stems"
    if not stems_dir.is_dir():
        return None, None, None
    files = list(stems_dir.iterdir())

    def _by_suffix(suffix: str) -> Optional[Path]:
        matches = sorted(
            (
                p
                for p in files
                if p.is_file()
                and p.suffix.casefold() in AUDIO_SUFFIXES
                and p.stem.casefold().endswith(suffix)
            ),
            key=lambda p: p.name.casefold(),
        )
        return matches[0] if matches else None

    return _by_suffix("(lead vocals)"), _by_suffix("(vocals)"), _by_suffix("(backing vocals)")


def analyze_song_vocals(
    song_dir: Path,
    *,
    allow_karaoke_split: bool = True,
    shared_separator: Optional["Separator"] = None,
    bpm: Optional[float] = None,
) -> Optional[dict[str, Any]]:
    """Unified vocal/FX v2 analysis entrypoint for Basic, Karaoke, Full, Batch, and Metadata Editor."""
    lead_stem, full_stem, backing_stem = _find_song_vocal_stems(song_dir)
    if lead_stem is not None:
        return analyze_and_save_vocal_range(
            song_dir,
            lead_stem,
            fallback_audio_path=full_stem,
            backing_audio_path=backing_stem,
            bpm=bpm,
            analysis_source="lead_stem",
        )

    if full_stem is None:
        return None

    if allow_karaoke_split:
        with tempfile.TemporaryDirectory(prefix="kanta-vsplit-") as tmp:
            tmp_dir = Path(tmp)
            temp_lead, temp_backing = separate_lead_backing_temp(
                full_stem,
                tmp_dir,
                shared_separator=shared_separator,
            )
            if temp_lead is not None and temp_lead.is_file():
                return analyze_and_save_vocal_range(
                    song_dir,
                    temp_lead,
                    fallback_audio_path=full_stem,
                    backing_audio_path=temp_backing,
                    bpm=bpm,
                    analysis_source="temp_kara_split",
                )

    return analyze_and_save_vocal_range(
        song_dir,
        full_stem,
        backing_audio_path=backing_stem,
        bpm=bpm,
        analysis_source="full_vocals",
    )


def _auto_analyze_key_bpm(song_dir: Path, full_mix_path: Path) -> Optional[float]:
    """Estimate musical key (Camelot) & BPM from the full original mix; returns BPM if found."""
    try:
        meta = analyze_and_save_track_metadata(
            song_dir,
            full_mix_path,
            analyze_musical_key=True,
            analyze_bpm=True,
        )
        bpm_val = meta.get("bpm") if isinstance(meta, dict) else None
        return float(bpm_val) if isinstance(bpm_val, (int, float)) and bpm_val > 0 else None
    except Exception as exc:
        logger.warning("[Separator] Auto Key/BPM analysis skipped for %s: %s", song_dir.name, exc)
        return None


def _auto_analyze_replaygain(song_dir: Path) -> None:
    """Measure integrated LUFS loudness and write ReplayGain tags across all stems."""
    try:
        from app.services.analysis.batch.analysis import analyze_replaygain

        analyze_replaygain(song_dir)
    except Exception as exc:
        logger.warning("[Separator] Auto ReplayGain tagging skipped for %s: %s", song_dir.name, exc)


def _auto_promote_matching_midi(song_dir: Path, raw_artist: str, raw_title: str) -> None:
    """If a matching standalone MIDI/KAR lives in midi_library_dir, align and promote it into song_dir."""
    try:
        promoted = promote_standalone_midi_to_studio(song_dir, raw_artist, raw_title)
        if promoted:
            logger.info(
                "[Separator] Promoted standalone MIDI '%s' into studio folder %s",
                promoted.get("midi_file"),
                song_dir,
            )
    except Exception as exc:
        logger.warning("[Separator] Standalone MIDI promotion skipped for %s: %s", song_dir.name, exc)


def _prepare_song_directory(
    output_root: Path,
    artist: str,
    album: str,
    title: str,
    temp_song_dir: Path,
) -> Path:
    existing = find_song_directory(artist, album, title)
    # Never write separated audio stems into the standalone MIDI folder (MIDI_ROOT_INDEX).
    if existing and existing[2] != MIDI_ROOT_INDEX and os.access(existing[0], os.W_OK):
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
        rmtree_safe(temp_song_dir)
    else:
        final_song_dir.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(temp_song_dir), str(final_song_dir))
    return final_song_dir


def _merge_input_lyrics(input_file_path: Path, song_dir: Path, title: str) -> None:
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


def _encode_stems_parallel(
    jobs: list[tuple[Path, Path, str, str, str, Path, Path, Path, str]],
    *,
    bitrate_kbps: Optional[int] = None,
) -> None:
    def _run(job):
        with background_worker_priority():
            wav_path, target, artist, album, stem_title, src, cover, stems_dir, label = job
            convert_and_tag_stem(
                wav_path,
                target,
                artist,
                album,
                stem_title,
                src,
                cover,
                bitrate_kbps=bitrate_kbps,
            )
            _prune_stale_stem_variants(stems_dir, label, target)

    cores = os.cpu_count() or 4
    # Cap concurrent FFmpeg encoders so low-core CPUs always retain headroom for live playback.
    worker_cap = 1 if cores <= 4 else (2 if cores <= 8 else 3)
    workers = max(1, min(worker_cap, len(jobs)))
    if workers <= 1:
        for job in jobs:
            _run(job)
        return
    with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="kanta-encode") as pool:
        list(pool.map(_run, jobs))


def _save_processing_provenance(
    song_dir: Path,
    *,
    mode: str,
    separation_quality: str,
    output_plan: dict[str, Any],
    models_used: list[str],
    source_sample_rate: Optional[int],
    source_bitrate: Optional[int],
) -> None:
    from app.services.catalog.service import SIDECAR_NAME

    sidecar_path = song_dir / SIDECAR_NAME
    try:
        raw = json.loads(sidecar_path.read_text(encoding="utf-8"))
        data = raw if isinstance(raw, dict) else {}
    except (OSError, json.JSONDecodeError):
        data = {}

    stems_dir = song_dir / "stems"
    stem_sizes: dict[str, int] = {}
    if stems_dir.is_dir():
        for f in sorted(stems_dir.iterdir(), key=lambda p: p.name.casefold()):
            if f.is_file() and f.suffix.lower() in AUDIO_SUFFIXES:
                try:
                    stem_sizes[f.name] = f.stat().st_size
                except OSError:
                    pass

    data["processing"] = {
        "mode": mode,
        "separation_quality": separation_quality,
        "output_quality": output_plan["effective_quality"],
        "max_output_quality": output_plan["max_quality"],
        "effective_bitrate_kbps": output_plan["bitrate_kbps"],
        "capped_to_source": bool(output_plan["capped_to_source"]),
        "format": str(output_plan["ext"]).lstrip("."),
        "models_used": models_used,
        "inference_device": get_inference_device(),
        "source_sample_rate": source_sample_rate,
        "source_bitrate": source_bitrate,
        "stem_sizes_bytes": stem_sizes,
        "processed_at": datetime.now(timezone.utc).isoformat(),
    }
    try:
        atomic_write_json(sidecar_path, data, indent=None)
    except OSError as exc:
        logger.warning("Could not save processing provenance for %s: %s", song_dir, exc)


def _setup_song_assets(
    input_file_path: Path,
    output_root: Path,
    temp_dir: Path,
    output_plan: dict[str, Any],
    task_id: Optional[str],
    *,
    master_pct: int = 20,
    audio_info: Any = None,
) -> dict[str, Any]:
    set_pipeline_telemetry(task_id, stage="metadata")
    check_cancellation_and_update(task_id, "Extracting audio metadata...", 5)
    sep_input = separator_input_path(input_file_path, temp_dir)
    info = audio_info if audio_info is not None else read_audio_file(input_file_path)
    ext = str(output_plan["ext"])
    bitrate_kbps = output_plan["bitrate_kbps"]

    temp_song_dir = temp_dir / "song"
    (
        raw_artist,
        raw_album,
        raw_title,
        artist,
        album,
        title,
        _stems_dir,
        _cover_path,
    ) = extract_metadata_and_setup_dirs(input_file_path, temp_song_dir)

    final_song_dir = _prepare_song_directory(output_root, artist, album, title, temp_song_dir)
    _merge_input_lyrics(input_file_path, final_song_dir, title)

    stems_dir = final_song_dir / "stems"
    cover_path = final_song_dir / "covers" / "cover.jpg"
    if not cover_path.is_file() or cover_path.stat().st_size == 0:
        set_pipeline_telemetry(task_id, stage="cover_art")
        check_cancellation_and_update(task_id, "Fetching album cover...", 10)
        fetch_and_save_cover(final_song_dir, raw_artist, raw_album, raw_title)

    set_pipeline_telemetry(task_id, stage="lyrics")
    check_cancellation_and_update(task_id, "Fetching lyrics (TTML/LRC)...", 14)
    fetch_and_save_lyrics(
        final_song_dir,
        raw_artist,
        raw_album,
        raw_title,
        title,
        info.info.length if info and info.info else None,
    )

    if get_keep_original():
        set_pipeline_telemetry(task_id, stage="encoding_original")
        check_cancellation_and_update(task_id, "Creating original audio...", master_pct)
        master_target = final_song_dir / f"{title}{ext}"
        if not master_target.is_file():
            create_compressed_original_with_cover(
                input_file_path,
                master_target,
                cover_path,
                raw_artist,
                raw_album,
                raw_title,
                bitrate_kbps=bitrate_kbps,
            )

    return {
        "separator_input": sep_input,
        "audio_info": info,
        "raw_artist": raw_artist,
        "raw_album": raw_album,
        "raw_title": raw_title,
        "artist": artist,
        "album": album,
        "title": title,
        "final_song_dir": final_song_dir,
        "stems_dir": stems_dir,
        "cover_path": cover_path,
    }


def _log_output_plan_fallback(input_file_path: Path, plan: dict[str, Any]) -> None:
    if not plan.get("capped_to_source"):
        return
    src_kbps = plan.get("source_bitrate_kbps")
    target_kbps = plan.get("bitrate_kbps")
    src_desc = f"{src_kbps} kbps" if src_kbps else "lossy"
    out_desc = f"{plan['ext'].lstrip('.').upper()} {target_kbps}k" if target_kbps else plan["ext"]
    logger.info(
        "[Separator] %s is %s; capping max quality (%s) to %s",
        input_file_path.name,
        src_desc,
        plan["max_quality"],
        out_desc,
    )


def _run_primary_separation(
    separator_input: Path,
    temp_dir: Path,
    *,
    device: str,
    separation_quality: str,
    task_id: Optional[str],
    start_pct: int,
    end_pct: int,
    label_prefix: str = "Separating",
) -> tuple[Path, Path, list[str]]:
    """Run primary Vocals/Instrumental separation (single model or Dual-ONNX)."""
    plan = resolve_primary_separation(device, separation_quality)

    if plan["kind"] == "dual_onnx":
        mid_pct = start_pct + (end_pct - start_pct) // 2
        voc_model = str(plan["vocal_model"])
        inst_model = str(plan["inst_model"])
        voc_dir = temp_dir / "pass_vocals"
        inst_dir = temp_dir / "pass_inst"

        try:
            TaskProgressTqdm.set_task_context(
                task_id, start_pct, mid_pct, f"{label_prefix} vocals ({separation_quality.title()})"
            )
            voc_sep = acquire_warm_separator(voc_dir, separation_quality, voc_model, task_id=task_id)
            voc_files = separate_files(voc_sep, separator_input, 2, voc_dir)
            voc_inst_discard = pick_stem(voc_files, ("(instrumental)", "(no vocals)", "(other)"), 0)
            vocal_raw = pick_stem(voc_files, ("(vocals)",), 1, exclude=voc_inst_discard)
            if voc_inst_discard != vocal_raw:
                voc_inst_discard.unlink(missing_ok=True)

            TaskProgressTqdm.set_task_context(
                task_id, mid_pct, end_pct, f"{label_prefix} instrumental ({separation_quality.title()})"
            )
            inst_sep = acquire_warm_separator(inst_dir, separation_quality, inst_model, task_id=task_id)
            inst_files = separate_files(inst_sep, separator_input, 2, inst_dir)
            inst_raw = pick_stem(inst_files, ("(instrumental)", "(no vocals)", "(other)"), 0)
            inst_voc_discard = pick_stem(inst_files, ("(vocals)",), 1, exclude=inst_raw)
            if inst_voc_discard != inst_raw:
                inst_voc_discard.unlink(missing_ok=True)
        except Exception:
            flush_separator_cache()
            raise

        return inst_raw, vocal_raw, [voc_model, inst_model]

    model_name = str(plan["vocal_model"])
    pass_dir = temp_dir / "pass_primary"
    try:
        TaskProgressTqdm.set_task_context(
            task_id, start_pct, end_pct, f"{label_prefix} ({separation_quality.title()})"
        )
        sep = acquire_warm_separator(pass_dir, separation_quality, model_name, task_id=task_id)
        pass_files = separate_files(sep, separator_input, 2, pass_dir)
    except Exception:
        flush_separator_cache()
        raise

    inst_raw = pick_stem(pass_files, ("(instrumental)", "(no vocals)", "(other)"), 0)
    vocal_raw = pick_stem(pass_files, ("(vocals)",), 1, exclude=inst_raw)
    return inst_raw, vocal_raw, [model_name]


# ---------------------------------------------------------------------------
# Pipeline 1: Basic (2 stems — Instrumental + Vocals)
# ---------------------------------------------------------------------------

def run_basic_pipeline(input_file_path: Path, task_id: Optional[str] = None) -> Path:
    output_root = output_root_for_input(input_file_path, get_output_dir())
    ensure_output_root_available(output_root)
    temp_root = processing_dir(output_root)
    temp_root.mkdir(parents=True, exist_ok=True)
    with mark_separation_active(task_id=task_id):
        with tempfile.TemporaryDirectory(prefix="basic-", dir=temp_root) as temp:
            return _run_basic_pipeline(input_file_path, output_root, Path(temp), task_id)


def _run_basic_pipeline(input_file_path: Path, output_root: Path, temp_dir: Path, task_id: Optional[str]) -> Path:
    device = get_inference_device()
    max_quality = get_output_quality()
    separation_quality = get_separation_quality()
    karaoke_model = resolve_karaoke_split_model(device, separation_quality)
    do_lead_split = get_analysis_karaoke_split()
    tuning = resolve_runtime_tuning(device, separation_quality)

    source_info = read_audio_file(input_file_path)
    output_plan = resolve_effective_output_plan(input_file_path, max_quality, audio_info=source_info)
    _log_output_plan_fallback(input_file_path, output_plan)
    ext = str(output_plan["ext"])
    bitrate_kbps = output_plan["bitrate_kbps"]

    set_pipeline_telemetry(
        task_id,
        mode="basic",
        separation_quality=separation_quality,
        output_quality=output_plan["effective_quality"],
        device=device,
        pass_index=1,
        pass_total=1,
    )

    ctx = _setup_song_assets(
        input_file_path,
        output_root,
        temp_dir,
        output_plan,
        task_id,
        master_pct=20,
        audio_info=source_info,
    )
    final_song_dir: Path = ctx["final_song_dir"]
    stems_dir: Path = ctx["stems_dir"]
    cover_path: Path = ctx["cover_path"]
    raw_artist, raw_album, raw_title, title = ctx["raw_artist"], ctx["raw_album"], ctx["raw_title"], ctx["title"]
    audio_info = ctx["audio_info"]

    inst_raw, vocal_raw, models_used = _run_primary_separation(
        ctx["separator_input"],
        temp_dir,
        device=device,
        separation_quality=separation_quality,
        task_id=task_id,
        start_pct=22,
        end_pct=74,
    )

    if do_lead_split and tuning["low_vram"]:
        flush_separator_cache()

    vocal_analysis_wav: Optional[Path] = None
    if do_lead_split:
        vocal_analysis_wav = temp_dir / "vocal_for_analysis.wav"
        shutil.copy2(vocal_raw, vocal_analysis_wav)

    set_pipeline_telemetry(task_id, stage="encoding_stems", chunk_current=0, chunk_total=0, eta_seconds=0)
    check_cancellation_and_update(task_id, "Encoding stems...", 76)
    inst_stem_path = stems_dir / f"{title} (Instrumental){ext}"
    vocal_stem_path = stems_dir / f"{title} (Vocals){ext}"
    _encode_stems_parallel(
        [
            (inst_raw, inst_stem_path, raw_artist, raw_album, f"{raw_title} (Instrumental)", input_file_path, cover_path, stems_dir, "Instrumental"),
            (vocal_raw, vocal_stem_path, raw_artist, raw_album, f"{raw_title} (Vocals)", input_file_path, cover_path, stems_dir, "Vocals"),
        ],
        bitrate_kbps=bitrate_kbps,
    )

    set_pipeline_telemetry(task_id, stage="analyzing_vocals")
    check_cancellation_and_update(task_id, "Analyzing key, BPM & loudness...", 80)
    detected_bpm = _auto_analyze_key_bpm(final_song_dir, ctx["separator_input"])
    _auto_analyze_replaygain(final_song_dir)

    if do_lead_split and vocal_analysis_wav is not None and vocal_analysis_wav.is_file():
        check_cancellation_and_update(task_id, "Analyzing lead vocals & FX...", 85)
        split_dir = temp_dir / "lead_split"
        lead_raw, backing_raw = separate_lead_backing_temp(
            vocal_analysis_wav, split_dir, task_id=task_id, start_pct=85, end_pct=93
        )
        if lead_raw is not None and lead_raw.is_file():
            models_used.append(f"{karaoke_model} (analysis)")
            analyze_and_save_vocal_range(
                final_song_dir,
                lead_raw,
                fallback_audio_path=vocal_analysis_wav,
                backing_audio_path=backing_raw,
                bpm=detected_bpm,
                analysis_source="temp_kara_split",
            )
        else:
            analyze_and_save_vocal_range(
                final_song_dir, vocal_stem_path, bpm=detected_bpm, analysis_source="full_vocals"
            )
    else:
        check_cancellation_and_update(task_id, "Analyzing vocals & FX...", 88)
        analyze_and_save_vocal_range(
            final_song_dir, vocal_stem_path, bpm=detected_bpm, analysis_source="full_vocals"
        )

    _auto_promote_matching_midi(final_song_dir, raw_artist, raw_title)

    _save_processing_provenance(
        final_song_dir,
        mode="basic",
        separation_quality=separation_quality,
        output_plan=output_plan,
        models_used=models_used,
        source_sample_rate=getattr(audio_info.info, "sample_rate", None) if audio_info and audio_info.info else None,
        source_bitrate=getattr(audio_info.info, "bitrate", None) if audio_info and audio_info.info else None,
    )

    set_pipeline_telemetry(task_id, stage="finalizing")
    check_cancellation_and_update(task_id, "Finalizing...", 97)
    return final_song_dir


# ---------------------------------------------------------------------------
# Pipeline 2: Karaoke (Instrumental + Vocals + Lead Vocals + Backing Vocals; no Demucs)
# ---------------------------------------------------------------------------

def run_karaoke_3stem_pipeline(input_file_path: Path, task_id: Optional[str] = None) -> Path:
    output_root = output_root_for_input(input_file_path, get_output_dir())
    ensure_output_root_available(output_root)
    temp_root = processing_dir(output_root)
    temp_root.mkdir(parents=True, exist_ok=True)
    with mark_separation_active(task_id=task_id):
        with tempfile.TemporaryDirectory(prefix="kara3-", dir=temp_root) as temp:
            return _run_karaoke_3stem_pipeline(input_file_path, output_root, Path(temp), task_id)


def _run_karaoke_3stem_pipeline(
    input_file_path: Path,
    output_root: Path,
    temp_dir: Path,
    task_id: Optional[str],
) -> Path:
    device = get_inference_device()
    max_quality = get_output_quality()
    separation_quality = get_separation_quality()
    karaoke_model = resolve_karaoke_split_model(device, separation_quality)
    tuning = resolve_runtime_tuning(device, separation_quality)

    source_info = read_audio_file(input_file_path)
    output_plan = resolve_effective_output_plan(input_file_path, max_quality, audio_info=source_info)
    _log_output_plan_fallback(input_file_path, output_plan)
    ext = str(output_plan["ext"])
    bitrate_kbps = output_plan["bitrate_kbps"]

    set_pipeline_telemetry(
        task_id,
        mode="karaoke",
        separation_quality=separation_quality,
        output_quality=output_plan["effective_quality"],
        device=device,
        pass_index=1,
        pass_total=2,
    )

    ctx = _setup_song_assets(
        input_file_path,
        output_root,
        temp_dir,
        output_plan,
        task_id,
        master_pct=18,
        audio_info=source_info,
    )
    final_song_dir: Path = ctx["final_song_dir"]
    stems_dir: Path = ctx["stems_dir"]
    cover_path: Path = ctx["cover_path"]
    raw_artist, raw_album, raw_title, title = ctx["raw_artist"], ctx["raw_album"], ctx["raw_title"], ctx["title"]
    audio_info = ctx["audio_info"]

    inst_raw, vocal_raw, models_used = _run_primary_separation(
        ctx["separator_input"],
        temp_dir,
        device=device,
        separation_quality=separation_quality,
        task_id=task_id,
        start_pct=20,
        end_pct=64,
        label_prefix="Pass 1/2",
    )

    vocal_pass2_input = temp_dir / "vocal_pass2.wav"
    shutil.copy2(vocal_raw, vocal_pass2_input)

    if tuning["low_vram"]:
        flush_separator_cache()

    pass2_dir = temp_dir / "pass_karaoke"
    set_pipeline_telemetry(task_id, pass_index=2, pass_total=2)
    try:
        TaskProgressTqdm.set_task_context(task_id, 64, 82, "Pass 2/2 (Lead & Backing)")
        kara_sep = acquire_warm_separator(
            pass2_dir,
            "fast" if karaoke_model == KARAOKE_MDX_MODEL else separation_quality,
            karaoke_model,
            force_fp32=(karaoke_model == KARAOKE_MDX_MODEL),
            task_id=task_id,
        )
        pass2_files = separate_files(kara_sep, vocal_pass2_input, 2, pass2_dir)
    except Exception:
        flush_separator_cache()
        raise

    backing_raw = pick_stem(pass2_files, _KARAOKE_BACKING_TOKENS, 0)
    lead_raw = pick_stem(pass2_files, _KARAOKE_LEAD_TOKENS, 1, exclude=backing_raw)
    models_used.append(karaoke_model)

    set_pipeline_telemetry(task_id, stage="encoding_stems", chunk_current=0, chunk_total=0, eta_seconds=0)
    check_cancellation_and_update(task_id, "Encoding karaoke stems...", 84)
    inst_stem_path = stems_dir / f"{title} (Instrumental){ext}"
    vocal_stem_path = stems_dir / f"{title} (Vocals){ext}"
    lead_stem_path = stems_dir / f"{title} (Lead Vocals){ext}"
    backing_stem_path = stems_dir / f"{title} (Backing Vocals){ext}"

    _encode_stems_parallel(
        [
            (inst_raw, inst_stem_path, raw_artist, raw_album, f"{raw_title} (Instrumental)", input_file_path, cover_path, stems_dir, "Instrumental"),
            (vocal_raw, vocal_stem_path, raw_artist, raw_album, f"{raw_title} (Vocals)", input_file_path, cover_path, stems_dir, "Vocals"),
            (lead_raw, lead_stem_path, raw_artist, raw_album, f"{raw_title} (Lead Vocals)", input_file_path, cover_path, stems_dir, "Lead Vocals"),
            (backing_raw, backing_stem_path, raw_artist, raw_album, f"{raw_title} (Backing Vocals)", input_file_path, cover_path, stems_dir, "Backing Vocals"),
        ],
        bitrate_kbps=bitrate_kbps,
    )

    set_pipeline_telemetry(task_id, stage="analyzing_vocals")
    check_cancellation_and_update(task_id, "Analyzing key, BPM & loudness...", 89)
    detected_bpm = _auto_analyze_key_bpm(final_song_dir, ctx["separator_input"])
    _auto_analyze_replaygain(final_song_dir)

    check_cancellation_and_update(task_id, "Analyzing lead vocals & FX...", 93)
    analyze_and_save_vocal_range(
        final_song_dir,
        lead_stem_path,
        fallback_audio_path=vocal_stem_path,
        backing_audio_path=backing_stem_path,
        bpm=detected_bpm,
        analysis_source="lead_stem",
    )

    _auto_promote_matching_midi(final_song_dir, raw_artist, raw_title)

    _save_processing_provenance(
        final_song_dir,
        mode="karaoke",
        separation_quality=separation_quality,
        output_plan=output_plan,
        models_used=models_used,
        source_sample_rate=getattr(audio_info.info, "sample_rate", None) if audio_info and audio_info.info else None,
        source_bitrate=getattr(audio_info.info, "bitrate", None) if audio_info and audio_info.info else None,
    )

    set_pipeline_telemetry(task_id, stage="finalizing")
    check_cancellation_and_update(task_id, "Finalizing...", 98)
    return final_song_dir


# ---------------------------------------------------------------------------
# Pipeline 3: Full (Vocals + Lead/Backing + Demucs multi-instrument stems)
# ---------------------------------------------------------------------------

def run_karaoke_pipeline(input_file_path: Path, task_id: Optional[str] = None) -> Path:
    output_root = output_root_for_input(input_file_path, get_output_dir())
    ensure_output_root_available(output_root)
    temp_root = processing_dir(output_root)
    temp_root.mkdir(parents=True, exist_ok=True)
    with mark_separation_active(task_id=task_id):
        with tempfile.TemporaryDirectory(prefix="karaoke-", dir=temp_root) as temp:
            return _run_karaoke_pipeline(input_file_path, output_root, Path(temp), task_id)


def _run_karaoke_pipeline(input_file_path: Path, output_root: Path, temp_dir: Path, task_id: Optional[str]) -> Path:
    flush_separator_cache()
    device = get_inference_device()
    max_quality = get_output_quality()
    separation_quality = get_separation_quality()
    karaoke_model = resolve_karaoke_split_model(device, separation_quality)
    demucs_model = resolve_demucs_model(separation_quality)

    source_info = read_audio_file(input_file_path)
    output_plan = resolve_effective_output_plan(input_file_path, max_quality, audio_info=source_info)
    _log_output_plan_fallback(input_file_path, output_plan)
    ext = str(output_plan["ext"])
    bitrate_kbps = output_plan["bitrate_kbps"]

    set_pipeline_telemetry(
        task_id,
        mode="full",
        separation_quality=separation_quality,
        output_quality=output_plan["effective_quality"],
        device=device,
        pass_index=1,
        pass_total=3,
    )

    ctx = _setup_song_assets(
        input_file_path,
        output_root,
        temp_dir,
        output_plan,
        task_id,
        master_pct=15,
        audio_info=source_info,
    )
    final_song_dir: Path = ctx["final_song_dir"]
    stems_dir: Path = ctx["stems_dir"]
    cover_path: Path = ctx["cover_path"]
    raw_artist, raw_album, raw_title, title = ctx["raw_artist"], ctx["raw_album"], ctx["raw_title"], ctx["title"]
    audio_info = ctx["audio_info"]

    inst_raw, vocal_raw, models_used = _run_primary_separation(
        ctx["separator_input"],
        temp_dir,
        device=device,
        separation_quality=separation_quality,
        task_id=task_id,
        start_pct=16,
        end_pct=42,
        label_prefix="Pass 1/3",
    )
    flush_separator_cache()

    vocal_pass2_input = temp_dir / "vocal_temp.wav"
    shutil.copy2(vocal_raw, vocal_pass2_input)

    inst_stem_path = stems_dir / f"{title} (Instrumental){ext}"
    vocal_stem_path = stems_dir / f"{title} (Vocals){ext}"
    _encode_stems_parallel(
        [
            (inst_raw, inst_stem_path, raw_artist, raw_album, f"{raw_title} (Instrumental)", input_file_path, cover_path, stems_dir, "Instrumental"),
            (vocal_raw, vocal_stem_path, raw_artist, raw_album, f"{raw_title} (Vocals)", input_file_path, cover_path, stems_dir, "Vocals"),
        ],
        bitrate_kbps=bitrate_kbps,
    )

    separator: Optional["Separator"] = None
    try:
        # Pass 2: Lead/Backing split
        pass2_dir = temp_dir / "pass2_kara"
        set_pipeline_telemetry(task_id, pass_index=2, pass_total=3, stage="loading_model", active_model=karaoke_model)
        is_kara_onnx = karaoke_model.casefold().endswith(".onnx")
        separator = create_separator(
            pass2_dir,
            "fast" if is_kara_onnx else separation_quality,
            force_fp32=is_kara_onnx,
            mdx_overlap_override=(0.5 if is_kara_onnx else None),
        )
        TaskProgressTqdm.set_task_context(task_id, 44, 64, "Pass 2/3 (Karaoke Split)")
        separator.load_model(karaoke_model)
        log_loaded_model(separator, karaoke_model, separation_quality, task_id=task_id)
        pass2_files = separate_files(separator, vocal_pass2_input, 2, pass2_dir)
        _release_separator_memory(separator)
        models_used.append(karaoke_model)

        backing_raw = pick_stem(pass2_files, _KARAOKE_BACKING_TOKENS, 0)
        lead_raw = pick_stem(pass2_files, _KARAOKE_LEAD_TOKENS, 1, exclude=backing_raw)

        lead_vocal_stem_path = stems_dir / f"{title} (Lead Vocals){ext}"
        backing_vocal_stem_path = stems_dir / f"{title} (Backing Vocals){ext}"
        _encode_stems_parallel(
            [
                (lead_raw, lead_vocal_stem_path, raw_artist, raw_album, f"{raw_title} (Lead Vocals)", input_file_path, cover_path, stems_dir, "Lead Vocals"),
                (backing_raw, backing_vocal_stem_path, raw_artist, raw_album, f"{raw_title} (Backing Vocals)", input_file_path, cover_path, stems_dir, "Backing Vocals"),
            ],
            bitrate_kbps=bitrate_kbps,
        )

        set_pipeline_telemetry(task_id, stage="analyzing_vocals")
        detected_bpm = _auto_analyze_key_bpm(final_song_dir, ctx["separator_input"])
        analyze_and_save_vocal_range(
            final_song_dir,
            lead_vocal_stem_path,
            fallback_audio_path=vocal_stem_path,
            backing_audio_path=backing_vocal_stem_path,
            bpm=detected_bpm,
            analysis_source="lead_stem",
        )
        vocal_pass2_input.unlink(missing_ok=True)

        # Pass 3: Multi-Instrument Demucs
        pass3_dir = temp_dir / "pass3_demucs"
        set_pipeline_telemetry(task_id, pass_index=3, pass_total=3, stage="loading_model", active_model=demucs_model)
        separator = create_separator(pass3_dir, separation_quality)
        TaskProgressTqdm.set_task_context(task_id, 66, 88, f"Pass 3/3 ({demucs_model.replace('.yaml', '')})")
        separator.load_model(demucs_model)
        log_loaded_model(separator, demucs_model, separation_quality, task_id=task_id)
        pass3_files = separate_files(separator, ctx["separator_input"], 1, pass3_dir)
        models_used.append(demucs_model)
    finally:
        _release_separator_memory(separator)
        separator = None

    set_pipeline_telemetry(task_id, stage="encoding_stems", chunk_current=0, chunk_total=0, eta_seconds=0)
    instrument_jobs = []
    for wav_file in pass3_files:
        stem_type = wav_file.name.split("_(")[-1].split(")")[0].title()
        if stem_type.lower() in ["vocals", "instrumental"]:
            wav_file.unlink(missing_ok=True)
            continue
        stem_target = stems_dir / f"{title} ({stem_type}){ext}"
        instrument_jobs.append((
            wav_file, stem_target, raw_artist, raw_album,
            f"{raw_title} ({stem_type})", input_file_path, cover_path, stems_dir, stem_type,
        ))
    _encode_stems_parallel(instrument_jobs, bitrate_kbps=bitrate_kbps)

    check_cancellation_and_update(task_id, "Measuring ReplayGain loudness...", 93)
    _auto_analyze_replaygain(final_song_dir)

    _auto_promote_matching_midi(final_song_dir, raw_artist, raw_title)

    _save_processing_provenance(
        final_song_dir,
        mode="full",
        separation_quality=separation_quality,
        output_plan=output_plan,
        models_used=models_used,
        source_sample_rate=getattr(audio_info.info, "sample_rate", None) if audio_info and audio_info.info else None,
        source_bitrate=getattr(audio_info.info, "bitrate", None) if audio_info and audio_info.info else None,
    )

    set_pipeline_telemetry(task_id, stage="finalizing")
    check_cancellation_and_update(task_id, "Finalizing files...", 97)
    return final_song_dir