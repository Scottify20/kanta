"""Thread-safe neural pitch tracking, Mid/Side center focus, TTML-guided rescue, and melody spans."""
from __future__ import annotations

import importlib
import logging
import math
import subprocess
import threading
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any, Optional

import numpy as np

from app.services.paths import ffmpeg_path, subprocess_kwargs

logger = logging.getLogger("uvicorn")

PITCH_SR = 16000
MIN_VOCAL_HZ = 55.0
MAX_VOCAL_HZ = 1100.0
MIN_VOICED_FRAMES = 60
MIN_DUET_PART_VOICED_FRAMES = 20
MIN_VOICED_RUN_MS = 80.0
LEAD_GAP_FILL_MIN_MS = 160.0
GAP_MERGE_SECONDS = 0.35
GAP_CONTEXT_PAD_SECONDS = 0.12
LOUDNESS_GATE_DB_BELOW_PEAK = 28.0
SWIFT_CONFIDENCE_THRESHOLD = 0.72
PYIN_PROBABILITY_THRESHOLD = 0.70

_NOTE_NAMES = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
_IGNORED_TTML_ROLES = {"x-bg", "x-roman", "x-translation"}

_swift_probe_lock = threading.Lock()
_swift_available: Optional[bool] = None
_swift_tls = threading.local()


def _get_swift_f0() -> tuple[Any, Any]:
    """Return a thread-local SwiftF0 detector so parallel CPU workers run lock-free."""
    global _swift_available

    cached = getattr(_swift_tls, "pair", None)
    if cached is not None:
        return cached

    with _swift_probe_lock:
        if _swift_available is False:
            _swift_tls.pair = (None, None)
            return (None, None)
        first_probe = _swift_available is None

    try:
        mod = importlib.import_module("swift_f0")
        cls = getattr(mod, "SwiftF0")
        seg_fn = getattr(mod, "segment_notes", None)
        try:
            detector = cls(spin=False)
        except TypeError:
            detector = cls()
        pair = (detector, seg_fn)
        with _swift_probe_lock:
            if _swift_available is None:
                _swift_available = True
                logger.info("[VocalAnalysis] Using SwiftF0 neural pitch detector")
        _swift_tls.pair = pair
        return pair
    except Exception as exc:
        with _swift_probe_lock:
            if first_probe:
                _swift_available = False
                logger.info(
                    "[VocalAnalysis] swift-f0 unavailable (%s); falling back to librosa.pyin",
                    exc,
                )
        _swift_tls.pair = (None, None)
        return (None, None)


def hz_to_midi(hz: np.ndarray | float) -> Any:
    return 69.0 + 12.0 * np.log2(np.maximum(hz, 1e-6) / 440.0)


def midi_to_hz(midi: float) -> float:
    return float(440.0 * (2.0 ** ((midi - 69.0) / 12.0)))


def midi_to_note_name(midi: float) -> str:
    rounded = int(round(midi))
    octave = (rounded // 12) - 1
    return f"{_NOTE_NAMES[rounded % 12]}{octave}"


def _voice_type(tessitura_midpoint: float) -> str:
    if tessitura_midpoint < 48:
        return "Bass"
    if tessitura_midpoint < 53:
        return "Baritone"
    if tessitura_midpoint < 59:
        return "Tenor"
    if tessitura_midpoint < 64:
        return "Alto"
    if tessitura_midpoint < 69:
        return "Mezzo-Soprano"
    return "Soprano"


def _estimate_vocal_gender_and_formant(median_hz: float) -> tuple[str, float]:
    if median_hz < 175.0:
        return "male", round(max(95.0, min(175.0, median_hz)), 1)
    if median_hz > 215.0:
        return "female", round(max(215.0, min(360.0, median_hz)), 1)
    return "neutral", round(median_hz, 1)


def decode_pcm(audio_path: Path, sample_rate: int, channels: int = 2) -> np.ndarray:
    cmd = [
        ffmpeg_path(),
        "-v",
        "error",
        "-i",
        str(audio_path),
        "-vn",
        "-ac",
        str(channels),
        "-ar",
        str(sample_rate),
        "-f",
        "f32le",
        "pipe:1",
    ]
    proc = subprocess.run(cmd, capture_output=True, check=True, **subprocess_kwargs())
    raw = np.frombuffer(proc.stdout, dtype=np.float32)
    if channels > 1:
        usable = (raw.size // channels) * channels
        return raw[:usable].reshape(-1, channels)
    return raw


def load_stereo_channels(
    audio_path: Path, sample_rate: int
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Return (mid, side, left, right) float32 arrays at sample_rate."""
    try:
        stereo = decode_pcm(audio_path, sample_rate, channels=2)
        if stereo.size == 0:
            empty = np.zeros(0, dtype=np.float32)
            return empty, empty, empty, empty
        left = stereo[:, 0]
        right = stereo[:, 1]
        mid = 0.5 * (left + right)
        side = 0.5 * (left - right)
        return mid, side, left, right
    except Exception:
        import librosa

        mono, _ = librosa.load(audio_path, sr=sample_rate, mono=True)
        mono_f32 = np.asarray(mono, dtype=np.float32)
        zeros = np.zeros_like(mono_f32)
        return mono_f32, zeros, mono_f32, mono_f32


def center_focus_vocal(mid: np.ndarray, side: np.ndarray, sr: int) -> np.ndarray:
    """
    Soft spectral Mid/Side center mask that attenuates wide-panned backing harmonies and stereo
    reverb tails before pitch tracking while keeping centered lead vocals untouched.
    """
    if mid.size < 1024 or side.size != mid.size:
        return mid
    mid_rms = float(np.sqrt(np.mean(np.square(mid, dtype=np.float64))))
    side_rms = float(np.sqrt(np.mean(np.square(side, dtype=np.float64))))
    if mid_rms < 1e-6 or side_rms < (0.14 * mid_rms):
        return mid

    try:
        from scipy import signal as scipy_signal

        nperseg = 1024
        noverlap = 768
        _, _, z_mid = scipy_signal.stft(mid, fs=sr, window="hann", nperseg=nperseg, noverlap=noverlap)
        _, _, z_side = scipy_signal.stft(side, fs=sr, window="hann", nperseg=nperseg, noverlap=noverlap)

        mag_m = np.abs(z_mid)
        mag_s = np.abs(z_side)
        ratio = mag_m / (mag_m + mag_s + 1e-7)
        # Pure center (~0.70+) passes at 1.0; wide stereo/reverb (<=0.44) attenuates cleanly.
        mask = np.clip((ratio - 0.42) / 0.28, 0.14, 1.0).astype(np.float32) ** 1.4
        _, focused = scipy_signal.istft(z_mid * mask, fs=sr, window="hann", nperseg=nperseg, noverlap=noverlap)
        focused_f32 = np.asarray(focused, dtype=np.float32)
        if focused_f32.size >= mid.size:
            return focused_f32[: mid.size]
        out = np.zeros(mid.size, dtype=np.float32)
        out[: focused_f32.size] = focused_f32
        return out
    except Exception:
        return mid


def filter_short_runs(mask: np.ndarray, min_frames: int) -> np.ndarray:
    if min_frames <= 1 or mask.size == 0:
        return mask
    out = np.zeros_like(mask, dtype=bool)
    padded = np.concatenate(([False], mask, [False]))
    changes = np.flatnonzero(padded[1:] != padded[:-1])
    for start, end in zip(changes[0::2], changes[1::2]):
        if (end - start) >= min_frames:
            out[start:end] = True
    return out


def frame_loudness_db(audio: np.ndarray, times: np.ndarray, sr: int, win_ms: float = 40.0) -> np.ndarray:
    if audio.size == 0 or times.size == 0:
        return np.full(times.size, -90.0, dtype=np.float32)
    half = max(16, int(sr * win_ms / 2000.0))
    sq = np.square(audio, dtype=np.float64)
    csum = np.concatenate(([0.0], np.cumsum(sq)))
    centers = np.clip((times * sr).astype(np.int64), 0, audio.size - 1)
    starts = np.clip(centers - half, 0, audio.size)
    ends = np.clip(centers + half, 1, audio.size)
    lengths = np.maximum(1, ends - starts)
    rms = np.sqrt(np.maximum(0.0, (csum[ends] - csum[starts]) / lengths))
    return (20.0 * np.log10(np.maximum(rms, 1e-6))).astype(np.float32)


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
        return parts[0] * 3600 + parts[1] * 60 + parts[2]
    if len(parts) == 2:
        return parts[0] * 60 + parts[1]
    return parts[0] if parts else None


def _load_ttml_root_and_shift(
    song_dir: Path,
    *,
    offset_seconds: Optional[float] = None,
) -> tuple[Optional[ET.Element], float]:
    lyrics_dir = song_dir / "lyrics"
    if not lyrics_dir.is_dir():
        return None, 0.0
    ttml_files = sorted(lyrics_dir.glob("*.ttml"), key=lambda p: p.name.casefold())
    if not ttml_files:
        return None, 0.0

    from app.services.lyrics_sync import OFFSET_SIGN, read_saved_offset_ms

    if offset_seconds is None:
        shift_s = OFFSET_SIGN * (read_saved_offset_ms(lyrics_dir) / 1000.0)
    else:
        shift_s = OFFSET_SIGN * float(offset_seconds)

    try:
        root = ET.fromstring(ttml_files[0].read_text(encoding="utf-8", errors="replace"))
    except (OSError, ET.ParseError):
        return None, 0.0
    return root, shift_s


def extract_ttml_vocal_spans(
    song_dir: Path,
    *,
    offset_seconds: Optional[float] = None,
) -> tuple[Optional[dict[str, list[tuple[float, float]]]], list[tuple[float, float]]]:
    """Parse TTML duet agent and x-bg spans, shifted by saved or freshly synced lyrics offset."""
    root, shift_s = _load_ttml_root_and_shift(song_dir, offset_seconds=offset_seconds)
    if root is None:
        return None, []

    def _shift(b: float, e: float) -> tuple[float, float]:
        sb = max(0.0, b + shift_s)
        se = max(sb + 0.1, e + shift_s)
        return sb, se

    agents: dict[str, str] = {}
    paragraphs: list[tuple[str, float, Optional[float]]] = []
    bg_intervals: list[tuple[float, float]] = []

    for el in root.iter():
        tag = el.tag.rsplit("}", 1)[-1].lower()
        attrs = {k.rsplit("}", 1)[-1].lower(): v for k, v in el.attrib.items()}
        if tag == "agent" and attrs.get("id"):
            agents[attrs["id"]] = attrs.get("type", "").lower()
        elif tag == "p" and attrs.get("begin"):
            begin_s = _parse_ttml_time(attrs.get("begin"))
            end_s = _parse_ttml_time(attrs.get("end"))
            if begin_s is None:
                continue
            if attrs.get("role", "").lower() == "x-bg":
                bg_intervals.append(
                    _shift(begin_s, end_s if end_s and end_s > begin_s else begin_s + 3.0)
                )
            elif attrs.get("agent"):
                paragraphs.append((attrs["agent"], begin_s, end_s))
        elif tag == "span" and attrs.get("role", "").lower() == "x-bg" and attrs.get("begin"):
            begin_s = _parse_ttml_time(attrs.get("begin"))
            end_s = _parse_ttml_time(attrs.get("end"))
            if begin_s is not None:
                bg_intervals.append(
                    _shift(begin_s, end_s if end_s and end_s > begin_s else begin_s + 2.5)
                )

    if not paragraphs:
        return None, bg_intervals

    person_agents = [aid for aid, kind in agents.items() if kind in {"person", "character"}]
    primary_id = person_agents[0] if person_agents else "v1"
    secondary_ids = set(person_agents[1:]) if len(person_agents) > 1 else {"v2", "v3"}

    v1_intervals: list[tuple[float, float]] = []
    v2_intervals: list[tuple[float, float]] = []
    both_intervals: list[tuple[float, float]] = []

    for idx, (agent, begin_s, end_s) in enumerate(paragraphs):
        if end_s is None or end_s <= begin_s:
            next_begin = paragraphs[idx + 1][1] if idx + 1 < len(paragraphs) else begin_s + 4.0
            end_s = max(begin_s + 0.5, min(next_begin, begin_s + 8.0))
        shifted_span = _shift(begin_s, end_s)
        agent_kind = agents.get(agent)
        if agent == "v1000" or agent_kind == "group":
            both_intervals.append(shifted_span)
        elif agent == primary_id:
            v1_intervals.append(shifted_span)
        elif agent in secondary_ids:
            v2_intervals.append(shifted_span)

    duet_dict = (
        {"v1": v1_intervals, "v2": v2_intervals, "both": both_intervals}
        if (v1_intervals and v2_intervals)
        else None
    )
    return duet_dict, bg_intervals


def extract_ttml_melody_spans(
    song_dir: Path,
    *,
    offset_seconds: Optional[float] = None,
) -> tuple[list[tuple[float, float]], list[tuple[float, float]]]:
    """
    Extract non-background TTML lead line spans and word-level spans (skipping x-bg, x-roman,
    and x-translation subtrees) for active lead-window gating, rescue, and word-boundary hints.
    """
    root, shift_s = _load_ttml_root_and_shift(song_dir, offset_seconds=offset_seconds)
    if root is None:
        return [], []

    def _shift(b: float, e: float) -> tuple[float, float]:
        sb = max(0.0, b + shift_s)
        se = max(sb + 0.04, e + shift_s)
        return sb, se

    lead_lines_raw: list[tuple[float, Optional[float]]] = []
    lead_words: list[tuple[float, float]] = []

    def _collect_words(node: ET.Element) -> None:
        for child in node:
            tag = child.tag.rsplit("}", 1)[-1].lower()
            attrs = {k.rsplit("}", 1)[-1].lower(): v for k, v in child.attrib.items()}
            role = attrs.get("role", "").lower()
            if role in _IGNORED_TTML_ROLES:
                continue
            if tag == "span":
                b = _parse_ttml_time(attrs.get("begin"))
                e = _parse_ttml_time(attrs.get("end"))
                has_timed_child_span = any(
                    c.tag.rsplit("}", 1)[-1].lower() == "span"
                    and any(k.rsplit("}", 1)[-1].lower() == "begin" for k in c.attrib)
                    for c in child
                )
                if b is not None and e is not None and e > b and not has_timed_child_span:
                    text = "".join(child.itertext()).strip()
                    if text:
                        lead_words.append(_shift(b, e))
                else:
                    _collect_words(child)
            else:
                _collect_words(child)

    for el in root.iter():
        tag = el.tag.rsplit("}", 1)[-1].lower()
        if tag != "p":
            continue
        attrs = {k.rsplit("}", 1)[-1].lower(): v for k, v in el.attrib.items()}
        if attrs.get("role", "").lower() in _IGNORED_TTML_ROLES:
            continue
        begin_s = _parse_ttml_time(attrs.get("begin"))
        end_s = _parse_ttml_time(attrs.get("end"))
        if begin_s is not None:
            lead_lines_raw.append((begin_s, end_s))
        _collect_words(el)

    lead_lines: list[tuple[float, float]] = []
    for idx, (b, e) in enumerate(lead_lines_raw):
        if e is None or e <= b:
            next_b = lead_lines_raw[idx + 1][0] if idx + 1 < len(lead_lines_raw) else b + 4.0
            e = max(b + 0.5, min(next_b, b + 8.0))
        lead_lines.append(_shift(b, e))

    lead_lines.sort(key=lambda s: (s[0], s[1]))
    lead_words.sort(key=lambda s: (s[0], s[1]))
    return lead_lines, lead_words


def ttml_spans_aligned(
    duet_intervals: Optional[dict[str, list[tuple[float, float]]]],
    bg_intervals: list[tuple[float, float]],
    voiced_mask: np.ndarray,
    times: np.ndarray,
    min_overlap_ratio: float = 0.55,
    *,
    lead_lines: Optional[list[tuple[float, float]]] = None,
) -> bool:
    """
    Sanity-gate TTML spans against tracked voiced audio so badly desynced TTML files do not
    corrupt duet vocal ranges, note part/role tags, or TTML-guided melody rescue.
    """
    if not np.any(voiced_mask) or times.size == 0:
        return False

    all_spans: list[tuple[float, float]] = []
    if lead_lines:
        all_spans.extend(lead_lines)
        all_spans.extend(bg_intervals)
    elif duet_intervals:
        all_spans.extend(bg_intervals)
        for group in duet_intervals.values():
            all_spans.extend(group)

    if all_spans:
        covered = np.zeros(times.size, dtype=bool)
        for s0, s1 in all_spans:
            covered |= (times >= (s0 - 0.35)) & (times <= (s1 + 0.35))
        voiced_count = int(np.sum(voiced_mask))
        matched_count = int(np.sum(voiced_mask & covered))
        return (matched_count / max(1, voiced_count)) >= min_overlap_ratio

    if not bg_intervals:
        return False

    hits = 0
    for s0, s1 in bg_intervals:
        i0 = int(np.searchsorted(times, s0 - 0.35))
        i1 = int(np.searchsorted(times, s1 + 0.35, side="right"))
        if i1 > i0 and np.any(voiced_mask[i0:min(i1, voiced_mask.size)]):
            hits += 1
    return (hits / len(bg_intervals)) >= 0.40


def run_pitch_tracker(
    mid: np.ndarray,
    sr: int,
    *,
    reference_peak_db: Optional[float] = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, Any, Any]:
    if mid.size == 0:
        empty_f = np.zeros(0, dtype=np.float32)
        return empty_f, np.zeros(0, dtype=bool), empty_f, empty_f, None, None

    detector, segment_notes_fn = _get_swift_f0()
    if detector is not None:
        if hasattr(detector, "detect"):
            res = detector.detect(mid, sr, fmin=MIN_VOCAL_HZ, fmax=MAX_VOCAL_HZ)
        else:
            res = detector.detect_from_array(mid, sr)

        pitches_arr = np.asarray(getattr(res, "pitch_hz"), dtype=np.float32)
        times = np.asarray(getattr(res, "timestamps"), dtype=np.float32)
        conf = np.asarray(getattr(res, "confidence"), dtype=np.float32)
        loudness_raw = getattr(res, "loudness_db", None)
        loudness_db = (
            np.asarray(loudness_raw, dtype=np.float32)
            if loudness_raw is not None
            else frame_loudness_db(mid, times, sr)
        )
        base_voiced = (
            (conf >= SWIFT_CONFIDENCE_THRESHOLD)
            & np.isfinite(pitches_arr)
            & (pitches_arr >= MIN_VOCAL_HZ)
            & (pitches_arr <= MAX_VOCAL_HZ)
        )
        raw_swift = res
    else:
        import librosa

        pitches, voiced_flag, voiced_probs = librosa.pyin(
            mid,
            fmin=MIN_VOCAL_HZ,
            fmax=MAX_VOCAL_HZ,
            sr=sr,
            frame_length=2048,
            hop_length=256,
        )
        pitches_arr = np.nan_to_num(np.asarray(pitches, dtype=np.float32), nan=0.0)
        times = librosa.frames_to_time(np.arange(pitches_arr.size), sr=sr, hop_length=256).astype(np.float32)
        loudness_db = frame_loudness_db(mid, times, sr)
        base_voiced = (
            np.asarray(voiced_flag, dtype=bool)
            & (np.asarray(voiced_probs, dtype=np.float32) >= PYIN_PROBABILITY_THRESHOLD)
            & np.isfinite(pitches_arr)
            & (pitches_arr >= MIN_VOCAL_HZ)
            & (pitches_arr <= MAX_VOCAL_HZ)
        )
        raw_swift = None
        segment_notes_fn = None

    if np.any(base_voiced):
        peak_db = (
            reference_peak_db
            if reference_peak_db is not None
            else float(np.percentile(loudness_db[base_voiced], 95))
        )
        voiced_mask = base_voiced & (loudness_db >= (peak_db - LOUDNESS_GATE_DB_BELOW_PEAK))
    else:
        voiced_mask = base_voiced

    hop_ms = float(np.median(np.diff(times)) * 1000.0) if times.size > 1 else 16.0
    min_run_frames = max(2, int(round(MIN_VOICED_RUN_MS / max(hop_ms, 1.0))))
    voiced_mask = filter_short_runs(voiced_mask, min_run_frames)

    return pitches_arr, voiced_mask, times, loudness_db, raw_swift, segment_notes_fn


def fuse_lead_with_fallback_gaps(
    lead_pitches: np.ndarray,
    lead_mask: np.ndarray,
    lead_times: np.ndarray,
    lead_db: np.ndarray,
    fallback_mid: np.ndarray,
    sr: int,
    *,
    lead_line_spans: Optional[list[tuple[float, float]]] = None,
    lead_word_spans: Optional[list[tuple[float, float]]] = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, bool]:
    """
    Fill silent gaps (>= 160 ms) AND missing TTML lead-word windows in lead vocals by running
    pitch tracking ONLY on active fallback vocal windows. When aligned TTML spans are available,
    rescue is gated to active lead-lyric regions so stray backing harmonies are not pulled back in.
    """
    if lead_times.size < 4 or fallback_mid.size < int(sr * 0.2):
        return lead_pitches, lead_mask, lead_db, False

    hop_ms = float(np.median(np.diff(lead_times)) * 1000.0)
    min_gap_frames = max(3, int(round(LEAD_GAP_FILL_MIN_MS / max(hop_ms, 1.0))))
    min_run_frames = max(2, int(round(MIN_VOICED_RUN_MS / max(hop_ms, 1.0))))

    rescue_region = filter_short_runs(~lead_mask, min_gap_frames)

    has_ttml_guide = bool(lead_line_spans or lead_word_spans)
    if has_ttml_guide:
        # Restrict gap rescue to active lead-lyric lines (+/-0.25s) so non-lead ad-libs stay excluded.
        allowed = np.zeros(lead_times.size, dtype=bool)
        for s0, s1 in (lead_line_spans or lead_word_spans or ()):
            i0 = int(np.searchsorted(lead_times, s0 - 0.25))
            i1 = int(np.searchsorted(lead_times, s1 + 0.25, side="right"))
            allowed[i0 : min(i1, lead_times.size)] = True
        rescue_region &= allowed

        # Explicitly mark short swallowed lead words (80-160 ms) with < 35% lead coverage for rescue.
        for w0, w1 in (lead_word_spans or ()):
            if (w1 - w0) < 0.08:
                continue
            i0 = int(np.searchsorted(lead_times, w0 - 0.02))
            i1 = int(np.searchsorted(lead_times, w1 + 0.02, side="right"))
            i1 = min(i1, lead_times.size)
            if i1 - i0 < 3:
                continue
            coverage = float(np.mean(lead_mask[i0:i1]))
            if coverage < 0.35:
                rescue_region[i0:i1] |= ~lead_mask[i0:i1]

    if not np.any(rescue_region):
        return lead_pitches, lead_mask, lead_db, False

    fb_db_full = frame_loudness_db(fallback_mid, lead_times, sr)
    lead_peak_db = float(np.percentile(lead_db[lead_mask], 95)) if np.any(lead_mask) else -20.0
    fb_peak_db = float(np.percentile(fb_db_full, 98)) if fb_db_full.size else -60.0
    ref_peak_db = max(lead_peak_db, fb_peak_db)
    energy_floor = ref_peak_db - LOUDNESS_GATE_DB_BELOW_PEAK - 4.0

    padded = np.concatenate(([False], rescue_region, [False]))
    changes = np.flatnonzero(padded[1:] != padded[:-1])
    active_windows: list[tuple[float, float]] = []
    for g0, g1 in zip(changes[0::2], changes[1::2]):
        if float(np.max(fb_db_full[g0:g1])) < energy_floor:
            continue
        t0 = max(0.0, float(lead_times[g0]) - GAP_CONTEXT_PAD_SECONDS)
        t1 = min(
            fallback_mid.size / sr,
            float(lead_times[min(g1 - 1, lead_times.size - 1)]) + GAP_CONTEXT_PAD_SECONDS,
        )
        if t1 - t0 < 0.14:
            continue
        if active_windows and t0 - active_windows[-1][1] <= GAP_MERGE_SECONDS:
            active_windows[-1] = (active_windows[-1][0], max(active_windows[-1][1], t1))
        else:
            active_windows.append((t0, t1))

    if not active_windows:
        return lead_pitches, lead_mask, lead_db, False

    merged_pitches = lead_pitches.copy()
    merged_mask = lead_mask.copy()
    merged_db = lead_db.copy()
    fill_candidates = np.zeros_like(lead_mask, dtype=bool)
    fill_pitches = np.zeros_like(lead_pitches, dtype=np.float32)
    fill_db = np.full_like(lead_db, -90.0, dtype=np.float32)

    max_dt = (hop_ms / 1000.0) * 1.5
    for w0, w1 in active_windows:
        s0 = max(0, int(round(w0 * sr)))
        s1 = min(fallback_mid.size, int(round(w1 * sr)))
        if s1 - s0 < int(sr * 0.14):
            continue
        sl_pitches, sl_mask, sl_times, sl_db, _, _ = run_pitch_tracker(
            fallback_mid[s0:s1], sr, reference_peak_db=ref_peak_db
        )
        if sl_times.size == 0 or not np.any(sl_mask):
            continue
        abs_times = sl_times + (s0 / sr)
        i_start = int(np.searchsorted(lead_times, w0))
        i_end = int(np.searchsorted(lead_times, w1, side="right"))
        if i_end <= i_start:
            continue

        target_t = lead_times[i_start:i_end]
        idx = np.clip(np.searchsorted(abs_times, target_t), 0, abs_times.size - 1)
        prev_idx = np.maximum(0, idx - 1)
        use_prev = np.abs(abs_times[prev_idx] - target_t) < np.abs(abs_times[idx] - target_t)
        nearest = np.where(use_prev, prev_idx, idx)
        close = np.abs(abs_times[nearest] - target_t) <= max_dt

        valid = rescue_region[i_start:i_end] & close & sl_mask[nearest]
        if np.any(valid):
            fill_candidates[i_start:i_end] |= valid
            fill_pitches[i_start:i_end] = np.where(valid, sl_pitches[nearest], fill_pitches[i_start:i_end])
            fill_db[i_start:i_end] = np.where(valid, sl_db[nearest], fill_db[i_start:i_end])

    fill_mask = filter_short_runs(fill_candidates, min_run_frames)
    if not np.any(fill_mask):
        return lead_pitches, lead_mask, lead_db, False

    merged_pitches[fill_mask] = fill_pitches[fill_mask]
    merged_mask[fill_mask] = True
    merged_db[fill_mask] = fill_db[fill_mask]
    return merged_pitches, merged_mask, merged_db, True


def summarize_pitches(
    voiced_pitches: np.ndarray,
    min_frames: int = MIN_VOICED_FRAMES,
) -> Optional[dict[str, Any]]:
    if voiced_pitches.size < min_frames:
        return None
    midis = hz_to_midi(voiced_pitches)
    min_midi, tess_min_midi, median_midi, tess_max_midi, max_midi = np.percentile(
        midis, [5, 20, 50, 80, 95]
    )
    min_hz = midi_to_hz(float(min_midi))
    max_hz = midi_to_hz(float(max_midi))
    median_hz = midi_to_hz(float(median_midi))
    tess_min_hz = midi_to_hz(float(tess_min_midi))
    tess_max_hz = midi_to_hz(float(tess_max_midi))
    tess_midpoint = (float(tess_min_midi) + float(tess_max_midi)) / 2.0
    gender, formant_base_hz = _estimate_vocal_gender_and_formant(median_hz)

    return {
        "min_hz": round(min_hz, 2),
        "max_hz": round(max_hz, 2),
        "median_hz": round(median_hz, 2),
        "formant_base_hz": formant_base_hz,
        "vocal_gender": gender,
        "min_note": midi_to_note_name(float(min_midi)),
        "max_note": midi_to_note_name(float(max_midi)),
        "tessitura_min_hz": round(tess_min_hz, 2),
        "tessitura_max_hz": round(tess_max_hz, 2),
        "tessitura_min_note": midi_to_note_name(float(tess_min_midi)),
        "tessitura_max_note": midi_to_note_name(float(tess_max_midi)),
        "voice_type": _voice_type(tess_midpoint),
    }


def compute_duet_part_ranges(
    duet_intervals: Optional[dict[str, list[tuple[float, float]]]],
    pitches_arr: np.ndarray,
    voiced_mask: np.ndarray,
    times: np.ndarray,
) -> Optional[dict[str, Optional[dict[str, Any]]]]:
    if not duet_intervals:
        return None
    result: dict[str, Optional[dict[str, Any]]] = {}
    for part in ("v1", "v2"):
        part_mask = np.zeros(times.size, dtype=bool)
        for start_s, end_s in duet_intervals.get(part, []):
            part_mask |= (times >= start_s) & (times <= end_s)
        combined = voiced_mask & part_mask
        result[part] = summarize_pitches(pitches_arr[combined], MIN_DUET_PART_VOICED_FRAMES)
    return result if (result.get("v1") or result.get("v2")) else None


def _fallback_segment_notes(
    pitches_arr: np.ndarray,
    voiced_mask: np.ndarray,
    times: np.ndarray,
    loudness_db: np.ndarray,
    min_note_ms: float = 80.0,
) -> list[tuple[int, int, float, float]]:
    if not np.any(voiced_mask) or times.size < 2:
        return []
    peak_db = float(np.percentile(loudness_db[voiced_mask], 95))
    floor_db = peak_db - LOUDNESS_GATE_DB_BELOW_PEAK
    hop_s = float(np.median(np.diff(times)))

    notes: list[tuple[int, int, float, float]] = []
    cur_start: Optional[float] = None
    cur_midis: list[float] = []
    cur_dbs: list[float] = []

    def _flush(end_t: float) -> None:
        nonlocal cur_start, cur_midis, cur_dbs
        if cur_start is None or not cur_midis:
            cur_start = None
            cur_midis = []
            cur_dbs = []
            return
        dur_ms = (end_t - cur_start) * 1000.0
        if dur_ms >= min_note_ms:
            med_midi = float(np.median(cur_midis))
            mean_db = float(np.mean(cur_dbs))
            energy = max(0.05, min(1.0, (mean_db - floor_db) / max(1.0, peak_db - floor_db)))
            notes.append((
                int(round(cur_start * 1000.0)),
                int(round(end_t * 1000.0)),
                round(med_midi, 2),
                round(energy, 2),
            ))
        cur_start = None
        cur_midis = []
        cur_dbs = []

    for i in range(times.size):
        if not voiced_mask[i]:
            _flush(float(times[i]))
            continue
        midi = float(hz_to_midi(float(pitches_arr[i])))
        if cur_start is None:
            cur_start = float(times[i])
            cur_midis = [midi]
            cur_dbs = [float(loudness_db[i])]
            continue
        anchor = float(np.median(cur_midis[-6:]))
        if abs(midi - anchor) >= 0.85:
            _flush(float(times[i]))
            cur_start = float(times[i])
            cur_midis = [midi]
            cur_dbs = [float(loudness_db[i])]
        else:
            cur_midis.append(midi)
            cur_dbs.append(float(loudness_db[i]))

    _flush(float(times[-1]) + hop_s)
    return notes


def extract_melody_notes(
    pitches_arr: np.ndarray,
    voiced_mask: np.ndarray,
    times: np.ndarray,
    loudness_db: np.ndarray,
    raw_swift: Any,
    segment_notes_fn: Any,
    duet_intervals: Optional[dict[str, list[tuple[float, float]]]],
    bg_intervals: list[tuple[float, float]],
    *,
    fused_with_fallback: bool = False,
) -> list[list[Any]]:
    raw_notes: list[tuple[int, int, float, float]] = []

    if not fused_with_fallback and raw_swift is not None and callable(segment_notes_fn):
        try:
            segmented: Any = segment_notes_fn(raw_swift, pitch_hold_ms=80.0)
            peak_db = float(np.percentile(loudness_db[voiced_mask], 95)) if np.any(voiced_mask) else -10.0
            floor_db = peak_db - LOUDNESS_GATE_DB_BELOW_PEAK
            for note in segmented or ():
                start_s = float(getattr(note, "start", getattr(note, "start_time", 0.0)))
                end_s = float(getattr(note, "end", getattr(note, "end_time", start_s)))
                if (end_s - start_s) * 1000.0 < MIN_VOICED_RUN_MS:
                    continue
                midi_val = getattr(note, "pitch_midi", getattr(note, "midi", None))
                if midi_val is None:
                    pitch_median = getattr(note, "pitch_median", None)
                    midi_val = float(hz_to_midi(float(pitch_median))) if pitch_median else None
                if midi_val is None or not math.isfinite(float(midi_val)):
                    continue
                i0 = int(np.searchsorted(times, start_s))
                i1 = max(i0 + 1, int(np.searchsorted(times, end_s)))
                seg_db = float(np.mean(loudness_db[i0 : min(i1, loudness_db.size)])) if i0 < loudness_db.size else floor_db
                if seg_db < floor_db:
                    continue
                energy = max(0.05, min(1.0, (seg_db - floor_db) / max(1.0, peak_db - floor_db)))
                raw_notes.append((
                    int(round(start_s * 1000.0)),
                    int(round(end_s * 1000.0)),
                    round(float(midi_val), 2),
                    round(energy, 2),
                ))
        except Exception as exc:
            logger.debug("[VocalAnalysis] SwiftF0 segment_notes fallback: %s", exc)
            raw_notes = []

    if not raw_notes:
        raw_notes = _fallback_segment_notes(pitches_arr, voiced_mask, times, loudness_db)

    def _overlaps(a0: float, a1: float, spans: list[tuple[float, float]]) -> bool:
        mid_t = 0.5 * (a0 + a1)
        return any(s0 <= mid_t <= s1 for s0, s1 in spans)

    tagged: list[list[Any]] = []
    for start_ms, end_ms, midi_exact, energy in raw_notes:
        s0 = start_ms / 1000.0
        s1 = end_ms / 1000.0
        role = 1 if (bg_intervals and _overlaps(s0, s1, bg_intervals)) else 0
        part = 0
        if duet_intervals:
            in_both = _overlaps(s0, s1, duet_intervals.get("both") or [])
            in_v1 = _overlaps(s0, s1, duet_intervals.get("v1") or [])
            in_v2 = _overlaps(s0, s1, duet_intervals.get("v2") or [])
            if in_both or (in_v1 and in_v2):
                part = 2
            elif in_v2:
                part = 1
        tagged.append([start_ms, end_ms, midi_exact, energy, part, role])

    return tagged