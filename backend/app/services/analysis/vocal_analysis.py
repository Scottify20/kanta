"""Orchestrator for vocal pitch, acoustic F1-F3 formants, 44.1 kHz section-level FX v3, lyrics sync, and Key/BPM."""
from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any, Optional

import numpy as np

from app.services.core.fsutil import atomic_write_json
from app.services.analysis.vocal_fx import FX_SR, VOCAL_PROFILE_SCHEMA_VERSION, compute_fx_segments
from app.services.analysis.vocal_pitch import (
    MIN_VOICED_FRAMES,
    PITCH_SR,
    center_focus_vocal,
    compute_duet_part_ranges,
    decode_pcm,
    estimate_vocal_formant_hz,
    extract_ttml_melody_spans,
    extract_ttml_vocal_spans,
    fuse_lead_with_fallback_gaps,
    load_stereo_channels,
    run_pitch_tracker,
    summarize_pitches,
    ttml_spans_aligned,
)

ANALYSIS_SR = 22050
KEY_BPM_MAX_SECONDS = 240.0

_NOTE_NAMES = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
_KEY_PROFILES = {
    "Major": np.array([5.68, 2.11, 3.50, 2.09, 4.44, 4.05, 2.38, 5.19, 2.30, 3.66, 2.10, 3.04]),
    "Minor": np.array([5.83, 2.58, 3.52, 5.38, 2.40, 3.53, 2.39, 4.75, 3.98, 2.54, 3.34, 3.17]),
}
_CAMELOT_MAJOR = (8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1)
_CAMELOT_MINOR = (5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10)

_sidecar_locks_guard = threading.Lock()
_sidecar_locks: dict[str, threading.Lock] = {}


def _sidecar_lock(song_dir: Path) -> threading.Lock:
    key = str(song_dir.resolve())
    with _sidecar_locks_guard:
        lock = _sidecar_locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _sidecar_locks[key] = lock
        return lock


def _center_window(samples: np.ndarray, sr: int, max_seconds: float = KEY_BPM_MAX_SECONDS) -> np.ndarray:
    max_len = int(sr * max_seconds)
    if samples.size <= max_len:
        return samples
    start = (samples.size - max_len) // 2
    return samples[start : start + max_len]


def _read_sidecar(song_dir: Path) -> dict[str, Any]:
    sidecar = song_dir / ".kanta.json"
    try:
        data = json.loads(sidecar.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as exc:
        raise ValueError(f"Could not read song sidecar {sidecar}: {exc}") from exc
    if not isinstance(data, dict):
        raise ValueError(f"Song sidecar must contain a JSON object: {sidecar}")
    return data


def profile_needs_upgrade(song_dir: Path) -> bool:
    """Return True when a song is missing vocal_range, vocal_formant_hz, or latest vocal_profile schema."""
    try:
        data = _read_sidecar(song_dir)
    except ValueError:
        return True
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
    if not isinstance(version, int) or version < VOCAL_PROFILE_SCHEMA_VERSION:
        return True
    return False


def analyze_vocal_range(audio_path: Path) -> Optional[dict[str, Any]]:
    mid, side, _, _ = load_stereo_channels(audio_path, PITCH_SR)
    focused = center_focus_vocal(mid, side, PITCH_SR)
    pitches_arr, voiced_mask, times, _, _, _ = run_pitch_tracker(focused, PITCH_SR)
    vocal_formant_hz = estimate_vocal_formant_hz(focused, PITCH_SR, voiced_mask, times, pitches_arr)
    return summarize_pitches(
        pitches_arr[voiced_mask],
        MIN_VOICED_FRAMES,
        vocal_formant_hz=vocal_formant_hz,
    )


def analyze_track_metadata(
    audio_path: Path,
    analyze_musical_key: bool = True,
    analyze_bpm: bool = True,
    bpm_audio_path: Optional[Path] = None,
) -> dict[str, Any]:
    if not analyze_musical_key and not analyze_bpm:
        raise ValueError("Select key or BPM analysis.")

    import librosa

    samples: Optional[np.ndarray] = None
    bpm_samples: Optional[np.ndarray] = None

    if analyze_musical_key or (analyze_bpm and (bpm_audio_path is None or bpm_audio_path == audio_path)):
        try:
            samples = decode_pcm(audio_path, ANALYSIS_SR, channels=1)
        except Exception:
            loaded, _ = librosa.load(audio_path, sr=ANALYSIS_SR, mono=True)
            samples = np.asarray(loaded, dtype=np.float32)
        samples = _center_window(samples, ANALYSIS_SR)

    result: dict[str, Any] = {}

    if analyze_bpm:
        if bpm_audio_path is not None and bpm_audio_path != audio_path:
            try:
                bpm_samples = decode_pcm(bpm_audio_path, ANALYSIS_SR, channels=1)
            except Exception:
                loaded, _ = librosa.load(bpm_audio_path, sr=ANALYSIS_SR, mono=True)
                bpm_samples = np.asarray(loaded, dtype=np.float32)
            bpm_samples = _center_window(bpm_samples, ANALYSIS_SR)
        else:
            bpm_samples = samples

        if bpm_samples is not None and bpm_samples.size > 0:
            percussive = librosa.effects.percussive(bpm_samples, margin=2.0)
            onset_env = librosa.onset.onset_strength(y=percussive, sr=ANALYSIS_SR)
            tempo, _ = librosa.beat.beat_track(
                onset_envelope=onset_env,
                sr=ANALYSIS_SR,
                start_bpm=120.0,
            )
            tempo_value = float(tempo[0] if isinstance(tempo, (list, np.ndarray)) else tempo)
            if tempo_value > 0:
                while tempo_value < 65.0:
                    tempo_value *= 2.0
                while tempo_value > 185.0:
                    tempo_value *= 0.5
                result["bpm"] = int(round(tempo_value))

    if analyze_musical_key and samples is not None and samples.size > 0:
        harmonic = librosa.effects.harmonic(samples, margin=2.0)
        tuning = float(librosa.estimate_tuning(y=harmonic, sr=ANALYSIS_SR))
        chroma = librosa.feature.chroma_cqt(
            y=harmonic,
            sr=ANALYSIS_SR,
            tuning=tuning,
            bins_per_octave=36,
            n_octaves=6,
        )
        weights = np.sum(chroma, axis=0) + 1e-6
        chroma_avg = np.average(chroma, axis=1, weights=weights)

        if chroma_avg.shape != (12,) or float(np.std(chroma_avg)) == 0.0:
            result.update({"musical_key": None, "musical_key_mode": None, "camelot_key": None})
        else:
            best: tuple[float, int, str] = (float("-inf"), 0, "Major")
            for mode, profile in _KEY_PROFILES.items():
                for tonic in range(12):
                    correlation = float(np.corrcoef(chroma_avg, np.roll(profile, tonic))[0, 1])
                    if np.isfinite(correlation) and correlation > best[0]:
                        best = (correlation, tonic, mode)

            if not np.isfinite(best[0]):
                result.update({"musical_key": None, "musical_key_mode": None, "camelot_key": None})
            else:
                _, tonic, mode = best
                pitch_class = _NOTE_NAMES[tonic]
                result.update({
                    "musical_key": pitch_class if mode == "Major" else f"{pitch_class}m",
                    "musical_key_mode": mode,
                    "camelot_key": (
                        f"{_CAMELOT_MAJOR[tonic]}B"
                        if mode == "Major"
                        else f"{_CAMELOT_MINOR[tonic]}A"
                    ),
                })

    return result


def analyze_and_save_track_metadata(
    song_dir: Path,
    audio_path: Path,
    analyze_musical_key: bool = True,
    analyze_bpm: bool = True,
    bpm_audio_path: Optional[Path] = None,
) -> dict[str, Any]:
    analysis = analyze_track_metadata(audio_path, analyze_musical_key, analyze_bpm, bpm_audio_path)
    with _sidecar_lock(song_dir):
        data = _read_sidecar(song_dir)
        data.update(analysis)
        atomic_write_json(song_dir / ".kanta.json", data, indent=None)
    return analysis


def analyze_and_save_vocal_range(
    song_dir: Path,
    audio_path: Path,
    fallback_audio_path: Optional[Path] = None,
    backing_audio_path: Optional[Path] = None,
    *,
    bpm: Optional[float] = None,
    analysis_source: Optional[str] = None,
) -> Optional[dict[str, Any]]:
    from app.services.lyrics.sync import auto_sync_song_lyrics

    resolved_source = analysis_source or (
        "lead_stem" if "(lead vocals)" in audio_path.stem.casefold() else "full_vocals"
    )

    mid, side, left, right = load_stereo_channels(audio_path, PITCH_SR)
    pitch_input = center_focus_vocal(mid, side, PITCH_SR) if resolved_source == "full_vocals" else mid
    pitches_arr, voiced_mask, times, loudness_db, _, _ = run_pitch_tracker(pitch_input, PITCH_SR)

    fused_with_fallback = False
    fx_mid, fx_side, fx_left, fx_right = mid, side, left, right
    active_audio_path = audio_path
    has_distinct_fallback = (
        fallback_audio_path is not None
        and fallback_audio_path.is_file()
        and fallback_audio_path.resolve() != audio_path.resolve()
    )

    if has_distinct_fallback and fallback_audio_path is not None and not np.any(voiced_mask):
        fb_mid, fb_side, fb_left, fb_right = load_stereo_channels(fallback_audio_path, PITCH_SR)
        fb_focus = center_focus_vocal(fb_mid, fb_side, PITCH_SR)
        fb_pitches, fb_mask, fb_times, fb_db, _, _ = run_pitch_tracker(fb_focus, PITCH_SR)
        if np.any(fb_mask):
            pitches_arr, voiced_mask, times, loudness_db = fb_pitches, fb_mask, fb_times, fb_db
            fx_mid, fx_side, fx_left, fx_right = fb_mid, fb_side, fb_left, fb_right
            pitch_input = fb_focus
            active_audio_path = fallback_audio_path
            fused_with_fallback = True
            has_distinct_fallback = False

    sync_info = auto_sync_song_lyrics(
        song_dir,
        vocal_path=active_audio_path,
        voiced_mask=voiced_mask,
        times=times,
        apply=True,
        force=False,
    )
    active_offset_s = (
        float(sync_info["offset_ms"]) / 1000.0
        if isinstance(sync_info, dict) and isinstance(sync_info.get("offset_ms"), (int, float))
        else None
    )

    duet_intervals, bg_intervals = extract_ttml_vocal_spans(
        song_dir, offset_seconds=active_offset_s
    )
    lead_lines, lead_words = extract_ttml_melody_spans(
        song_dir, offset_seconds=active_offset_s
    )
    ttml_aligned = ttml_spans_aligned(
        duet_intervals,
        bg_intervals,
        voiced_mask,
        times,
        lead_lines=lead_lines,
    )
    if not ttml_aligned:
        duet_intervals = None
        lead_lines, lead_words = [], []

    if has_distinct_fallback and fallback_audio_path is not None:
        try:
            fb_mid = decode_pcm(fallback_audio_path, PITCH_SR, channels=1)
        except Exception:
            fb_mid, _, _, _ = load_stereo_channels(fallback_audio_path, PITCH_SR)
        pitches_arr, voiced_mask, loudness_db, fused_with_fallback = fuse_lead_with_fallback_gaps(
            pitches_arr,
            voiced_mask,
            times,
            loudness_db,
            fb_mid,
            PITCH_SR,
            lead_line_spans=lead_lines or None,
            lead_word_spans=lead_words or None,
        )

    vocal_formant_hz = estimate_vocal_formant_hz(
        pitch_input,
        PITCH_SR,
        voiced_mask,
        times,
        pitches_arr,
    )
    vocal_range = summarize_pitches(
        pitches_arr[voiced_mask],
        MIN_VOICED_FRAMES,
        vocal_formant_hz=vocal_formant_hz,
    )
    duet_ranges = compute_duet_part_ranges(
        duet_intervals,
        pitches_arr,
        voiced_mask,
        times,
        audio=pitch_input,
        sr=PITCH_SR,
    )

    existing_sidecar = _read_sidecar(song_dir)
    resolved_bpm = bpm
    if resolved_bpm is None and isinstance(existing_sidecar.get("bpm"), (int, float)) and existing_sidecar["bpm"] > 0:
        resolved_bpm = float(existing_sidecar["bpm"])

    with _sidecar_lock(song_dir):
        sidecar = song_dir / ".kanta.json"
        data = _read_sidecar(song_dir)
        if resolved_bpm is None and isinstance(data.get("bpm"), (int, float)) and data["bpm"] > 0:
            resolved_bpm = float(data["bpm"])

        data["vocal_range"] = vocal_range
        if duet_ranges is not None:
            data["duet_vocal_ranges"] = duet_ranges
        else:
            data.pop("duet_vocal_ranges", None)

        if isinstance(sync_info, dict):
            overlap = (
                sync_info.get("overlap_ratio_after")
                if sync_info.get("applied")
                else sync_info.get("overlap_ratio_before")
            )
            data["lyrics_sync"] = {
                "offset_ms": sync_info.get("offset_ms", 0),
                "recommended_offset_ms": sync_info.get("recommended_offset_ms", 0),
                "confidence": sync_info.get("confidence", 0.0),
                "overlap_ratio": overlap,
                "auto_synced": bool(sync_info.get("applied")),
            }

        if np.any(voiced_mask):
            # Decode stereo vocal stem at 44.1 kHz for full-bandwidth FX analysis (air up to 12 kHz).
            fx_sr = FX_SR
            fx_mid_hq, fx_side_hq, fx_left_hq, fx_right_hq = load_stereo_channels(
                active_audio_path, FX_SR
            )
            if fx_mid_hq.size == 0:
                fx_sr = PITCH_SR
                fx_mid_hq, fx_side_hq, fx_left_hq, fx_right_hq = fx_mid, fx_side, fx_left, fx_right

            fx_segments, fx_summary = compute_fx_segments(
                fx_mid_hq,
                fx_side_hq,
                fx_left_hq,
                fx_right_hq,
                fx_sr,
                pitches_arr,
                voiced_mask,
                times,
                backing_audio_path=backing_audio_path,
                full_vocal_audio_path=fallback_audio_path if has_distinct_fallback else None,
                bpm=resolved_bpm,
                analysis_source=resolved_source,
            )
            data["vocal_profile"] = {
                "schema_version": VOCAL_PROFILE_SCHEMA_VERSION,
                "source_stem": active_audio_path.name,
                "analysis_source": resolved_source,
                "fused_with_full_vocals": fused_with_fallback,
                "has_backing_stem": bool(backing_audio_path and backing_audio_path.is_file()),
                "note_fields": ["start_ms", "end_ms", "midi", "energy", "part", "role"],
                "notes": [],
                "fx_summary": fx_summary,
                "fx_segments": fx_segments,
            }
        else:
            data["vocal_profile"] = None

        atomic_write_json(sidecar, data, indent=None)
    return vocal_range