"""Tier 1 global lyrics-to-vocal offset auto-sync via FFT cross-correlation (pure NumPy)."""
from __future__ import annotations

import logging
import math
import re
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any, Optional

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view

from app.services.lyrics.service import (
    lyrics_locked,
    max_offset_ms_for_duration,
    save_lyrics_offset_ms,
    saved_lyrics_files,
)
from app.services.media.tagging import AUDIO_SUFFIXES
from app.services.analysis.vocal_pitch import PITCH_SR, decode_pcm

logger = logging.getLogger("uvicorn")

# Sign convention for Kanta's persisted lyrics_offset_ms:
# +1 => effective_lyric_time = raw_lyric_time + offset_ms (positive delays lyrics to match later vocals)
# -1 => effective_audio_time = audio_time + offset_ms (positive advances lyrics earlier)
OFFSET_SIGN = 1

GRID_HZ = 50.0  # 20 ms frames
GRID_STEP_S = 1.0 / GRID_HZ
DEFAULT_MAX_SEARCH_MS = 10_000

# Conservative auto-apply safety gates (prevent breaking already-synced files)
AUTO_DEADBAND_MS = 120
MIN_LYRIC_SPANS = 4
MIN_PEAK_SCORE = 0.28
MIN_IMPROVEMENT = 0.06
MIN_PROMINENCE = 0.035

_LRC_TS_RE = re.compile(r"\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]")
_ENHANCED_WORD_TS_RE = re.compile(r"<(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?>")
_MEANINGFUL_TEXT_RE = re.compile(r"[\w]", flags=re.UNICODE)


def read_saved_offset_ms(lyrics_dir: Path) -> int:
    """Read the persisted lyrics timing offset if available, defaulting to 0."""
    try:
        from app.services.lyrics import service as lyrics_service

        for fn_name in (
            "load_lyrics_offset_ms",
            "read_lyrics_offset_ms",
            "get_lyrics_offset_ms",
            "lyrics_offset_ms",
        ):
            fn = getattr(lyrics_service, fn_name, None)
            if callable(fn):
                val = fn(lyrics_dir)
                if isinstance(val, (int, float)):
                    return int(round(float(val)))
    except Exception:
        pass
    return 0


def _parse_ttml_time(value: Optional[str]) -> Optional[float]:
    if not value:
        return None
    raw = value.strip()
    if raw.endswith("ms"):
        try:
            return float(raw[:-2]) / 1000.0
        except ValueError:
            return None
    if raw.endswith("s"):
        try:
            return float(raw[:-1])
        except ValueError:
            return None
    try:
        parts = [float(p) for p in raw.split(":")]
    except ValueError:
        return None
    if len(parts) == 3:
        return parts[0] * 3600.0 + parts[1] * 60.0 + parts[2]
    if len(parts) == 2:
        return parts[0] * 60.0 + parts[1]
    return parts[0] if parts else None


def _parse_lrc_ts(minutes: str, seconds: str, frac: Optional[str]) -> float:
    base = int(minutes) * 60.0 + int(seconds)
    if not frac:
        return base
    if len(frac) == 1:
        return base + int(frac) / 10.0
    if len(frac) == 2:
        return base + int(frac) / 100.0
    return base + int(frac[:3]) / 1000.0


def _has_meaningful_text(text: str) -> bool:
    cleaned = text.strip()
    if not cleaned:
        return False
    low = cleaned.casefold()
    if low in {"instrumental", "music", "interlude", "intro", "outro"}:
        return False
    return bool(_MEANINGFUL_TEXT_RE.search(cleaned))


def _parse_ttml_spans(path: Path) -> tuple[list[tuple[float, float, float]], bool]:
    """Return ([(start_s, end_s, weight), ...], has_word_timing) from a TTML file."""
    try:
        root = ET.fromstring(path.read_text(encoding="utf-8", errors="replace"))
    except (OSError, ET.ParseError):
        return [], False

    word_spans: list[tuple[float, float, float]] = []
    line_spans: list[tuple[float, float, float]] = []

    def _attrs(el: ET.Element) -> dict[str, str]:
        return {k.rsplit("}", 1)[-1].lower(): v for k, v in el.attrib.items()}

    def _walk_spans(parent: ET.Element, in_bg: bool) -> list[tuple[float, float, float]]:
        found: list[tuple[float, float, float]] = []
        for child in parent:
            tag = child.tag.rsplit("}", 1)[-1].lower()
            if tag != "span":
                continue
            attrs = _attrs(child)
            role = attrs.get("role", "").lower()
            if role in {"x-roman", "x-translation", "x-translit"}:
                continue
            child_bg = in_bg or role == "x-bg"
            nested = _walk_spans(child, child_bg)
            if nested:
                found.extend(nested)
                continue
            begin_s = _parse_ttml_time(attrs.get("begin"))
            end_s = _parse_ttml_time(attrs.get("end"))
            text = "".join(child.itertext())
            if begin_s is not None and _has_meaningful_text(text):
                if end_s is None or end_s <= begin_s:
                    end_s = begin_s + 0.45
                found.append((begin_s, min(end_s, begin_s + 12.0), 0.35 if child_bg else 1.0))
        return found

    raw_p: list[tuple[float, Optional[float], float]] = []
    for el in root.iter():
        tag = el.tag.rsplit("}", 1)[-1].lower()
        if tag != "p":
            continue
        attrs = _attrs(el)
        role = attrs.get("role", "").lower()
        if role in {"x-roman", "x-translation", "x-translit"}:
            continue
        is_bg = role == "x-bg"
        child_words = _walk_spans(el, is_bg)
        if child_words:
            word_spans.extend(child_words)
            continue
        begin_s = _parse_ttml_time(attrs.get("begin"))
        end_s = _parse_ttml_time(attrs.get("end"))
        text = "".join(el.itertext())
        if begin_s is not None and _has_meaningful_text(text):
            raw_p.append((begin_s, end_s, 0.35 if is_bg else 1.0))

    raw_p.sort(key=lambda item: item[0])
    for idx, (b, e, w) in enumerate(raw_p):
        if e is None or e <= b:
            nxt = raw_p[idx + 1][0] if idx + 1 < len(raw_p) else b + 3.5
            e = max(b + 0.6, min(nxt - 0.1, b + 6.0))
        line_spans.append((b, min(e, b + 15.0), w))

    if len(word_spans) >= MIN_LYRIC_SPANS:
        word_spans.sort(key=lambda item: item[0])
        return word_spans, True

    combined = sorted([*word_spans, *line_spans], key=lambda item: item[0])
    return combined, False


def _parse_lrc_spans(path: Path) -> tuple[list[tuple[float, float, float]], bool]:
    """Return ([(start_s, end_s, weight), ...], has_word_timing) from an LRC file."""
    try:
        text = path.read_text(encoding="utf-8-sig", errors="replace")
    except OSError:
        return [], False

    entries: list[tuple[float, str]] = []
    for raw_line in text.splitlines():
        matches = list(_LRC_TS_RE.finditer(raw_line))
        if not matches:
            continue
        lyric_body = raw_line[matches[-1].end() :].strip()
        for m in matches:
            ts = _parse_lrc_ts(m.group(1), m.group(2), m.group(3))
            entries.append((ts, lyric_body))

    entries.sort(key=lambda item: item[0])
    word_spans: list[tuple[float, float, float]] = []
    line_spans: list[tuple[float, float, float]] = []

    for idx, (start_s, body) in enumerate(entries):
        next_start = entries[idx + 1][0] if idx + 1 < len(entries) else None
        plain_body = _ENHANCED_WORD_TS_RE.sub("", body).strip()
        if not _has_meaningful_text(plain_body):
            continue

        # Support enhanced word-timed LRC (<mm:ss.xx>word) when present.
        word_matches = list(_ENHANCED_WORD_TS_RE.finditer(body))
        if len(word_matches) >= 2:
            for w_idx, wm in enumerate(word_matches):
                wb = _parse_lrc_ts(wm.group(1), wm.group(2), wm.group(3))
                w_text = body[wm.end() : word_matches[w_idx + 1].start() if w_idx + 1 < len(word_matches) else len(body)]
                if not _has_meaningful_text(w_text):
                    continue
                if w_idx + 1 < len(word_matches):
                    we = _parse_lrc_ts(
                        word_matches[w_idx + 1].group(1),
                        word_matches[w_idx + 1].group(2),
                        word_matches[w_idx + 1].group(3),
                    )
                elif next_start is not None:
                    we = min(next_start, wb + 1.4)
                else:
                    we = wb + 0.8
                word_spans.append((wb, max(wb + 0.15, min(we, wb + 6.0)), 1.0))
            continue

        est_dur = max(1.4, min(6.2, 0.75 + 0.065 * len(plain_body)))
        end_s = start_s + est_dur
        if next_start is not None and next_start > start_s + 0.35:
            end_s = min(end_s, next_start - 0.10)
        line_spans.append((start_s, max(start_s + 0.35, end_s), 1.0))

    if len(word_spans) >= MIN_LYRIC_SPANS:
        word_spans.sort(key=lambda item: item[0])
        return word_spans, True
    return line_spans, False


def _pick_best_lyrics_file(lyrics_dir: Path) -> Optional[Path]:
    files = saved_lyrics_files(lyrics_dir) if lyrics_dir.is_dir() else []
    if not files:
        return None
    ttml = next((p for p in files if p.suffix.lower() == ".ttml"), None)
    return ttml or files[0]


def _pick_vocal_stem(song_dir: Path) -> tuple[Optional[Path], str]:
    stems_dir = song_dir / "stems"
    if not stems_dir.is_dir():
        return None, "none"
    files = [p for p in stems_dir.iterdir() if p.is_file() and p.suffix.casefold() in AUDIO_SUFFIXES]

    def _find(suffix: str) -> Optional[Path]:
        matches = sorted(
            (p for p in files if p.stem.casefold().endswith(suffix)),
            key=lambda p: p.name.casefold(),
        )
        return matches[0] if matches else None

    lead = _find("(lead vocals)")
    if lead is not None:
        return lead, "lead_stem"
    full = _find("(vocals)")
    if full is not None:
        return full, "full_vocals"
    return None, "none"


def _build_audio_curves_from_mask(
    voiced_mask: np.ndarray,
    times: np.ndarray,
    n_frames: int,
) -> tuple[np.ndarray, np.ndarray]:
    activity = np.zeros(n_frames, dtype=np.float32)
    if voiced_mask.size == 0 or times.size == 0 or n_frames == 0:
        return activity, np.zeros(n_frames, dtype=np.float32)

    idx = np.clip((times * GRID_HZ).astype(np.int64), 0, n_frames - 1)
    counts = np.bincount(idx, minlength=n_frames)
    voiced_counts = np.bincount(idx, weights=voiced_mask.astype(np.float32), minlength=n_frames)
    valid = counts > 0
    activity[valid] = (voiced_counts[valid] / counts[valid]).astype(np.float32)
    return _finalize_audio_curves(activity)


def _build_audio_curves_from_file(vocal_path: Path) -> tuple[np.ndarray, np.ndarray, float]:
    """Fast vocal-band (120–3800 Hz) 50 Hz activity & onset curves directly from stem PCM (~40 ms)."""
    mono = decode_pcm(vocal_path, PITCH_SR, channels=1)
    if mono.size < 640:
        empty = np.zeros(0, dtype=np.float32)
        return empty, empty, 0.0

    duration_s = mono.size / float(PITCH_SR)
    hop = int(round(PITCH_SR / GRID_HZ))  # 320 samples = 20 ms
    win = hop * 2  # 640 samples = 40 ms
    frames = sliding_window_view(mono, win)[::hop]
    hann = np.hanning(win).astype(np.float32)
    spec = np.abs(np.fft.rfft(frames * hann, axis=1))
    freqs = np.fft.rfftfreq(win, d=1.0 / PITCH_SR)
    vocal_band = (freqs >= 120.0) & (freqs <= 3800.0)

    band_energy = np.sqrt(np.mean(np.square(spec[:, vocal_band], dtype=np.float64), axis=1)).astype(np.float32)
    band_db = 20.0 * np.log10(np.maximum(band_energy, 1e-6))

    active_candidates = band_db[band_db > -70.0]
    if active_candidates.size < 20:
        empty = np.zeros(band_db.size, dtype=np.float32)
        return empty, empty, duration_s

    peak_db = float(np.percentile(active_candidates, 95))
    lo_db = peak_db - 26.0
    hi_db = peak_db - 4.0
    activity = np.clip((band_db - lo_db) / max(1.0, hi_db - lo_db), 0.0, 1.0).astype(np.float32)
    act, onsets = _finalize_audio_curves(activity)
    return act, onsets, duration_s


def _finalize_audio_curves(activity: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    if activity.size < 5:
        return activity, np.zeros_like(activity)
    # Light 60 ms smoothing removes isolated consonant spikes while preserving phrase edges.
    sm = np.convolve(activity, np.array([0.25, 0.5, 0.25], dtype=np.float32), mode="same")
    diff = np.maximum(0.0, np.diff(sm, prepend=0.0))
    # Emphasize phrase starts emerging from relative silence (last 0.4s quiet).
    onset_kernel = np.array([0.1, 0.2, 0.4, 0.2, 0.1], dtype=np.float32)
    onsets = np.convolve(diff, onset_kernel, mode="same").astype(np.float32)
    return sm.astype(np.float32), onsets


def _build_lyric_curves(
    spans: list[tuple[float, float, float]],
    n_frames: int,
) -> tuple[np.ndarray, np.ndarray]:
    activity = np.zeros(n_frames, dtype=np.float32)
    onsets = np.zeros(n_frames, dtype=np.float32)
    if not spans or n_frames == 0:
        return activity, onsets

    prev_end = -10.0
    for start_s, end_s, weight in spans:
        f0 = int(round(start_s * GRID_HZ))
        f1 = max(f0 + 1, int(round(end_s * GRID_HZ)))
        if f1 <= 0 or f0 >= n_frames:
            prev_end = max(prev_end, end_s)
            continue
        c0 = max(0, f0)
        c1 = min(n_frames, f1)
        activity[c0:c1] = np.maximum(activity[c0:c1], weight)

        # Phrase openings after >= 0.45s gaps carry strongest alignment signal.
        gap = start_s - prev_end
        pulse = weight * (1.5 if gap >= 0.45 else 0.45)
        if 0 <= f0 < n_frames:
            onsets[f0] = max(onsets[f0], pulse)
        prev_end = max(prev_end, end_s)

    # Blur onset pulses (~140 ms) to tolerate expressive micro-timing / vocal anticipation.
    blur = np.array([0.08, 0.18, 0.30, 0.44, 0.30, 0.18, 0.08], dtype=np.float32)
    onsets = np.convolve(onsets, blur, mode="same").astype(np.float32)
    return activity, onsets


def _fft_xcorr_window(a: np.ndarray, b: np.ndarray, max_lag: int, *, zero_mean: bool) -> np.ndarray:
    """
    Compute normalized correlation R[lag] = corr(a[t], b[t - lag]) for lag in [-max_lag, +max_lag].
    Positive lag means `a` (vocals) occurs LATER than `b` (lyrics), so lyrics need +lag shift.
    """
    n = min(a.size, b.size)
    if n == 0 or max_lag <= 0:
        return np.zeros(2 * max_lag + 1, dtype=np.float32)

    xa = a[:n].astype(np.float64, copy=True)
    xb = b[:n].astype(np.float64, copy=True)
    if zero_mean:
        xa -= float(np.mean(xa))
        xb -= float(np.mean(xb))

    denom = math.sqrt(float(np.dot(xa, xa)) * float(np.dot(xb, xb)))
    if denom < 1e-9:
        return np.zeros(2 * max_lag + 1, dtype=np.float32)

    n_fft = 1 << (2 * n - 1).bit_length()
    cc = np.fft.irfft(np.fft.rfft(xa, n=n_fft) * np.conj(np.fft.rfft(xb, n=n_fft)), n=n_fft)
    cc /= denom

    neg = cc[n_fft - max_lag : n_fft]
    pos = cc[0 : max_lag + 1]
    return np.concatenate((neg, pos)).astype(np.float32)


def _overlap_ratio_at_shift(audio_act: np.ndarray, lyric_act: np.ndarray, shift_frames: int) -> float:
    """Fraction of active vocal frames covered by lyrics shifted by shift_frames."""
    active_audio = audio_act >= 0.25
    total_audio = int(np.sum(active_audio))
    if total_audio == 0:
        return 0.0
    n = audio_act.size
    shifted = np.zeros(n, dtype=np.float32)
    if shift_frames == 0:
        shifted[:] = lyric_act
    elif shift_frames > 0 and shift_frames < n:
        shifted[shift_frames:] = lyric_act[: n - shift_frames]
    elif shift_frames < 0 and (-shift_frames) < n:
        s = -shift_frames
        shifted[: n - s] = lyric_act[s:]
    # Allow small +/- 200 ms visual tolerance around lyric boundaries.
    dilated = np.convolve((shifted >= 0.2).astype(np.float32), np.ones(11, dtype=np.float32), mode="same") > 0
    return float(np.sum(active_audio & dilated) / total_audio)


def estimate_lyrics_offset(
    song_dir: Path,
    *,
    vocal_path: Optional[Path] = None,
    voiced_mask: Optional[np.ndarray] = None,
    times: Optional[np.ndarray] = None,
    max_search_ms: int = DEFAULT_MAX_SEARCH_MS,
) -> Optional[dict[str, Any]]:
    """
    Estimate global timing offset between a song's vocal stem and its saved TTML/LRC lyrics.
    Returns None when the song lacks either lyrics or vocal audio.
    """
    lyrics_dir = song_dir / "lyrics"
    lyrics_file = _pick_best_lyrics_file(lyrics_dir)
    if lyrics_file is None:
        return None

    is_ttml = lyrics_file.suffix.lower() == ".ttml"
    spans, has_word_timing = _parse_ttml_spans(lyrics_file) if is_ttml else _parse_lrc_spans(lyrics_file)
    if len(spans) < MIN_LYRIC_SPANS:
        return {
            "lyrics_file": lyrics_file.name,
            "lyrics_format": "ttml" if is_ttml else "lrc",
            "should_apply": False,
            "reason": "Too few timed lyric lines to align reliably.",
            "confidence": 0.0,
            "current_offset_ms": read_saved_offset_ms(lyrics_dir),
            "recommended_offset_ms": read_saved_offset_ms(lyrics_dir),
            "delta_ms": 0,
        }

    vocal_source = "provided"
    if voiced_mask is not None and times is not None and times.size > 0:
        duration_s = max(float(times[-1]) + 0.5, max(e for _, e, _ in spans) + 1.0)
        n_frames = max(1, int(math.ceil(duration_s * GRID_HZ)))
        audio_act, audio_on = _build_audio_curves_from_mask(voiced_mask, times, n_frames)
        vocal_source = "lead_stem" if (vocal_path and "(lead vocals)" in vocal_path.stem.casefold()) else "pitch_mask"
    else:
        resolved_vocal = vocal_path
        if resolved_vocal is None or not resolved_vocal.is_file():
            resolved_vocal, vocal_source = _pick_vocal_stem(song_dir)
        else:
            vocal_source = "lead_stem" if "(lead vocals)" in resolved_vocal.stem.casefold() else "full_vocals"
        if resolved_vocal is None:
            return None
        audio_act, audio_on, duration_s = _build_audio_curves_from_file(resolved_vocal)
        if audio_act.size < 50:
            return None
        n_frames = audio_act.size

    lyric_act, lyric_on = _build_lyric_curves(spans, n_frames)

    current_offset_ms = read_saved_offset_ms(lyrics_dir)
    max_allowed_ms = max_offset_ms_for_duration(duration_s)
    effective_search_ms = max(500, min(int(max_search_ms), int(max_allowed_ms)))
    max_lag = min(int(round(effective_search_ms / 1000.0 * GRID_HZ)), max(1, n_frames // 3))

    ncc_act = _fft_xcorr_window(audio_act, lyric_act, max_lag, zero_mean=True)
    ncc_on = _fft_xcorr_window(audio_on, lyric_on, max_lag, zero_mean=False)

    w_act, w_on = (0.60, 0.40) if (is_ttml or has_word_timing) else (0.45, 0.55)
    combined = w_act * ncc_act + w_on * ncc_on

    best_idx = int(np.argmax(combined))
    peak_score = float(combined[best_idx])

    # 3-point parabolic sub-frame refinement (~5 ms accuracy).
    refined_lag = float(best_idx - max_lag)
    if 0 < best_idx < combined.size - 1:
        y0, y1, y2 = float(combined[best_idx - 1]), float(combined[best_idx]), float(combined[best_idx + 1])
        denom = y0 - 2.0 * y1 + y2
        if abs(denom) > 1e-6:
            delta_sub = max(-0.5, min(0.5, 0.5 * (y0 - y2) / denom))
            refined_lag += delta_sub

    raw_vocal_minus_lyric_ms = refined_lag * GRID_STEP_S * 1000.0
    recommended_offset_ms = int(round((OFFSET_SIGN * raw_vocal_minus_lyric_ms) / 10.0) * 10)
    recommended_offset_ms = max(-max_allowed_ms, min(max_allowed_ms, recommended_offset_ms))

    # Measure score at current offset and secondary-peak prominence (excluding +/- 0.6s window).
    current_lag_frames = int(round((OFFSET_SIGN * current_offset_ms / 1000.0) * GRID_HZ))
    cur_idx = max(0, min(combined.size - 1, current_lag_frames + max_lag))
    current_score = float(combined[cur_idx])

    exclude_radius = int(round(0.60 * GRID_HZ))
    sec_mask = np.ones(combined.size, dtype=bool)
    sec_mask[max(0, best_idx - exclude_radius) : min(combined.size, best_idx + exclude_radius + 1)] = False
    second_peak = float(np.max(combined[sec_mask])) if np.any(sec_mask) else 0.0
    prominence = max(0.0, peak_score - second_peak)
    improvement = peak_score - current_score

    overlap_before = _overlap_ratio_at_shift(audio_act, lyric_act, current_lag_frames)
    overlap_after = _overlap_ratio_at_shift(audio_act, lyric_act, best_idx - max_lag)
    delta_ms = recommended_offset_ms - current_offset_ms

    # Normalized 0..1 confidence score.
    conf_peak = max(0.0, min(1.0, (peak_score - 0.15) / 0.50))
    conf_prom = max(0.0, min(1.0, prominence / 0.12))
    conf_ovlp = max(0.0, min(1.0, (overlap_after - 0.30) / 0.55))
    confidence = round(0.45 * conf_peak + 0.30 * conf_prom + 0.25 * conf_ovlp, 2)

    should_apply = False
    if abs(delta_ms) < AUTO_DEADBAND_MS:
        reason = "Already well aligned."
    elif peak_score < MIN_PEAK_SCORE:
        reason = "Correlation too weak to shift timing safely."
    elif prominence < MIN_PROMINENCE:
        reason = "Ambiguous match (multiple competing peaks)."
    elif improvement < MIN_IMPROVEMENT:
        reason = "Improvement over current timing is too small."
    elif overlap_after < overlap_before + 0.03 and not (overlap_after >= 0.50 and improvement >= 0.10):
        reason = "Shifting did not improve vocal-to-lyric coverage."
    else:
        should_apply = True
        reason = f"Detected {delta_ms:+d} ms shift with high confidence."

    return {
        "lyrics_file": lyrics_file.name,
        "lyrics_format": "ttml" if is_ttml else "lrc",
        "vocal_source": vocal_source,
        "current_offset_ms": current_offset_ms,
        "recommended_offset_ms": recommended_offset_ms,
        "delta_ms": delta_ms,
        "confidence": confidence,
        "peak_score": round(peak_score, 3),
        "current_score": round(current_score, 3),
        "improvement": round(improvement, 3),
        "prominence": round(prominence, 3),
        "overlap_ratio_before": round(overlap_before, 3),
        "overlap_ratio_after": round(overlap_after, 3),
        "should_apply": should_apply,
        "reason": reason,
    }


def auto_sync_song_lyrics(
    song_dir: Path,
    *,
    vocal_path: Optional[Path] = None,
    voiced_mask: Optional[np.ndarray] = None,
    times: Optional[np.ndarray] = None,
    apply: bool = True,
    force: bool = False,
    max_search_ms: int = DEFAULT_MAX_SEARCH_MS,
) -> Optional[dict[str, Any]]:
    """
    Estimate and optionally save global lyrics offset_ms.
    When force=False (automatic mode), respects locked lyrics and existing manual offsets.
    """
    lyrics_dir = song_dir / "lyrics"
    if not lyrics_dir.is_dir():
        return None

    result = estimate_lyrics_offset(
        song_dir,
        vocal_path=vocal_path,
        voiced_mask=voiced_mask,
        times=times,
        max_search_ms=max_search_ms,
    )
    if result is None:
        return None

    locked = lyrics_locked(lyrics_dir)
    has_manual_offset = result["current_offset_ms"] != 0
    applied = False
    final_offset_ms = result["current_offset_ms"]

    if apply:
        if force:
            if result["peak_score"] >= 0.18:
                final_offset_ms = save_lyrics_offset_ms(lyrics_dir, result["recommended_offset_ms"])
                applied = True
                result["reason"] = f"Applied {final_offset_ms:+d} ms offset."
            else:
                result["reason"] = "Could not find a reliable vocal-to-lyrics alignment."
        elif result["should_apply"]:
            if locked:
                result["reason"] = "Skipped auto-apply because lyrics are locked."
            elif has_manual_offset:
                result["reason"] = "Skipped auto-apply to preserve existing manual offset."
            else:
                final_offset_ms = save_lyrics_offset_ms(lyrics_dir, result["recommended_offset_ms"])
                applied = True
                logger.info(
                    "[LyricsSync] Auto-aligned '%s' by %+d ms (conf=%.2f, overlap %.0f%% -> %.0f%%)",
                    song_dir.name,
                    final_offset_ms,
                    result["confidence"],
                    result["overlap_ratio_before"] * 100,
                    result["overlap_ratio_after"] * 100,
                )

    result["applied"] = applied
    result["offset_ms"] = final_offset_ms
    result["locked"] = locked
    return result