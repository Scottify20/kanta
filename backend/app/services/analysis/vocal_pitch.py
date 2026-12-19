"""Thread-safe neural pitch tracking, tilt-normalized F1-F3 formant extraction, Mid/Side focus, and TTML rescue."""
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

from app.services.core.paths import ffmpeg_path, subprocess_kwargs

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

FORMANT_SPEC_MIN_HZ = 200.0
FORMANT_SPEC_MAX_HZ = 3800.0
FORMANT_VALID_MIN_HZ = 900.0
FORMANT_VALID_MAX_HZ = 2400.0
FORMANT_MAX_SAMPLED_FRAMES = 360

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
        from app.services.core.hardware import import_torch_safe

        import_torch_safe()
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


def _estimate_vocal_gender_and_formant(
    median_hz: float,
    vocal_formant_hz: Optional[float] = None,
) -> tuple[str, float]:
    """
    Return `(vocal_gender, formant_base_hz)`.
    `formant_base_hz` anchors Signalsmith Stretch's fundamental pitch reference (`~95–360 Hz`),
    while `vocal_gender` blends measured F1–F3 vocal-tract resonance (`~1580 Hz` neutral midpoint)
    with median F0 so high-singing male tenors are not misclassified as female.
    """
    formant_base_hz = round(max(95.0, min(360.0, median_hz)), 1)

    if (
        vocal_formant_hz is not None
        and math.isfinite(vocal_formant_hz)
        and FORMANT_VALID_MIN_HZ <= vocal_formant_hz <= FORMANT_VALID_MAX_HZ
    ):
        p_score = max(-1.0, min(1.0, (median_hz - 195.0) / 45.0))
        f_score = max(-1.0, min(1.0, (vocal_formant_hz - 1580.0) / 145.0))
        combined = 0.40 * p_score + 0.60 * f_score
        if combined < -0.20:
            return "male", formant_base_hz
        if combined > 0.20:
            return "female", formant_base_hz
        return "neutral", formant_base_hz

    if median_hz < 175.0:
        return "male", formant_base_hz
    if median_hz > 220.0:
        return "female", formant_base_hz
    return "neutral", formant_base_hz


def _smooth_envelope(arr: np.ndarray, win: int) -> np.ndarray:
    """Two-pass edge-padded boxcar smoother (triangular low-quefrency lifter)."""
    if win <= 1 or arr.size < 3:
        return arr
    half = win // 2
    kernel = np.full(win, 1.0 / win, dtype=np.float64)
    first = np.convolve(np.pad(arr, (half, half), mode="edge"), kernel, mode="valid")
    return np.convolve(np.pad(first, (half, half), mode="edge"), kernel, mode="valid")


def _find_band_peak_hz(
    env_flat: np.ndarray,
    freqs: np.ndarray,
    f_lo: float,
    f_hi: float,
    *,
    min_freq_hz: float = 0.0,
) -> Optional[float]:
    lo = max(f_lo, min_freq_hz)
    if lo >= f_hi or env_flat.size < 3:
        return None
    i0 = max(1, int(np.searchsorted(freqs, lo)))
    i1 = min(env_flat.size - 1, int(np.searchsorted(freqs, f_hi, side="right")))
    if i1 <= i0:
        return None

    best_idx = -1
    best_val = 0.0
    for i in range(i0, i1):
        v = float(env_flat[i])
        if v > best_val and v >= float(env_flat[i - 1]) and v >= float(env_flat[i + 1]):
            best_val = v
            best_idx = i
    if best_idx < 0:
        return None

    # Parabolic sub-bin refinement for crisp formant center frequency
    y0 = float(env_flat[best_idx - 1])
    y1 = float(env_flat[best_idx])
    y2 = float(env_flat[best_idx + 1])
    denom = y0 - 2.0 * y1 + y2
    offset = 0.5 * (y0 - y2) / denom if abs(denom) > 1e-9 else 0.0
    offset = max(-0.5, min(0.5, offset))
    df = float(freqs[1] - freqs[0]) if freqs.size > 1 else 0.0
    return float(freqs[best_idx]) + offset * df


def estimate_vocal_formant_hz(
    audio: np.ndarray,
    sr: int,
    voiced_mask: np.ndarray,
    times: np.ndarray,
    pitches_arr: np.ndarray,
    *,
    min_frames: int = 12,
) -> Optional[float]:
    """
    Estimate the vocalist's acoustic F1-F3 vocal-tract resonance equivalent in Hz (`~1350-1500 Hz`
    male, `~1640-1820 Hz` female) using pitch-adaptive log-spectrum liftering and linear tilt
    subtraction so studio EQ and microphone brightness do not bias formant matching.
    Matches the browser's live `MicPitchService.getLiveFormantHz()` algorithm 1:1.
    """
    if audio.size < 1024 or times.size == 0 or voiced_mask.size != times.size:
        return None
    voiced_idx = np.flatnonzero(voiced_mask)
    if voiced_idx.size < min_frames:
        return None

    if voiced_idx.size > FORMANT_MAX_SAMPLED_FRAMES:
        stride = max(1, voiced_idx.size // FORMANT_MAX_SAMPLED_FRAMES)
        voiced_idx = voiced_idx[::stride][:FORMANT_MAX_SAMPLED_FRAMES]

    n_fft = 1024 if sr <= 24000 else 2048
    half = n_fft // 2
    hann = np.hanning(n_fft).astype(np.float32)
    full_freqs = np.fft.rfftfreq(n_fft, d=1.0 / sr).astype(np.float64)
    df = float(sr) / float(n_fft)

    b0 = int(np.searchsorted(full_freqs, FORMANT_SPEC_MIN_HZ))
    b1 = min(full_freqs.size, int(np.searchsorted(full_freqs, FORMANT_SPEC_MAX_HZ, side="right")))
    if b1 - b0 < 16:
        return None
    band_freqs = full_freqs[b0:b1]
    low_hum_mask = (band_freqs >= 200.0) & (band_freqs <= 800.0)
    hi_hum_mask = (band_freqs >= 900.0) & (band_freqs <= 3400.0)
    tilt_mask = (band_freqs >= 300.0) & (band_freqs <= 3600.0)
    tilt_x = band_freqs[tilt_mask]
    tilt_x_mean = float(np.mean(tilt_x))
    tilt_x_var = float(np.sum(np.square(tilt_x - tilt_x_mean))) + 1e-9

    estimates: list[float] = []
    for idx in voiced_idx:
        f0 = float(pitches_arr[idx])
        if not math.isfinite(f0) or f0 < MIN_VOCAL_HZ or f0 > MAX_VOCAL_HZ:
            continue
        center = int(round(float(times[idx]) * sr))
        start = center - half
        end = start + n_fft
        if start < 0 or end > audio.size:
            continue

        mag = np.abs(np.fft.rfft(audio[start:end] * hann)).astype(np.float64)
        log_band = np.log(np.maximum(mag[b0:b1], 1e-6))

        # Pitch-adaptive smoothing erases harmonic comb peaks at F0, 2*F0, 3*F0...
        smooth_hz = max(1.35 * f0, 210.0)
        win_bins = max(3, int(round(smooth_hz / df)) | 1)
        env = _smooth_envelope(log_band, win_bins)

        # Reject closed-mouth hums / heavily muffled frames lacking upper formant energy
        if float(np.max(env[hi_hum_mask])) < float(np.max(env[low_hum_mask])) - 2.6:
            continue

        # Subtract linear spectral tilt across 300-3600 Hz to remove studio EQ / mic brightness bias
        ty = env[tilt_mask]
        ty_mean = float(np.mean(ty))
        slope = float(np.sum((tilt_x - tilt_x_mean) * (ty - ty_mean))) / tilt_x_var
        intercept = ty_mean - slope * tilt_x_mean
        env_flat = env - (slope * band_freqs + intercept)

        f1 = _find_band_peak_hz(env_flat, band_freqs, max(280.0, 1.15 * f0), 950.0)
        f2 = _find_band_peak_hz(
            env_flat,
            band_freqs,
            900.0,
            2450.0,
            min_freq_hz=(f1 + 300.0) if f1 is not None else 900.0,
        )
        f3 = _find_band_peak_hz(
            env_flat,
            band_freqs,
            2150.0,
            3600.0,
            min_freq_hz=(f2 + 450.0) if f2 is not None else 2150.0,
        )

        vtl_hz: Optional[float] = None
        if f1 is not None and f2 is not None and f3 is not None:
            vtl_hz = ((f1 * 2.85) ** 0.15) * (f2 ** 0.45) * ((f3 * 0.58) ** 0.40)
        elif f2 is not None and f3 is not None:
            vtl_hz = (f2 ** 0.53) * ((f3 * 0.58) ** 0.47)
        elif f1 is not None and f2 is not None:
            vtl_hz = ((f1 * 2.85) ** 0.25) * (f2 ** 0.75)

        if vtl_hz is not None and FORMANT_VALID_MIN_HZ <= vtl_hz <= FORMANT_VALID_MAX_HZ:
            estimates.append(vtl_hz)

    if len(estimates) < min_frames:
        return None
    return round(float(np.median(estimates)), 1)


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

    from app.services.lyrics.sync import OFFSET_SIGN, read_saved_offset_ms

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
        allowed = np.zeros(lead_times.size, dtype=bool)
        for s0, s1 in (lead_line_spans or lead_word_spans or ()):
            i0 = int(np.searchsorted(lead_times, s0 - 0.25))
            i1 = int(np.searchsorted(lead_times, s1 + 0.25, side="right"))
            allowed[i0 : min(i1, lead_times.size)] = True
        rescue_region &= allowed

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
    *,
    vocal_formant_hz: Optional[float] = None,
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
    gender, formant_base_hz = _estimate_vocal_gender_and_formant(median_hz, vocal_formant_hz)

    summary: dict[str, Any] = {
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
    if vocal_formant_hz is not None:
        summary["vocal_formant_hz"] = round(float(vocal_formant_hz), 1)
    return summary


def compute_duet_part_ranges(
    duet_intervals: Optional[dict[str, list[tuple[float, float]]]],
    pitches_arr: np.ndarray,
    voiced_mask: np.ndarray,
    times: np.ndarray,
    *,
    audio: Optional[np.ndarray] = None,
    sr: int = PITCH_SR,
) -> Optional[dict[str, Optional[dict[str, Any]]]]:
    if not duet_intervals:
        return None
    result: dict[str, Optional[dict[str, Any]]] = {}
    for part in ("v1", "v2"):
        part_mask = np.zeros(times.size, dtype=bool)
        for start_s, end_s in duet_intervals.get(part, []):
            part_mask |= (times >= start_s) & (times <= end_s)
        combined = voiced_mask & part_mask
        part_formant = (
            estimate_vocal_formant_hz(audio, sr, combined, times, pitches_arr, min_frames=8)
            if audio is not None and audio.size > 0
            else None
        )
        result[part] = summarize_pitches(
            pitches_arr[combined],
            MIN_DUET_PART_VOICED_FRAMES,
            vocal_formant_hz=part_formant,
        )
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


# ---------------------------------------------------------------------------
# Phase 1 & 1.5 Pitch Guide DSP Helpers (pure numpy, 50 Hz / 20 ms grid)
# ---------------------------------------------------------------------------

GUIDE_HOP_MS = 20
HARMONY_JUMP_SEMITONES = 7.0
HARMONY_MAX_SPAN_MS = 120.0
OCTAVE_FOLD_COST = 4.0
VIBRATO_MIN_HZ = 4.5
VIBRATO_MAX_HZ = 7.5
VIBRATO_MIN_CENTS = 25.0
LYRIC_GATE_PRE_MS = 750
LYRIC_GATE_POST_MS = 1000

STEREO_CORR_MIN = 0.35
STEREO_MID_ENERGY_RATIO = 0.70
LEAD_YIELD_MIN_COVERAGE = 0.40
BACKING_DOMINANCE_MAX_RATIO = 0.65
STEM_SPLIT_CLEAN_MIN_COVERAGE = 0.85
STEM_SPLIT_CLEAN_MAX_BACKING_DOM = 0.30
STEM_SPLIT_PARTIAL_RECOVERY_RATIO = 0.12
DUAL_STEM_DROPOUT_DB = 12.0
LEAD_STRONG_CONF = 0.72
FUSED_RECOVERY_CONF_LYRIC = 0.72
FUSED_RECOVERY_CONF_OUTSIDE = 0.80
MIN_RECOVERY_RUN_MS = 80.0


def phase_safe_stereo_to_mono(
    left: np.ndarray,
    right: np.ndarray,
    sr: int = PITCH_SR,
    win_ms: float = 64.0,
) -> np.ndarray:
    """
    Convert stereo audio to mono without phase cancellation from wide, Haas-delayed,
    hard-panned, or anti-phase vocals using polarity-safe 50% Hann overlap-add.
    """
    l_arr = np.asarray(left, dtype=np.float32)
    r_arr = np.asarray(right, dtype=np.float32)
    n = max(int(l_arr.size), int(r_arr.size))
    if n == 0:
        return np.zeros(0, dtype=np.float32)
    if l_arr.size < n:
        l_arr = np.pad(l_arr, (0, n - l_arr.size))
    if r_arr.size < n:
        r_arr = np.pad(r_arr, (0, n - r_arr.size))

    win_len = max(64, int(round(sr * win_ms / 1000.0))) & ~1
    if n < win_len:
        wm = 0.5 * (l_arr + r_arr)
        e_l = float(np.dot(l_arr, l_arr))
        e_r = float(np.dot(r_arr, r_arr))
        e_m = float(np.dot(wm, wm))
        e_max = max(e_l, e_r)
        corr = float(np.dot(l_arr, r_arr)) / (math.sqrt(e_l * e_r) + 1e-12) if (e_l > 0.0 and e_r > 0.0) else 0.0
        if e_max <= 1e-12 or (corr >= STEREO_CORR_MIN and e_m >= STEREO_MID_ENERGY_RATIO * e_max):
            return wm.astype(np.float32)
        return (l_arr if e_l >= e_r else r_arr).astype(np.float32)

    hop = win_len // 2
    hann = (0.5 - 0.5 * np.cos(2.0 * np.pi * np.arange(win_len, dtype=np.float64) / win_len)).astype(np.float32)

    # Pad tail so the final window covers the end cleanly, plus one hop for symmetric boundary weights.
    pad_len = hop - (n % hop) if (n % hop) != 0 else 0
    total_len = n + pad_len + hop
    l_pad = np.pad(l_arr, (0, total_len - n))
    r_pad = np.pad(r_arr, (0, total_len - n))

    out = np.zeros(total_len, dtype=np.float32)
    w_sum = np.zeros(total_len, dtype=np.float32)

    last_side = "L"
    prev_choice: Optional[str] = None
    polarity = 1.0

    for s in range(0, total_len - win_len + 1, hop):
        e = s + win_len
        wl = l_pad[s:e]
        wr = r_pad[s:e]
        wm = 0.5 * (wl + wr)
        e_l = float(np.dot(wl, wl))
        e_r = float(np.dot(wr, wr))
        e_m = float(np.dot(wm, wm))
        e_max = max(e_l, e_r)
        corr = float(np.dot(wl, wr)) / (math.sqrt(e_l * e_r) + 1e-12) if (e_l > 0.0 and e_r > 0.0) else 0.0

        if e_max <= 1e-12 or (corr >= STEREO_CORR_MIN and e_m >= STEREO_MID_ENERGY_RATIO * e_max):
            choice = "M"
            seg = wm
        else:
            if last_side == "L":
                if e_r > 1.5 * e_l:
                    last_side = "R"
            else:
                if e_l > 1.5 * e_r:
                    last_side = "L"
            choice = last_side
            seg = wl if choice == "L" else wr

        if prev_choice is not None and choice != prev_choice:
            cand = seg[:hop] * polarity
            if float(np.dot(out[s : s + hop], cand)) < 0.0:
                polarity = -polarity
        prev_choice = choice

        out[s:e] += (seg * polarity) * hann
        w_sum[s:e] += hann

    # Normalize safely; first/last hop taper is avoided by guarding with epsilon.
    return (out[:n] / np.maximum(w_sum[:n], 1e-6)).astype(np.float32)


def prepare_combined_vocal_mono(
    left: np.ndarray,
    right: np.ndarray,
    sr: int = PITCH_SR,
) -> np.ndarray:
    """
    Prepare a 2-stem (Vocals) stereo array for F0 extraction: use phase-safe conversion
    on severely wide/anti-phase mixes, and center-focusing on normal stereo mixes.
    """
    l_arr = np.asarray(left, dtype=np.float32)
    r_arr = np.asarray(right, dtype=np.float32)
    n = max(int(l_arr.size), int(r_arr.size))
    if n == 0:
        return np.zeros(0, dtype=np.float32)
    if l_arr.size < n:
        l_arr = np.pad(l_arr, (0, n - l_arr.size))
    if r_arr.size < n:
        r_arr = np.pad(r_arr, (0, n - r_arr.size))

    mid = 0.5 * (l_arr + r_arr)
    side = 0.5 * (l_arr - r_arr)
    mid_rms = float(np.sqrt(np.mean(np.square(mid, dtype=np.float64))))
    left_rms = float(np.sqrt(np.mean(np.square(l_arr, dtype=np.float64))))
    right_rms = float(np.sqrt(np.mean(np.square(r_arr, dtype=np.float64))))
    max_lr = max(left_rms, right_rms)
    if max_lr > 1e-6 and mid_rms < 0.45 * max_lr:
        return phase_safe_stereo_to_mono(l_arr, r_arr, sr)
    return center_focus_vocal(mid, side, sr)


def fuse_stereo_stems(
    lead_left: np.ndarray,
    lead_right: np.ndarray,
    backing_left: np.ndarray,
    backing_right: np.ndarray,
) -> tuple[np.ndarray, np.ndarray]:
    """Sum (Lead Vocals) and (Backing Vocals) stereo stems with zero-padding to equal length."""
    ll = np.asarray(lead_left, dtype=np.float32)
    lr = np.asarray(lead_right, dtype=np.float32)
    bl = np.asarray(backing_left, dtype=np.float32)
    br = np.asarray(backing_right, dtype=np.float32)
    n = max(int(ll.size), int(lr.size), int(bl.size), int(br.size))
    if n == 0:
        empty = np.zeros(0, dtype=np.float32)
        return empty, empty
    if ll.size < n:
        ll = np.pad(ll, (0, n - ll.size))
    if lr.size < n:
        lr = np.pad(lr, (0, n - lr.size))
    if bl.size < n:
        bl = np.pad(bl, (0, n - bl.size))
    if br.size < n:
        br = np.pad(br, (0, n - br.size))
    return (ll + bl).astype(np.float32), (lr + br).astype(np.float32)


def estimate_harmonic_periodicity(
    audio: np.ndarray,
    sr: int,
    times_s: np.ndarray,
    pitches_hz: np.ndarray,
    voiced: np.ndarray,
) -> np.ndarray:
    """
    Estimate per-frame harmonic periodicity [0, 1] using normalized autocorrelation at
    lag round(sr / f0) (taking max over L-1, L, L+1 to avoid high-f0 quantization loss).
    """
    a = np.asarray(audio, dtype=np.float32)
    t = np.asarray(times_s, dtype=np.float64)
    hz = np.asarray(pitches_hz, dtype=np.float32)
    v = np.asarray(voiced, dtype=bool)
    out = np.zeros(t.size, dtype=np.float32)
    if a.size < 8 or t.size == 0 or hz.size != t.size or v.size != t.size:
        return out

    base_win = max(64, int(round(sr * 0.030)))
    n_audio = int(a.size)
    for i in np.flatnonzero(v):
        f0 = float(hz[i])
        if not math.isfinite(f0) or f0 < MIN_VOCAL_HZ or f0 > MAX_VOCAL_HZ:
            continue
        lag = max(2, int(round(sr / f0)))
        win = max(lag, base_win)
        center = int(round(float(t[i]) * sr))
        best = 0.0
        for cand_lag in (max(2, lag - 1), lag, lag + 1):
            start = center - (win + cand_lag) // 2
            end = start + win + cand_lag
            if start < 0:
                start = 0
                end = min(n_audio, win + cand_lag)
            elif end > n_audio:
                end = n_audio
                start = max(0, end - (win + cand_lag))
            usable_win = end - start - cand_lag
            if usable_win < 8:
                continue
            x0 = a[start : start + usable_win].astype(np.float64)
            x1 = a[start + cand_lag : start + cand_lag + usable_win].astype(np.float64)
            x0 = x0 - float(np.mean(x0))
            x1 = x1 - float(np.mean(x1))
            denom = math.sqrt(float(np.dot(x0, x0)) * float(np.dot(x1, x1))) + 1e-12
            val = float(np.dot(x0, x1)) / denom
            if val > best:
                best = val
        out[i] = float(max(0.0, min(1.0, best)))
    return out


def compute_lead_dominance(
    lead_db: np.ndarray,
    backing_db: np.ndarray,
) -> np.ndarray:
    """Map (lead_db - backing_db) from [-12, +12] dB linearly to dominance score [0.35, 1.0]."""
    diff_db = np.asarray(lead_db, dtype=np.float32) - np.asarray(backing_db, dtype=np.float32)
    return np.clip(0.675 + 0.325 * (diff_db / 12.0), 0.35, 1.0).astype(np.float32)


def compute_stereo_center_dominance(
    mid: np.ndarray,
    side: np.ndarray,
    times_s: np.ndarray,
    sr: int,
) -> np.ndarray:
    """Estimate center-vs-side vocal dominance [0.40, 0.90] for 2-stem (Vocals) tracks."""
    t = np.asarray(times_s, dtype=np.float64)
    s = np.asarray(side, dtype=np.float32)
    if t.size == 0:
        return np.zeros(0, dtype=np.float32)
    if s.size == 0 or float(np.max(np.abs(s))) < 1e-6:
        return np.full(t.size, 0.85, dtype=np.float32)
    m_db = frame_loudness_db(np.asarray(mid, dtype=np.float32), t, sr)
    s_db = frame_loudness_db(s, t, sr)
    m_lin = np.power(10.0, m_db / 20.0, dtype=np.float32)
    s_lin = np.power(10.0, s_db / 20.0, dtype=np.float32)
    ratio = m_lin / (m_lin + s_lin + 1e-6)
    return (0.40 + 0.50 * np.clip(ratio, 0.0, 1.0)).astype(np.float32)


def _build_aligned_lyric_mask(
    t_ms: np.ndarray,
    active_voiced: np.ndarray,
    lyric_spans_ms: Optional[list[tuple[int, int]]],
    pre_ms: int = 250,
    post_ms: int = 250,
    min_overlap: float = 0.45,
) -> tuple[np.ndarray, bool]:
    """Build a boolean mask of frames inside padded lyric spans if aligned to voiced audio."""
    t = np.asarray(t_ms, dtype=np.int64)
    act = np.asarray(active_voiced, dtype=bool)
    mask = np.zeros(t.size, dtype=bool)
    if not lyric_spans_ms or t.size == 0 or not np.any(act):
        return mask, False
    for raw_s, raw_e in lyric_spans_ms:
        s0 = int(raw_s) - int(pre_ms)
        s1 = int(raw_e) + int(post_ms)
        i0 = int(np.searchsorted(t, s0, side="left"))
        i1 = int(np.searchsorted(t, s1, side="right"))
        if i1 > i0:
            mask[i0:i1] = True
    total = int(np.sum(act))
    if total == 0 or (int(np.sum(act & mask)) / total) < min_overlap:
        return np.zeros(t.size, dtype=bool), False
    return mask, True


def classify_stem_split_health(
    lead_coverage: float,
    backing_dominance: float,
    *,
    reliable: bool,
    recovered_ratio: float = 0.0,
) -> str:
    """Classify 3-stem vocal split health into 'clean', 'partial_dropouts', or 'inverted_or_wide'."""
    if not reliable:
        return "inverted_or_wide"
    if (
        lead_coverage < STEM_SPLIT_CLEAN_MIN_COVERAGE
        or backing_dominance > STEM_SPLIT_CLEAN_MAX_BACKING_DOM
        or recovered_ratio >= STEM_SPLIT_PARTIAL_RECOVERY_RATIO
    ):
        return "partial_dropouts"
    return "clean"


def audit_lead_vocal_yield(
    t_ms: np.ndarray,
    lead_voiced: np.ndarray,
    fused_voiced: np.ndarray,
    lead_db: np.ndarray,
    backing_db: np.ndarray,
    fused_db: np.ndarray,
    *,
    lyric_spans_ms: Optional[list[tuple[int, int]]] = None,
) -> dict[str, Any]:
    """
    Whole-song lead-yield audit for 3-stem tracks. Flags lead/backing split as unreliable
    when (Lead Vocals) covers <40% of active voiced spans OR (Backing Vocals) dominates RMS
    on >65% of active voiced frames (weighted toward aligned lyric windows when available).
    """
    lv = np.asarray(lead_voiced, dtype=bool)
    fv = np.asarray(fused_voiced, dtype=bool)
    ldb = np.asarray(lead_db, dtype=np.float32)
    bdb = np.asarray(backing_db, dtype=np.float32)
    fdb = np.asarray(fused_db, dtype=np.float32)

    active_voiced = lv | fv
    if not np.any(active_voiced):
        return {
            "reliable": True,
            "lead_coverage": 0.0,
            "backing_dominance": 0.0,
            "lyric_weighted": False,
            "stem_split_health": "clean",
        }

    in_lyric, lyric_weighted = _build_aligned_lyric_mask(t_ms, active_voiced, lyric_spans_ms)
    if lyric_weighted:
        weights = np.where(in_lyric, 1.0, 0.25).astype(np.float64)
    else:
        weights = np.ones(active_voiced.size, dtype=np.float64)

    effective_lead = lv & (ldb >= (fdb - DUAL_STEM_DROPOUT_DB))
    total_w = float(np.sum(weights[active_voiced]))
    lead_coverage = float(np.sum(weights[active_voiced & effective_lead])) / max(total_w, 1e-9)
    backing_dominates = bdb > ldb
    backing_dominance = float(np.sum(weights[active_voiced & backing_dominates])) / max(total_w, 1e-9)
    reliable = (lead_coverage >= LEAD_YIELD_MIN_COVERAGE) and (backing_dominance <= BACKING_DOMINANCE_MAX_RATIO)
    health = classify_stem_split_health(
        lead_coverage,
        backing_dominance,
        reliable=bool(reliable),
    )
    return {
        "reliable": bool(reliable),
        "lead_coverage": round(lead_coverage, 4),
        "backing_dominance": round(backing_dominance, 4),
        "lyric_weighted": bool(lyric_weighted),
        "stem_split_health": health,
    }


def arbitrate_dual_stem_tracks(
    t_ms: np.ndarray,
    lead_grid: dict[str, np.ndarray],
    fused_grid: dict[str, np.ndarray],
    *,
    lyric_spans_ms: Optional[list[tuple[int, int]]] = None,
    hop_ms: int = GUIDE_HOP_MS,
) -> dict[str, Any]:
    """
    Frame-level dual-stem arbitration on normal 3-stem tracks: prefer (Lead Vocals) when
    strongly voiced and within 12 dB of fused / local vocal median, and recover dropouts
    from the phase-safe fused vocal when Lead drops out or loses voicing.
    """
    t = np.asarray(t_ms, dtype=np.int64)
    n = int(t.size)
    lead_midi = np.asarray(lead_grid["midi"], dtype=np.float32)
    lead_voiced = np.asarray(lead_grid["voiced"], dtype=bool)
    lead_conf = np.asarray(lead_grid["conf"], dtype=np.float32)
    lead_db = np.asarray(lead_grid["db"], dtype=np.float32)
    lead_per = np.asarray(lead_grid.get("periodicity", np.zeros(n, dtype=np.float32)), dtype=np.float32)

    fused_midi = np.asarray(fused_grid["midi"], dtype=np.float32)
    fused_voiced = np.asarray(fused_grid["voiced"], dtype=bool)
    fused_conf = np.asarray(fused_grid["conf"], dtype=np.float32)
    fused_db = np.asarray(fused_grid["db"], dtype=np.float32)
    fused_per = np.asarray(fused_grid.get("periodicity", np.zeros(n, dtype=np.float32)), dtype=np.float32)

    active_voiced = lead_voiced | fused_voiced
    vocal_env_db = np.maximum(lead_db, fused_db)
    global_med_db = float(np.median(vocal_env_db[active_voiced])) if np.any(active_voiced) else -20.0

    # Rolling local median over +/- 4.0 s computed at coarse anchors and linearly interpolated.
    step_ms = max(1, int(hop_ms))
    half_w = max(1, int(round(4000.0 / step_ms)))
    if n == 0:
        local_med_db = np.zeros(0, dtype=np.float32)
    elif n <= 25:
        local_med_db = np.full(n, global_med_db, dtype=np.float32)
    else:
        anchors = list(range(0, n, 25))
        if anchors[-1] != n - 1:
            anchors.append(n - 1)
        anchor_vals = np.empty(len(anchors), dtype=np.float32)
        for k, idx in enumerate(anchors):
            lo = max(0, idx - half_w)
            hi = min(n, idx + half_w + 1)
            win_act = active_voiced[lo:hi]
            if int(np.sum(win_act)) >= 10:
                anchor_vals[k] = float(np.median(vocal_env_db[lo:hi][win_act]))
            else:
                anchor_vals[k] = global_med_db
        local_med_db = np.interp(
            np.arange(n, dtype=np.float64),
            np.asarray(anchors, dtype=np.float64),
            anchor_vals.astype(np.float64),
        ).astype(np.float32)

    in_lyric, lyric_aligned = _build_aligned_lyric_mask(t, active_voiced, lyric_spans_ms)

    lead_strong = lead_voiced & np.isfinite(lead_midi) & (lead_conf >= LEAD_STRONG_CONF)
    lead_within_db = (lead_db >= (fused_db - DUAL_STEM_DROPOUT_DB)) & (
        lead_db >= (local_med_db - DUAL_STEM_DROPOUT_DB)
    )
    prefer_lead = lead_strong & lead_within_db

    fused_valid = fused_voiced & np.isfinite(fused_midi)
    if lyric_aligned:
        fused_strong_in = fused_valid & in_lyric & (fused_conf >= FUSED_RECOVERY_CONF_LYRIC)
        fused_strong_out = (
            fused_valid
            & (~in_lyric)
            & (fused_conf >= FUSED_RECOVERY_CONF_OUTSIDE)
            & (fused_db >= (local_med_db - 18.0))
        )
        fused_strong = fused_strong_in | fused_strong_out
    else:
        fused_strong = (
            fused_valid
            & (fused_conf >= 0.75)
            & (fused_db >= (local_med_db - 20.0))
        )

    recover_from_fused = (~prefer_lead) & fused_strong

    # Suppress ultra-short isolated fused recovery blips not adjacent to any voiced Lead frame.
    min_rec_frames = max(1, int(round(MIN_RECOVERY_RUN_MS / step_ms)))
    if min_rec_frames > 1 and np.any(recover_from_fused):
        for r0, r1 in _contiguous_runs(recover_from_fused):
            if (r1 - r0) < min_rec_frames:
                adj_left = r0 > 0 and bool(prefer_lead[r0 - 1] or lead_voiced[r0 - 1])
                adj_right = r1 < n and bool(prefer_lead[r1] or lead_voiced[r1])
                if not (adj_left or adj_right):
                    recover_from_fused[r0:r1] = False

    keep_soft_lead = (~prefer_lead) & (~recover_from_fused) & lead_voiced & np.isfinite(lead_midi)

    midi_out = np.full(n, np.nan, dtype=np.float32)
    voiced_out = np.zeros(n, dtype=bool)
    conf_out = np.maximum(lead_conf, fused_conf).astype(np.float32)
    db_out = np.maximum(lead_db, fused_db).astype(np.float32)
    per_out = np.zeros(n, dtype=np.float32)

    lead_take = prefer_lead | keep_soft_lead
    if np.any(lead_take):
        midi_out[lead_take] = lead_midi[lead_take]
        voiced_out[lead_take] = True
        conf_out[lead_take] = lead_conf[lead_take]
        db_out[lead_take] = lead_db[lead_take]
        per_out[lead_take] = lead_per[lead_take]

    if np.any(recover_from_fused):
        midi_out[recover_from_fused] = fused_midi[recover_from_fused]
        voiced_out[recover_from_fused] = True
        conf_out[recover_from_fused] = fused_conf[recover_from_fused]
        db_out[recover_from_fused] = fused_db[recover_from_fused]
        per_out[recover_from_fused] = fused_per[recover_from_fused]

    return {
        "midi": midi_out,
        "voiced": voiced_out,
        "conf": conf_out,
        "db": db_out,
        "periodicity": per_out,
        "recovered_mask": recover_from_fused,
        "recovered_frames": int(np.sum(recover_from_fused)),
    }


def _contiguous_runs(mask: np.ndarray) -> list[tuple[int, int]]:
    """Return half-open (start, end) index pairs for contiguous True runs."""
    arr = np.asarray(mask, dtype=bool)
    if arr.size == 0 or not np.any(arr):
        return []
    padded = np.empty(arr.size + 2, dtype=np.int8)
    padded[0] = 0
    padded[1:-1] = arr.view(np.int8)
    padded[-1] = 0
    diffs = np.diff(padded)
    starts = np.flatnonzero(diffs == 1)
    ends = np.flatnonzero(diffs == -1)
    return [(int(s), int(e)) for s, e in zip(starts, ends)]


def resample_pitch_track(
    times_s: np.ndarray,
    pitches_hz: np.ndarray,
    voiced: np.ndarray,
    conf: np.ndarray,
    loudness_db: np.ndarray,
    hop_ms: int = GUIDE_HOP_MS,
    *,
    target_t_ms: Optional[np.ndarray] = None,
    periodicity: Optional[np.ndarray] = None,
    dominance: Optional[np.ndarray] = None,
) -> dict[str, np.ndarray]:
    """Resample an arbitrary-hop F0 track onto a uniform hop_ms grid via nearest neighbor."""
    times = np.asarray(times_s, dtype=np.float64)
    hz = np.asarray(pitches_hz, dtype=np.float32)
    vmask = np.asarray(voiced, dtype=bool)
    carr = np.asarray(conf, dtype=np.float32)
    darr = np.asarray(loudness_db, dtype=np.float32)
    per_arr = np.asarray(periodicity, dtype=np.float32) if periodicity is not None else None
    dom_arr = np.asarray(dominance, dtype=np.float32) if dominance is not None else None

    if times.size == 0 or hz.size == 0:
        if target_t_ms is not None:
            t_empty = np.asarray(target_t_ms, dtype=np.int64)
            n_empty = int(t_empty.size)
            res: dict[str, np.ndarray] = {
                "t_ms": t_empty,
                "midi": np.full(n_empty, np.nan, dtype=np.float32),
                "voiced": np.zeros(n_empty, dtype=bool),
                "conf": np.zeros(n_empty, dtype=np.float32),
                "db": np.full(n_empty, -120.0, dtype=np.float32),
            }
            if per_arr is not None:
                res["periodicity"] = np.zeros(n_empty, dtype=np.float32)
            if dom_arr is not None:
                res["dominance"] = np.ones(n_empty, dtype=np.float32)
            return res
        return {
            "t_ms": np.zeros(0, dtype=np.int64),
            "midi": np.zeros(0, dtype=np.float32),
            "voiced": np.zeros(0, dtype=bool),
            "conf": np.zeros(0, dtype=np.float32),
            "db": np.zeros(0, dtype=np.float32),
        }

    if target_t_ms is not None:
        t_ms = np.asarray(target_t_ms, dtype=np.int64)
        n_grid = int(t_ms.size)
    else:
        step_ms = max(1, int(hop_ms))
        duration_ms = max(0.0, float(times[-1]) * 1000.0)
        n_grid = int(math.floor(duration_ms / step_ms)) + 1
        t_ms = np.arange(n_grid, dtype=np.int64) * step_ms
    t_grid_s = t_ms.astype(np.float64) / 1000.0

    idx_hi = np.searchsorted(times, t_grid_s, side="left")
    idx_hi = np.clip(idx_hi, 0, times.size - 1)
    idx_lo = np.clip(idx_hi - 1, 0, times.size - 1)
    use_lo = np.abs(t_grid_s - times[idx_lo]) <= np.abs(times[idx_hi] - t_grid_s)
    nearest = np.where(use_lo, idx_lo, idx_hi)

    hz_out = hz[nearest]
    v_out = vmask[nearest] & np.isfinite(hz_out) & (hz_out > 0.0)
    conf_out = np.nan_to_num(carr[nearest], nan=0.0).astype(np.float32)
    db_out = np.nan_to_num(darr[nearest], nan=-120.0).astype(np.float32)
    midi_out = np.full(n_grid, np.nan, dtype=np.float32)
    if np.any(v_out):
        midi_out[v_out] = np.asarray(hz_to_midi(hz_out[v_out]), dtype=np.float32)

    result: dict[str, np.ndarray] = {
        "t_ms": t_ms,
        "midi": midi_out,
        "voiced": v_out,
        "conf": conf_out,
        "db": db_out,
    }
    if per_arr is not None:
        result["periodicity"] = np.nan_to_num(per_arr[nearest], nan=0.0).astype(np.float32)
    if dom_arr is not None:
        result["dominance"] = np.nan_to_num(dom_arr[nearest], nan=1.0).astype(np.float32)
    return result


def scrub_harmony_jumps(
    midi: np.ndarray,
    voiced: np.ndarray,
    hop_ms: int = GUIDE_HOP_MS,
    jump_semitones: float = HARMONY_JUMP_SEMITONES,
    max_span_ms: float = HARMONY_MAX_SPAN_MS,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """
    Smooth short harmony/octave jumps inside contiguous voiced runs.

    Pass A: 3-state Viterbi octave DP with offsets {0, -12, +12}.
    Pass B: Interpolate short interior excursions (>jump_semitones, <max_span_ms)
            and unvoice short edge excursions (<max_span_ms).

    Returns (midi_out, voiced_out, soft_mask).
    """
    midi_out = np.asarray(midi, dtype=np.float32).copy()
    voiced_out = np.asarray(voiced, dtype=bool).copy()
    soft_mask = np.zeros(midi_out.size, dtype=bool)

    if midi_out.size == 0 or not np.any(voiced_out):
        return midi_out, voiced_out, soft_mask

    step_ms = float(max(1, hop_ms))
    # State 0 is ordered first so ties keep the unshifted pitch.
    offsets = np.array([0.0, -12.0, 12.0], dtype=np.float64)
    emis = np.array([0.0, OCTAVE_FOLD_COST, OCTAVE_FOLD_COST], dtype=np.float64)

    for r0, r1 in _contiguous_runs(voiced_out):
        run = midi_out[r0:r1].astype(np.float64)
        length = run.size
        if length < 2 or not np.all(np.isfinite(run)):
            continue

        # Pass A: Viterbi octave folding DP.
        vals = run[:, None] + offsets[None, :]  # (L, 3)
        dp = np.empty((length, 3), dtype=np.float64)
        back = np.zeros((length, 3), dtype=np.int8)
        dp[0] = emis
        for i in range(1, length):
            trans = np.abs(vals[i][None, :] - vals[i - 1][:, None])  # (prev, curr)
            scores = dp[i - 1][:, None] + trans
            best_prev = np.argmin(scores, axis=0)
            back[i] = best_prev.astype(np.int8)
            dp[i] = scores[best_prev, np.arange(3)] + emis

        states = np.empty(length, dtype=np.int8)
        states[-1] = int(np.argmin(dp[-1]))
        for i in range(length - 2, -1, -1):
            states[i] = back[i + 1, states[i + 1]]

        folded = states != 0
        if np.any(folded):
            run = run + offsets[states]
            soft_mask[r0:r1][folded] = True

        # Pass B: Short edge and interior excursion scrubbing.
        keep = np.ones(length, dtype=bool)
        max_frames = max(1, int(math.ceil(max_span_ms / step_ms)))

        # Leading edge excursion shorter than max_span_ms.
        for j in range(1, min(length, max_frames)):
            if abs(run[j] - run[j - 1]) > jump_semitones:
                tail_end = min(length, j + max_frames)
                if abs(float(np.median(run[:j])) - float(np.median(run[j:tail_end]))) > jump_semitones:
                    keep[:j] = False
                break

        # Interior and trailing excursions.
        t = 1
        while t < length:
            if not keep[t - 1] or not keep[t]:
                t += 1
                continue
            if abs(run[t] - run[t - 1]) > jump_semitones:
                anchor = float(run[t - 1])
                u = -1
                for k in range(t + 1, length):
                    if abs(run[k] - anchor) <= jump_semitones:
                        u = k
                        break
                if u != -1:
                    span_ms = (u - t) * step_ms
                    if span_ms < max_span_ms:
                        run[t:u] = np.linspace(anchor, float(run[u]), u - t + 2)[1:-1]
                        soft_mask[r0 + t : r0 + u] = True
                        t = u + 1
                    else:
                        t = u
                else:
                    span_ms = (length - t) * step_ms
                    if span_ms < max_span_ms:
                        keep[t:length] = False
                    break
            else:
                t += 1

        midi_out[r0:r1] = run.astype(np.float32)
        if not np.all(keep):
            dropped = ~keep
            voiced_out[r0:r1][dropped] = False
            midi_out[r0:r1][dropped] = np.nan
            soft_mask[r0:r1][dropped] = False

    return midi_out, voiced_out, soft_mask


def gate_frames_by_lyric_spans(
    t_ms: np.ndarray,
    voiced: np.ndarray,
    spans_ms: list[tuple[int, int]],
    pre_ms: int = LYRIC_GATE_PRE_MS,
    post_ms: int = LYRIC_GATE_POST_MS,
) -> tuple[np.ndarray, bool]:
    """
    Gate voiced frames outside padded synced lyric spans.

    Returns (voiced_out, applied). Skips gating if fewer than 3 spans exist or
    if fewer than 60% of voiced frames fall inside the padded spans.
    """
    t = np.asarray(t_ms, dtype=np.int64)
    v = np.asarray(voiced, dtype=bool)
    if len(spans_ms) < 3 or t.size == 0 or not np.any(v):
        return v.copy(), False

    in_span = np.zeros(t.size, dtype=bool)
    for raw_s, raw_e in spans_ms:
        s0 = int(raw_s) - int(pre_ms)
        s1 = int(raw_e) + int(post_ms)
        i0 = int(np.searchsorted(t, s0, side="left"))
        i1 = int(np.searchsorted(t, s1, side="right"))
        if i1 > i0:
            in_span[i0:i1] = True

    total_voiced = int(np.sum(v))
    covered = int(np.sum(v & in_span))
    if total_voiced == 0 or (covered / total_voiced) < 0.60:
        return v.copy(), False
    return v & in_span, True


def detect_spoken_frames(
    t_ms: np.ndarray,
    voiced: np.ndarray,
    conf: np.ndarray,
    db: np.ndarray,
    midi: np.ndarray,
    hop_ms: int = GUIDE_HOP_MS,
) -> np.ndarray:
    """Flag active spoken/rap passages via low voicing ratio or erratic frame-to-frame pitch."""
    n = np.asarray(t_ms).size
    if n == 0:
        return np.zeros(0, dtype=bool)

    v = np.asarray(voiced, dtype=bool)
    darr = np.asarray(db, dtype=np.float32)
    marr = np.asarray(midi, dtype=np.float32)
    _ = conf  # reserved for callers passing aligned arrays

    peak_db = float(np.percentile(darr[v], 95)) if np.any(v) else float(np.percentile(darr, 95))
    active = darr >= (peak_db - LOUDNESS_GATE_DB_BELOW_PEAK)

    spoken = np.zeros(n, dtype=bool)
    win = 50
    step = 10
    if n >= win:
        starts = list(range(0, n - win + 1, step))
        if starts[-1] + win < n:
            starts.append(n - win)
    elif n >= 25:
        starts = [0]
    else:
        return spoken

    for s in starts:
        e = min(n, s + win)
        act_slice = active[s:e]
        act_count = int(np.sum(act_slice))
        if act_count < 25:
            continue
        sung_slice = v[s:e] & act_slice & np.isfinite(marr[s:e])
        sung_count = int(np.sum(sung_slice))
        if (sung_count / act_count) < 0.35:
            spoken[s:e] = True
            continue
        if sung_count >= 5:
            sung_midi = marr[s:e][sung_slice]
            med_jump = float(np.median(np.abs(np.diff(sung_midi))))
            if med_jump > 0.8:
                spoken[s:e] = True

    spoken &= active

    step_ms = float(max(1, hop_ms))
    # Close gaps shorter than 200 ms.
    runs = _contiguous_runs(spoken)
    for idx in range(len(runs) - 1):
        g0 = runs[idx][1]
        g1 = runs[idx + 1][0]
        if (g1 - g0) * step_ms < 200.0:
            spoken[g0:g1] = True

    # Drop spoken regions shorter than 300 ms.
    for r0, r1 in _contiguous_runs(spoken):
        if (r1 - r0) * step_ms < 300.0:
            spoken[r0:r1] = False

    return spoken


def detect_vibrato(
    midi_frames: np.ndarray,
    hop_ms: int = GUIDE_HOP_MS,
) -> Optional[dict[str, float]]:
    """Detect natural vocal vibrato (4.5-7.5 Hz modulation, >=25 cents extent)."""
    arr = np.asarray(midi_frames, dtype=np.float64)
    arr = arr[np.isfinite(arr)]
    if arr.size < 20:
        return None

    n = arr.size
    x = np.arange(n, dtype=np.float64)
    slope, intercept = np.polyfit(x, arr, 1)
    detrended_cents = (arr - (slope * x + intercept)) * 100.0

    n_fft = max(256, 1 << int(math.ceil(math.log2(n))))
    fs = 1000.0 / max(1.0, float(hop_ms))
    spec = np.fft.rfft(detrended_cents, n=n_fft)
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / fs)
    power = np.abs(spec) ** 2

    wide_mask = (freqs >= 2.0) & (freqs <= 12.0)
    vib_band_mask = (freqs >= 3.5) & (freqs <= 9.0)
    if not np.any(wide_mask) or not np.any(vib_band_mask):
        return None

    wide_power = float(np.sum(power[wide_mask]))
    if wide_power <= 0.0:
        return None

    wide_indices = np.flatnonzero(wide_mask)
    peak_idx = int(wide_indices[int(np.argmax(power[wide_indices]))])
    peak_freq = float(freqs[peak_idx])
    if peak_freq < VIBRATO_MIN_HZ or peak_freq > VIBRATO_MAX_HZ:
        return None

    band_power = float(np.sum(power[vib_band_mask]))
    if band_power < 0.50 * wide_power:
        return None

    masked_spec = np.where(vib_band_mask, spec, 0.0)
    bp = np.fft.irfft(masked_spec, n=n_fft)[:n]
    extent_cents = math.sqrt(2.0) * float(np.sqrt(np.mean(bp ** 2)))
    if extent_cents < VIBRATO_MIN_CENTS:
        return None

    return {
        "rate_hz": round(peak_freq, 2),
        "extent_cents": round(extent_cents, 1),
    }


def detect_glide(
    midi_frames: np.ndarray,
    hop_ms: int = GUIDE_HOP_MS,
) -> tuple[bool, float]:
    """Detect intentional pitch glide/portamento at note edges and return center pitch."""
    _ = hop_ms
    arr = np.asarray(midi_frames, dtype=np.float64)
    arr = arr[np.isfinite(arr)]
    if arr.size == 0:
        return False, 0.0
    if arr.size < 8:
        return False, float(np.median(arr))

    n = arr.size
    edge = max(3, int(round(n * 0.25)))
    if 2 * edge >= n:
        edge = max(2, (n - 1) // 2)
    head = arr[:edge]
    tail = arr[n - edge :]
    core = arr[edge : n - edge]
    center = float(np.median(core))

    head_end = float(np.median(head[: min(2, head.size)]))
    is_glide = False
    if abs(head_end - center) >= 1.0 and head.size >= 2:
        sign = 1.0 if center > head_end else -1.0
        if bool(np.all(np.diff(head) * sign >= -0.15)):
            is_glide = True

    if not is_glide and tail.size >= 2:
        tail_end = float(np.median(tail[-min(2, tail.size) :]))
        if abs(tail_end - center) >= 1.0:
            sign = 1.0 if tail_end > center else -1.0
            if bool(np.all(np.diff(tail) * sign >= -0.15)):
                is_glide = True

    return is_glide, center


def segment_guide_notes(
    t_ms: np.ndarray,
    midi: np.ndarray,
    voiced: np.ndarray,
    conf: np.ndarray,
    db: np.ndarray,
    *,
    soft_mask: Optional[np.ndarray] = None,
    spoken_mask: Optional[np.ndarray] = None,
    periodicity: Optional[np.ndarray] = None,
    lead_dominance: Optional[np.ndarray] = None,
    recovered_mask: Optional[np.ndarray] = None,
    hop_ms: int = GUIDE_HOP_MS,
    min_note_ms: int = 80,
    split_semitones: float = 0.75,
) -> list[dict[str, Any]]:
    """Segment a uniform-hop voiced pitch track into annotated guide note events."""
    t = np.asarray(t_ms, dtype=np.int64)
    m = np.asarray(midi, dtype=np.float32)
    v = np.asarray(voiced, dtype=bool)
    c = np.asarray(conf, dtype=np.float32)
    d = np.asarray(db, dtype=np.float32)
    soft = np.asarray(soft_mask, dtype=bool) if soft_mask is not None else np.zeros(t.size, dtype=bool)
    spoken = np.asarray(spoken_mask, dtype=bool) if spoken_mask is not None else np.zeros(t.size, dtype=bool)
    per_arr = np.asarray(periodicity, dtype=np.float32) if periodicity is not None else None
    dom_arr = np.asarray(lead_dominance, dtype=np.float32) if lead_dominance is not None else None
    rec_arr = np.asarray(recovered_mask, dtype=bool) if recovered_mask is not None else None

    active = v & (~spoken) & np.isfinite(m)
    if t.size == 0 or not np.any(active):
        return []

    step_ms = max(1, int(hop_ms))
    peak_db = float(np.percentile(d[active], 95))

    # Build initial raw frame index segments inside each contiguous active run.
    raw_segs: list[dict[str, Any]] = []
    for r0, r1 in _contiguous_runs(active):
        seg_indices: list[int] = [r0]
        for i in range(r0 + 1, r1):
            cur_med = float(np.median(m[seg_indices]))
            if (
                abs(float(m[i]) - cur_med) >= split_semitones
                and i + 2 < r1
                and abs(float(m[i + 1]) - cur_med) >= split_semitones
                and abs(float(m[i + 2]) - cur_med) >= split_semitones
            ):
                raw_segs.append({"indices": seg_indices, "forced_glide": False})
                seg_indices = [i]
            else:
                seg_indices.append(i)
        if seg_indices:
            raw_segs.append({"indices": seg_indices, "forced_glide": False})

    # Glide-fragment merge: short note (<150 ms) absorbed into close successor (<=40 ms, 1-7 st).
    merged_segs: list[dict[str, Any]] = []
    idx = 0
    while idx < len(raw_segs):
        cur = raw_segs[idx]
        cur_idxs = cur["indices"]
        cur_start = int(t[cur_idxs[0]])
        cur_end = int(t[cur_idxs[-1]]) + step_ms
        cur_dur = cur_end - cur_start
        if cur_dur < 150 and idx + 1 < len(raw_segs):
            nxt = raw_segs[idx + 1]
            nxt_idxs = nxt["indices"]
            nxt_start = int(t[nxt_idxs[0]])
            gap = nxt_start - cur_end
            cur_med = float(np.median(m[cur_idxs]))
            nxt_med = float(np.median(m[nxt_idxs]))
            diff = abs(nxt_med - cur_med)
            if gap <= 40 and 1.0 <= diff <= 7.0:
                nxt["indices"] = cur_idxs + nxt_idxs
                nxt["forced_glide"] = True
                idx += 1
                continue
        merged_segs.append(cur)
        idx += 1

    notes: list[dict[str, Any]] = []
    for seg in merged_segs:
        idxs = np.asarray(seg["indices"], dtype=np.int64)
        start_ms = int(t[idxs[0]])
        end_ms = int(t[idxs[-1]]) + step_ms
        if (end_ms - start_ms) < min_note_ms:
            continue
        n_midi = m[idxs]
        n_conf = c[idxs]
        n_db = d[idxs]
        n_soft = soft[idxs]

        is_glide, center = detect_glide(n_midi, hop_ms=step_ms)
        vib = detect_vibrato(n_midi, hop_ms=step_ms)
        soft_frac = float(np.mean(n_soft)) if n_soft.size else 0.0
        rec_frac = float(np.mean(rec_arr[idxs])) if rec_arr is not None and idxs.size else 0.0
        voicing_clarity = float(np.clip(np.mean(n_conf), 0.0, 1.0)) if n_conf.size else 0.0
        harm_periodicity = (
            float(np.clip(np.mean(per_arr[idxs]), 0.0, 1.0))
            if per_arr is not None and idxs.size
            else voicing_clarity
        )
        dom = (
            float(np.clip(np.mean(dom_arr[idxs]), 0.0, 1.0))
            if dom_arr is not None and idxs.size
            else 1.0
        )
        base_conf = 0.45 * voicing_clarity + 0.35 * harm_periodicity + 0.20 * dom
        confidence = max(0.0, min(1.0, base_conf * (1.0 - 0.35 * soft_frac)))
        energy_db = float(np.mean(n_db)) - peak_db

        notes.append({
            "start_ms": start_ms,
            "end_ms": end_ms,
            "midi_exact": round(float(center), 2),
            "confidence": round(confidence, 2),
            "energy_db": round(energy_db, 1),
            "vibrato": vib is not None,
            "glide": bool(is_glide or seg["forced_glide"]),
            "harmony": bool(soft_frac >= 0.5),
            "recovered": bool(rec_frac >= 0.35),
            "spoken": False,
        })

    if len(notes) < 2:
        return notes

    # Merge consecutive notes separated by <=40 ms with <0.5 semitone difference.
    final_notes: list[dict[str, Any]] = [notes[0]]
    for note in notes[1:]:
        prev = final_notes[-1]
        gap = note["start_ms"] - prev["end_ms"]
        if gap <= 40 and abs(note["midi_exact"] - prev["midi_exact"]) < 0.5:
            d1 = max(1, prev["end_ms"] - prev["start_ms"])
            d2 = max(1, note["end_ms"] - note["start_ms"])
            tot = d1 + d2
            prev["end_ms"] = note["end_ms"]
            prev["midi_exact"] = round((prev["midi_exact"] * d1 + note["midi_exact"] * d2) / tot, 2)
            prev["confidence"] = round((prev["confidence"] * d1 + note["confidence"] * d2) / tot, 2)
            prev["energy_db"] = round((prev["energy_db"] * d1 + note["energy_db"] * d2) / tot, 1)
            prev["vibrato"] = bool(prev["vibrato"] or note["vibrato"])
            prev["glide"] = bool(prev["glide"] or note["glide"])
            prev["harmony"] = bool(prev["harmony"] or note["harmony"])
            prev["recovered"] = bool(prev.get("recovered") or note.get("recovered"))
        else:
            final_notes.append(note)

    return final_notes