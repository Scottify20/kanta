"""4-tier pitch guide waterfall extraction, compact sidecar persistence, and refresh scheduling."""
from __future__ import annotations

import base64
import gzip
import hashlib
import json
import logging
import math
import re
import threading
import time
import zlib
from pathlib import Path
from typing import Any, Callable, Optional

import numpy as np

from app.services.analysis.vocal_pitch import (
    GUIDE_HOP_MS,
    PITCH_SR,
    _contiguous_runs,
    arbitrate_dual_stem_tracks,
    audit_lead_vocal_yield,
    classify_stem_split_health,
    compute_lead_dominance,
    compute_stereo_center_dominance,
    detect_glide,
    detect_spoken_frames,
    detect_vibrato,
    estimate_harmonic_periodicity,
    frame_loudness_db,
    fuse_stereo_stems,
    gate_frames_by_lyric_spans,
    hz_to_midi,
    load_stereo_channels,
    phase_safe_stereo_to_mono,
    prepare_combined_vocal_mono,
    resample_pitch_track,
    run_pitch_tracker,
    scrub_harmony_jumps,
    segment_guide_notes,
)
from app.services.core.fsutil import replace_with_retry
from app.services.core.power_guard import (
    _heavy_executor,
    background_worker_priority,
    configure_worker_cpu_threads,
)
from app.services.midi.melody_guide import build_midi_pitch_reference, melody_dir
from app.services.separation.runtime import batch_gpu_use, is_separation_active

logger = logging.getLogger(__name__)

PITCH_GUIDE_SCHEMA = "kanta.pitch_guide"
PITCH_GUIDE_VERSION = 4
PITCH_GUIDE_FILE = "pitch_guide.json.gz"
PITCH_GUIDE_MIDI_FILE = "pitch_guide_midi.json.gz"
CONTOUR_ENCODING = "zigzag-varint-b64"
CONTOUR_PITCH_UNIT = 0.1
SOFT_CONF_THRESHOLD = 0.85

STATE_UNVOICED = 0
STATE_VOICED = 1
STATE_SOFT = 2
STATE_SPOKEN = 3

_LOCK_STRIPES = tuple(threading.Lock() for _ in range(64))

_NOTE_TO_PC = {
    "C": 0,
    "C#": 1,
    "DB": 1,
    "D": 2,
    "D#": 3,
    "EB": 3,
    "E": 4,
    "E#": 5,
    "FB": 4,
    "F": 5,
    "F#": 6,
    "GB": 6,
    "G": 7,
    "G#": 8,
    "AB": 8,
    "A": 9,
    "A#": 10,
    "BB": 10,
    "B": 11,
    "CB": 11,
}
_PC_TO_SHARP = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
_MAJOR_INTERVALS = (0, 2, 4, 5, 7, 9, 11)
_MINOR_INTERVALS = (0, 2, 3, 5, 7, 8, 10)
_KEY_RE = re.compile(r"^\s*([A-Ga-g])([#b\u266f\u266d]?)\s*(minor|min|m|major|maj)?\s*$", re.IGNORECASE)


class PitchGuideDeferred(Exception):
    """Raised when on-demand pitch guide extraction yields to an active stem separation."""


def _song_lock(song_dir: Path) -> threading.Lock:
    key = str(song_dir.resolve())
    return _LOCK_STRIPES[zlib.crc32(key.encode("utf-8")) & 63]


def _pitch_guide_path(song_dir: Path, mode: str = "audio") -> Path:
    filename = PITCH_GUIDE_MIDI_FILE if mode == "midi" else PITCH_GUIDE_FILE
    return melody_dir(song_dir) / filename


def _read_sidecar(song_dir: Path) -> dict[str, Any]:
    path = song_dir / ".kanta.json"
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
        return loaded if isinstance(loaded, dict) else {}
    except (FileNotFoundError, OSError, ValueError):
        return {}


def _stat_token(path: Optional[Path]) -> str:
    if path is None:
        return "missing"
    try:
        st = path.stat()
    except OSError:
        return "missing"
    return f"{path.name}:{st.st_size}:{st.st_mtime_ns}"


def _weighted_median(values: list[float], weights: list[float]) -> float:
    pairs = sorted(zip(values, weights), key=lambda item: item[0])
    total = sum(w for _, w in pairs)
    if total <= 0.0:
        return pairs[len(pairs) // 2][0]
    half = total * 0.5
    acc = 0.0
    for val, w in pairs:
        acc += w
        if acc >= half:
            return val
    return pairs[-1][0]


def parse_key(
    musical_key: Optional[str],
    mode: Optional[str] = None,
) -> tuple[Optional[str], Optional[str], Optional[list[int]]]:
    """Parse key string + optional mode into (tonic_sharp, 'major'|'minor', scale_pitch_classes)."""
    if not musical_key or not isinstance(musical_key, str):
        return None, None, None
    match = _KEY_RE.match(musical_key)
    if not match:
        return None, None, None

    letter = match.group(1).upper()
    acc = match.group(2).replace("\u266f", "#").replace("\u266d", "b")
    suffix = (match.group(3) or "").lower()
    raw_name = (letter + acc).upper()
    pc = _NOTE_TO_PC.get(raw_name)
    if pc is None:
        return None, None, None

    if suffix in ("m", "min", "minor"):
        resolved_mode = "minor"
    elif suffix in ("maj", "major"):
        resolved_mode = "major"
    elif isinstance(mode, str) and "minor" in mode.lower():
        resolved_mode = "minor"
    else:
        resolved_mode = "major"

    intervals = _MINOR_INTERVALS if resolved_mode == "minor" else _MAJOR_INTERVALS
    scale_pcs = [(pc + iv) % 12 for iv in intervals]
    return _PC_TO_SHARP[pc], resolved_mode, scale_pcs


# ---------------------------------------------------------------------------
# Compact contour codec (zigzag + LEB128 varint + base64, RLE voicing states)
# ---------------------------------------------------------------------------

def _zigzag_encode(val: int) -> int:
    return ((val << 1) ^ (val >> 31)) & 0xFFFFFFFF


def _zigzag_decode(val: int) -> int:
    return (val >> 1) ^ -(val & 1)


def _varint_encode(val: int, out: bytearray) -> None:
    u = int(val)
    while u >= 0x80:
        out.append((u & 0x7F) | 0x80)
        u >>= 7
    out.append(u & 0x7F)


def _varint_decode_all(raw: bytes) -> list[int]:
    values: list[int] = []
    shift = 0
    acc = 0
    for b in raw:
        acc |= (b & 0x7F) << shift
        if not (b & 0x80):
            values.append(acc)
            acc = 0
            shift = 0
        else:
            shift += 7
    return values


def encode_contour(
    t_ms: np.ndarray,
    midi: np.ndarray,
    states: np.ndarray,
    hop_ms: int = GUIDE_HOP_MS,
) -> Optional[dict[str, Any]]:
    """Encode uniform-hop pitch contour and voicing state array compactly."""
    t_arr = np.asarray(t_ms, dtype=np.int64)
    m_arr = np.asarray(midi, dtype=np.float32)
    s_arr = np.asarray(states, dtype=np.int8)
    n = int(s_arr.size)
    if n == 0:
        return None

    rle: list[int] = []
    cur_state = int(s_arr[0])
    cur_count = 1
    for i in range(1, n):
        st = int(s_arr[i])
        if st == cur_state:
            cur_count += 1
        else:
            rle.append(cur_state)
            rle.append(cur_count)
            cur_state = st
            cur_count = 1
    rle.append(cur_state)
    rle.append(cur_count)

    pitch_base = 0
    have_base = False
    prev_q = 0
    buf = bytearray()
    for i in range(n):
        st = int(s_arr[i])
        if st not in (STATE_VOICED, STATE_SOFT):
            continue
        val = float(m_arr[i])
        if not math.isfinite(val):
            q = prev_q if have_base else 0
        else:
            q = max(0, min(1279, int(round(val / CONTOUR_PITCH_UNIT))))
        if not have_base:
            pitch_base = q
            prev_q = q
            have_base = True
            delta = 0
        else:
            delta = q - prev_q
            prev_q = q
        _varint_encode(_zigzag_encode(delta), buf)

    return {
        "hop_ms": int(hop_ms),
        "start_ms": int(t_arr[0]) if t_arr.size else 0,
        "frames": n,
        "pitch_unit": CONTOUR_PITCH_UNIT,
        "encoding": CONTOUR_ENCODING,
        "pitch_base": int(pitch_base),
        "pitch_deltas": base64.b64encode(bytes(buf)).decode("ascii") if buf else "",
        "voicing_rle": rle,
    }


def decode_contour(
    contour: Optional[dict[str, Any]],
) -> tuple[list[int], list[Optional[float]], list[int]]:
    """Decode a compact contour payload back into (t_ms, midi_values, states)."""
    if not isinstance(contour, dict):
        return [], [], []
    hop_ms = int(contour.get("hop_ms") or GUIDE_HOP_MS)
    start_ms = int(contour.get("start_ms") or 0)
    frames = int(contour.get("frames") or 0)
    unit = float(contour.get("pitch_unit") or CONTOUR_PITCH_UNIT)
    pitch_base = int(contour.get("pitch_base") or 0)
    deltas_b64 = str(contour.get("pitch_deltas") or "")
    rle = contour.get("voicing_rle") or []

    states: list[int] = []
    for i in range(0, len(rle) - 1, 2):
        st = int(rle[i])
        cnt = int(rle[i + 1])
        states.extend([st] * max(0, cnt))
    if frames and len(states) < frames:
        states.extend([STATE_UNVOICED] * (frames - len(states)))
    elif frames and len(states) > frames:
        states = states[:frames]

    raw_bytes = base64.b64decode(deltas_b64) if deltas_b64 else b""
    deltas = [_zigzag_decode(v) for v in _varint_decode_all(raw_bytes)]
    q_idx = 0
    prev_q = pitch_base
    midi_out: list[Optional[float]] = []
    for st in states:
        if st in (STATE_VOICED, STATE_SOFT):
            if q_idx < len(deltas):
                q = prev_q + deltas[q_idx]
                prev_q = q
                q_idx += 1
                midi_out.append(round(q * unit, 3))
            else:
                midi_out.append(round(prev_q * unit, 3))
        else:
            midi_out.append(None)

    t_ms = [start_ms + i * hop_ms for i in range(len(states))]
    return t_ms, midi_out, states


# ---------------------------------------------------------------------------
# Fingerprinting & atomic sidecar cache
# ---------------------------------------------------------------------------

def _find_vocal_stems_lazy(song_dir: Path) -> tuple[Optional[Path], Optional[Path], Optional[Path]]:
    from app.services.analysis.batch.analysis import find_vocal_stems

    return find_vocal_stems(song_dir)


def compute_inputs_fingerprint(song_dir: Path, mode: str = "audio") -> str:
    """Compute a fast stat-only SHA1 fingerprint over all inputs affecting the pitch guide."""
    hasher = hashlib.sha1()
    hasher.update(f"v:{PITCH_GUIDE_VERSION}\n".encode("utf-8"))
    if mode == "midi":
        hasher.update(b"mode:midi\n")

    mel_dir = melody_dir(song_dir)
    hasher.update(f"mel:{_stat_token(mel_dir / 'melody.json')}\n".encode("utf-8"))
    hasher.update(f"mel_midi:{_stat_token(mel_dir / 'melody_midi.json')}\n".encode("utf-8"))

    primary, full, backing = _find_vocal_stems_lazy(song_dir)
    hasher.update(f"stem_primary:{_stat_token(primary)}\n".encode("utf-8"))
    hasher.update(f"stem_full:{_stat_token(full)}\n".encode("utf-8"))
    hasher.update(f"stem_backing:{_stat_token(backing)}\n".encode("utf-8"))

    lyrics_dir = song_dir / "lyrics"
    if lyrics_dir.is_dir():
        for pattern in ("*.ttml", "*.lrc"):
            for f in sorted(lyrics_dir.glob(pattern), key=lambda p: p.name.casefold()):
                if f.is_file():
                    hasher.update(f"lyr:{_stat_token(f)}\n".encode("utf-8"))
        hasher.update(f"lyr_timing:{_stat_token(lyrics_dir / 'timing.json')}\n".encode("utf-8"))
    else:
        hasher.update(b"lyr:none\n")

    sidecar = _read_sidecar(song_dir)
    midi_meta = sidecar.get("midi_karaoke")
    midi_meta = midi_meta if isinstance(midi_meta, dict) else {}
    align_meta = midi_meta.get("alignment")
    align_meta = align_meta if isinstance(align_meta, dict) else {}
    vr = sidecar.get("vocal_range")
    vr = vr if isinstance(vr, dict) else {}

    meta_fields: tuple[Any, ...] = (
        sidecar.get("musical_key"),
        sidecar.get("musical_key_mode"),
        vr.get("median_hz"),
        align_meta.get("confidence"),
        bool(midi_meta.get("melody_disabled")),
    )
    if mode == "midi":
        meta_fields = meta_fields + (
            align_meta.get("key_shift_mod12"),
            align_meta.get("semitone_shift"),
            bool(align_meta.get("reliable")),
        )
    hasher.update(json.dumps(meta_fields, separators=(",", ":")).encode("utf-8"))
    return hasher.hexdigest()


def load_current_pitch_guide(song_dir: Path, mode: str = "audio") -> Optional[dict[str, Any]]:
    """Return cached pitch guide if present, valid, and matching the current input fingerprint."""
    target = _pitch_guide_path(song_dir, mode=mode)
    if not target.is_file():
        return None
    try:
        with gzip.open(target, "rt", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError, EOFError):
        return None
    if not isinstance(data, dict):
        return None
    if data.get("version") != PITCH_GUIDE_VERSION:
        return None
    if data.get("fingerprint") != compute_inputs_fingerprint(song_dir, mode=mode):
        return None
    if mode != "midi" and data.get("tier") != 1 and "stem_split_health" not in data:
        primary, _, backing = _find_vocal_stems_lazy(song_dir)
        is_three_stem = (
            primary is not None
            and "(lead vocals)" in primary.stem.casefold()
            and backing is not None
        )
        if is_three_stem:
            return None
    return data


def invalidate_pitch_guide(song_dir: Path) -> None:
    """Remove cached pitch guide sidecars (audio & MIDI) so next fetch recomputes fresh telemetry."""
    with _song_lock(song_dir):
        for mode in ("audio", "midi"):
            try:
                _pitch_guide_path(song_dir, mode=mode).unlink(missing_ok=True)
            except OSError:
                pass


def _write_pitch_guide_atomic(song_dir: Path, payload: dict[str, Any], mode: str = "audio") -> Path:
    target_dir = melody_dir(song_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    filename = PITCH_GUIDE_MIDI_FILE if mode == "midi" else PITCH_GUIDE_FILE
    target = target_dir / filename
    tmp = target_dir / f"{filename}.tmp"
    encoded = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    try:
        with gzip.open(tmp, "wb", compresslevel=6) as fh:
            fh.write(encoded)
        replace_with_retry(tmp, target)
    except Exception:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    return target


# ---------------------------------------------------------------------------
# Audio F0 tracking seam & waterfall builder
# ---------------------------------------------------------------------------

def _resample_scalar_track(
    times_s: np.ndarray,
    values: np.ndarray,
    target_t_ms: np.ndarray,
    default: float = -120.0,
) -> np.ndarray:
    """Nearest-neighbor resample a scalar time series onto target_t_ms."""
    times = np.asarray(times_s, dtype=np.float64)
    vals = np.asarray(values, dtype=np.float32)
    t_ms = np.asarray(target_t_ms, dtype=np.int64)
    if times.size == 0 or vals.size == 0 or t_ms.size == 0:
        return np.full(t_ms.size, default, dtype=np.float32)
    t_grid_s = t_ms.astype(np.float64) / 1000.0
    idx_hi = np.clip(np.searchsorted(times, t_grid_s, side="left"), 0, times.size - 1)
    idx_lo = np.clip(idx_hi - 1, 0, times.size - 1)
    use_lo = np.abs(t_grid_s - times[idx_lo]) <= np.abs(times[idx_hi] - t_grid_s)
    nearest = np.where(use_lo, idx_lo, idx_hi)
    return np.nan_to_num(vals[nearest], nan=default).astype(np.float32)


def _track_vocal_f0(
    stem_path: Path,
    *,
    combined: bool,
    check: Callable[[], None],
) -> dict[str, np.ndarray]:
    """Decode vocal stem, apply phase-safe conversion / center-focus, and run SwiftF0/pYIN."""
    mid, side, left, right = load_stereo_channels(stem_path, PITCH_SR)
    audio = (
        prepare_combined_vocal_mono(left, right, PITCH_SR)
        if combined
        else phase_safe_stereo_to_mono(left, right, PITCH_SR)
    )
    check()
    pitches_arr, voiced_mask, times, loudness_db, raw_swift, _ = run_pitch_tracker(audio, PITCH_SR)
    check()
    times_f64 = np.asarray(times, dtype=np.float64)
    hz_f32 = np.asarray(pitches_arr, dtype=np.float32)
    voiced_b = np.asarray(voiced_mask, dtype=bool)
    rms_db = frame_loudness_db(audio, times_f64, PITCH_SR)
    periodicity = estimate_harmonic_periodicity(audio, PITCH_SR, times_f64, hz_f32, voiced_b)
    raw_conf = getattr(raw_swift, "confidence", None) if raw_swift is not None else None
    conf = (
        np.asarray(raw_conf, dtype=np.float32)
        if raw_conf is not None
        else np.where(voiced_b, periodicity, 0.0).astype(np.float32)
    )
    dominance = (
        compute_stereo_center_dominance(mid, side, times_f64, PITCH_SR)
        if combined
        else np.ones(times_f64.size, dtype=np.float32)
    )
    return {
        "times_s": times_f64,
        "hz": hz_f32,
        "conf": conf,
        "db": rms_db,
        "voiced": voiced_b,
        "periodicity": periodicity,
        "dominance": dominance,
    }


def _track_dual_vocal_f0(
    lead_path: Path,
    backing_path: Path,
    *,
    check: Callable[[], None],
) -> dict[str, Any]:
    """Decode (Lead Vocals) and (Backing Vocals), fuse phase-safely, and track both Lead and Fused."""
    _, _, lead_l, lead_r = load_stereo_channels(lead_path, PITCH_SR)
    check()
    _, _, back_l, back_r = load_stereo_channels(backing_path, PITCH_SR)
    check()

    fused_l, fused_r = fuse_stereo_stems(lead_l, lead_r, back_l, back_r)
    lead_mono = phase_safe_stereo_to_mono(lead_l, lead_r, PITCH_SR)
    backing_mono = phase_safe_stereo_to_mono(back_l, back_r, PITCH_SR)
    fused_mono = phase_safe_stereo_to_mono(fused_l, fused_r, PITCH_SR)
    check()

    fused_hz, fused_voiced, fused_times, fused_tracker_db, fused_raw_swift, _ = run_pitch_tracker(
        fused_mono, PITCH_SR
    )
    check()
    fused_voiced_b = np.asarray(fused_voiced, dtype=bool)
    fused_tracker_db_arr = np.asarray(fused_tracker_db, dtype=np.float32)
    fused_peak_db = (
        float(np.percentile(fused_tracker_db_arr[fused_voiced_b], 95))
        if np.any(fused_voiced_b)
        else None
    )

    lead_hz, lead_voiced, lead_times, _, lead_raw_swift, _ = run_pitch_tracker(
        lead_mono,
        PITCH_SR,
        reference_peak_db=fused_peak_db,
    )
    check()

    lead_times_f64 = np.asarray(lead_times, dtype=np.float64)
    lead_hz_f32 = np.asarray(lead_hz, dtype=np.float32)
    lead_voiced_b = np.asarray(lead_voiced, dtype=bool)

    fused_times_f64 = np.asarray(fused_times, dtype=np.float64)
    fused_hz_f32 = np.asarray(fused_hz, dtype=np.float32)

    lead_rms_db = frame_loudness_db(lead_mono, lead_times_f64, PITCH_SR)
    fused_rms_db = frame_loudness_db(fused_mono, fused_times_f64, PITCH_SR)
    backing_rms_db = frame_loudness_db(backing_mono, fused_times_f64, PITCH_SR)

    lead_periodicity = estimate_harmonic_periodicity(
        lead_mono, PITCH_SR, lead_times_f64, lead_hz_f32, lead_voiced_b
    )
    fused_periodicity = estimate_harmonic_periodicity(
        fused_mono, PITCH_SR, fused_times_f64, fused_hz_f32, fused_voiced_b
    )

    lead_raw_conf = getattr(lead_raw_swift, "confidence", None) if lead_raw_swift is not None else None
    lead_conf = (
        np.asarray(lead_raw_conf, dtype=np.float32)
        if lead_raw_conf is not None
        else np.where(lead_voiced_b, lead_periodicity, 0.0).astype(np.float32)
    )
    fused_raw_conf = getattr(fused_raw_swift, "confidence", None) if fused_raw_swift is not None else None
    fused_conf = (
        np.asarray(fused_raw_conf, dtype=np.float32)
        if fused_raw_conf is not None
        else np.where(fused_voiced_b, fused_periodicity, 0.0).astype(np.float32)
    )

    return {
        "lead": {
            "times_s": lead_times_f64,
            "hz": lead_hz_f32,
            "conf": lead_conf,
            "db": lead_rms_db,
            "voiced": lead_voiced_b,
            "periodicity": lead_periodicity,
        },
        "fused": {
            "times_s": fused_times_f64,
            "hz": fused_hz_f32,
            "conf": fused_conf,
            "db": fused_rms_db,
            "voiced": fused_voiced_b,
            "periodicity": fused_periodicity,
        },
        "backing_times_s": fused_times_f64,
        "backing_db": backing_rms_db,
    }


def _synthesize_midi_contour(notes: list[dict[str, Any]], duration_ms: int) -> Optional[dict[str, Any]]:
    if not notes or duration_ms <= 0:
        return None
    n_frames = int(math.floor(duration_ms / GUIDE_HOP_MS)) + 1
    t_ms = np.arange(n_frames, dtype=np.int64) * GUIDE_HOP_MS
    midi = np.full(n_frames, np.nan, dtype=np.float32)
    states = np.zeros(n_frames, dtype=np.int8)
    for note in notes:
        i0 = max(0, int(note["start_ms"] // GUIDE_HOP_MS))
        i1 = min(n_frames, int(math.ceil(note["end_ms"] / GUIDE_HOP_MS)))
        if i1 > i0:
            midi[i0:i1] = float(note["midi_note"])
            states[i0:i1] = STATE_VOICED
    return encode_contour(t_ms, midi, states, hop_ms=GUIDE_HOP_MS)


def _build_payload(
    *,
    tier: int,
    source: str,
    fingerprint: str,
    duration_ms: int,
    key_tonic: Optional[str],
    key_mode: Optional[str],
    scale_pcs: Optional[list[int]],
    tuning_cents: int,
    lyrics_gated: bool,
    octave_shift: int,
    harmony_scrubbed_frames: int,
    spoken_ms: int,
    alignment_confidence: Optional[float],
    notes: list[dict[str, Any]],
    contour: Optional[dict[str, Any]],
    lead_yield_fallback: bool = False,
    dual_stem_recovered_frames: int = 0,
    stem_split_health: Optional[str] = None,
    lead_coverage_ratio: Optional[float] = None,
    backing_dominance_ratio: Optional[float] = None,
    artist_contour_fused: bool = False,
    time_base: str = "original",
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "schema": PITCH_GUIDE_SCHEMA,
        "version": PITCH_GUIDE_VERSION,
        "tier": tier,
        "source": source,
        "status": "ready",
        "generated_at": round(time.time(), 3),
        "fingerprint": fingerprint,
        "time_base": time_base,
        "pitch_base": "original",
        "duration_ms": int(max(0, duration_ms)),
        "key_tonic": key_tonic,
        "key_mode": key_mode,
        "scale_pitch_classes": scale_pcs,
        "tuning_cents": int(tuning_cents),
        "flags": {
            "lyrics_gated": bool(lyrics_gated),
            "octave_shift": int(octave_shift),
            "harmony_scrubbed_frames": int(harmony_scrubbed_frames),
            "spoken_ms": int(spoken_ms),
            "alignment_confidence": (
                round(float(alignment_confidence), 3)
                if alignment_confidence is not None
                else None
            ),
            "lead_yield_fallback": bool(lead_yield_fallback),
            "dual_stem_recovered_frames": int(dual_stem_recovered_frames),
            "artist_contour_fused": bool(artist_contour_fused),
        },
        "notes": notes,
        "contour": contour,
    }
    if stem_split_health is not None:
        payload["stem_split_health"] = stem_split_health
        payload["lead_coverage_ratio"] = (
            round(float(max(0.0, min(1.0, lead_coverage_ratio))), 4)
            if lead_coverage_ratio is not None
            else None
        )
        payload["backing_dominance_ratio"] = (
            round(float(max(0.0, min(1.0, backing_dominance_ratio))), 4)
            if backing_dominance_ratio is not None
            else None
        )
    return payload


def _build_key_only_payload(
    fingerprint: str,
    key_tonic: Optional[str],
    key_mode: Optional[str],
    scale_pcs: Optional[list[int]],
    duration_ms: int = 0,
    time_base: str = "original",
) -> dict[str, Any]:
    return _build_payload(
        tier=4,
        source="fallback_key_only",
        fingerprint=fingerprint,
        duration_ms=duration_ms,
        key_tonic=key_tonic,
        key_mode=key_mode,
        scale_pcs=scale_pcs,
        tuning_cents=0,
        lyrics_gated=False,
        octave_shift=0,
        harmony_scrubbed_frames=0,
        spoken_ms=0,
        alignment_confidence=None,
        notes=[],
        contour=None,
        time_base=time_base,
    )


def _extract_pitch_guide(
    song_dir: Path,
    fingerprint: str,
    *,
    preemptible: bool,
    mode: str = "audio",
) -> dict[str, Any]:
    from app.services.midi.align import load_song_lyric_lines

    sidecar = _read_sidecar(song_dir)
    vr = sidecar.get("vocal_range")
    vocal_median_midi: Optional[float] = None
    if isinstance(vr, dict):
        med_hz = vr.get("median_hz")
        if isinstance(med_hz, (int, float)) and math.isfinite(float(med_hz)) and float(med_hz) > 0:
            vocal_median_midi = float(hz_to_midi(float(med_hz)))

    sc_key = sidecar.get("musical_key")
    sc_mode = sidecar.get("musical_key_mode")
    sc_dur_s = sidecar.get("duration_seconds")
    sc_dur_ms = int(round(float(sc_dur_s) * 1000.0)) if isinstance(sc_dur_s, (int, float)) and sc_dur_s > 0 else 0
    time_base = "midi" if mode == "midi" else "original"

    lyric_lines = load_song_lyric_lines(song_dir)
    lyric_spans = [
        (int(line["start_ms"]), int(line["end_ms"]))
        for line in lyric_lines
        if isinstance(line, dict)
        and isinstance(line.get("start_ms"), (int, float))
        and isinstance(line.get("end_ms"), (int, float))
    ]

    # Tier 1: Symbolic MIDI/KAR melody reference.
    midi_ref = build_midi_pitch_reference(song_dir, vocal_median_midi=vocal_median_midi, mode=mode)
    if midi_ref is not None and midi_ref.get("notes"):
        key_tonic, key_mode, scale_pcs = parse_key(
            sc_key or midi_ref.get("musical_key"),
            sc_mode,
        )
        align_conf = float(midi_ref["alignment_confidence"])
        raw_notes = list(midi_ref["notes"])
        tier1_lyrics_gated = False
        # Gate out pure instrumental intros/solos/outros on audio-mode Tier-1 MIDI tracks
        # when synced lyrics exist (safety guard: keep >= 50% of notes and >= 8 notes).
        if mode != "midi" and len(lyric_spans) >= 4:
            pad_ms = 650
            kept = [
                n for n in raw_notes
                if any(
                    (s - pad_ms) <= 0.5 * (float(n["start_ms"]) + float(n["end_ms"])) <= (e + pad_ms)
                    for s, e in lyric_spans
                )
            ]
            if len(kept) >= 8 and len(kept) >= len(raw_notes) * 0.5:
                if len(kept) < len(raw_notes):
                    tier1_lyrics_gated = True
                raw_notes = kept

        notes_out: list[dict[str, Any]] = []
        for n in raw_notes:
            vel = max(0.05, float(n.get("velocity", 0.8)))
            midi_num = int(n["midi"])
            notes_out.append({
                "start_ms": int(n["start_ms"]),
                "end_ms": int(n["end_ms"]),
                "midi_note": midi_num,
                "midi_exact": float(midi_num),
                "confidence": round(align_conf, 2),
                "energy_db": round(20.0 * math.log10(vel), 1),
                "vibrato": False,
                "glide": False,
                "spoken": False,
                "harmony": False,
                "recovered": False,
            })
        dur_ms = max(sc_dur_ms, int(midi_ref.get("duration_ms") or 0), notes_out[-1]["end_ms"])
        contour: Optional[dict[str, Any]] = None
        artist_contour_fused = False

        if mode != "midi":
            primary, full, _backing = _find_vocal_stems_lazy(song_dir)
            vocal_stem = (
                primary
                if (primary is not None and primary.is_file())
                else (full if (full is not None and full.is_file()) else None)
            )
            if vocal_stem is not None and not (preemptible and is_separation_active()):
                try:
                    combined_stem = "(lead vocals)" not in vocal_stem.stem.casefold()
                    with batch_gpu_use():
                        track = _track_vocal_f0(vocal_stem, combined=combined_stem, check=None)
                    grid = resample_pitch_track(
                        track["times_s"],
                        track["hz"],
                        track["voiced"],
                        track["conf"],
                        track["db"],
                        hop_ms=GUIDE_HOP_MS,
                    )
                    t_ms = grid["t_ms"]
                    midi_arr = grid["midi"]
                    voiced_arr = grid["voiced"]
                    conf_arr = grid["conf"]
                    if t_ms.size > 0 and int(np.sum(voiced_arr)) >= 20:
                        midi_arr, voiced_arr, scrub_soft = scrub_harmony_jumps(
                            midi_arr, voiced_arr, hop_ms=GUIDE_HOP_MS
                        )
                        soft_mask = scrub_soft | (voiced_arr & (conf_arr < SOFT_CONF_THRESHOLD))
                        states = np.zeros(t_ms.size, dtype=np.uint8)
                        states[voiced_arr] = STATE_VOICED
                        states[voiced_arr & soft_mask] = STATE_SOFT
                        artist_contour = encode_contour(t_ms, midi_arr, states, hop_ms=GUIDE_HOP_MS)
                        if artist_contour is not None:
                            contour = artist_contour
                            artist_contour_fused = True
                            backed_flags: list[bool] = []
                            for note in notes_out:
                                i0 = int(np.searchsorted(t_ms, note["start_ms"] - 350, side="left"))
                                i1 = int(np.searchsorted(t_ms, note["end_ms"] + 350, side="right"))
                                has_v = bool(np.any(voiced_arr[i0:i1]))
                                backed_flags.append(has_v)
                                if has_v:
                                    n0 = int(np.searchsorted(t_ms, note["start_ms"], side="left"))
                                    n1 = int(np.searchsorted(t_ms, note["end_ms"], side="right"))
                                    seg_v = voiced_arr[n0:n1] & np.isfinite(midi_arr[n0:n1])
                                    seg_m = midi_arr[n0:n1][seg_v]
                                    if seg_m.size >= 10:
                                        if detect_vibrato(seg_m, hop_ms=GUIDE_HOP_MS) is not None:
                                            note["vibrato"] = True
                                        else:
                                            is_glide, _ = detect_glide(seg_m, hop_ms=GUIDE_HOP_MS)
                                            if is_glide:
                                                note["glide"] = True
                            backed_count = sum(1 for ok in backed_flags if ok)
                            if backed_count >= max(8, int(math.ceil(0.5 * len(notes_out)))):
                                for note, ok in zip(notes_out, backed_flags):
                                    if not ok:
                                        note["confidence"] = 0.25
                except Exception as exc:
                    logger.debug("Tier-1 artist contour fusion skipped: %s", exc)

        if contour is None:
            contour = _synthesize_midi_contour(notes_out, dur_ms)

        return _build_payload(
            tier=1,
            source=str(midi_ref["source"]),
            fingerprint=fingerprint,
            duration_ms=dur_ms,
            key_tonic=key_tonic,
            key_mode=key_mode,
            scale_pcs=scale_pcs,
            tuning_cents=0,
            lyrics_gated=tier1_lyrics_gated,
            octave_shift=int(midi_ref.get("octave_shift") or 0),
            harmony_scrubbed_frames=0,
            spoken_ms=0,
            alignment_confidence=align_conf,
            notes=notes_out,
            contour=contour,
            artist_contour_fused=artist_contour_fused,
            time_base=time_base,
        )

    key_tonic, key_mode, scale_pcs = parse_key(sc_key, sc_mode)

    # In MIDI playback mode, never fall back to audio-timeline vocal stem F0.
    if mode == "midi":
        return _build_key_only_payload(
            fingerprint,
            key_tonic,
            key_mode,
            scale_pcs,
            sc_dur_ms,
            time_base="midi",
        )

    # Tier 2 / Tier 3: Vocal stem F0 extraction.
    primary, full, backing = _find_vocal_stems_lazy(song_dir)

    def _check_preempt() -> None:
        if preemptible and is_separation_active():
            raise PitchGuideDeferred("Stem separation active; deferring pitch guide extraction.")

    is_three_stem = (
        primary is not None
        and "(lead vocals)" in primary.stem.casefold()
        and backing is not None
    )

    lead_yield_fallback = False
    dual_stem_recovered_frames = 0
    stem_split_health: Optional[str] = None
    lead_coverage_ratio: Optional[float] = None
    backing_dominance_ratio: Optional[float] = None
    periodicity_arr: Optional[np.ndarray] = None
    dominance_arr: Optional[np.ndarray] = None
    recovered_arr: Optional[np.ndarray] = None

    if is_three_stem and primary is not None and backing is not None:
        _check_preempt()
        with batch_gpu_use():
            dual = _track_dual_vocal_f0(primary, backing, check=_check_preempt)
        _check_preempt()

        lead_track = dual["lead"]
        fused_track = dual["fused"]
        lead_end_ms = float(lead_track["times_s"][-1]) * 1000.0 if lead_track["times_s"].size else 0.0
        fused_end_ms = float(fused_track["times_s"][-1]) * 1000.0 if fused_track["times_s"].size else 0.0
        max_end_ms = max(lead_end_ms, fused_end_ms)
        if max_end_ms > 0.0 or lead_track["times_s"].size or fused_track["times_s"].size:
            n_grid = int(math.floor(max(0.0, max_end_ms) / GUIDE_HOP_MS)) + 1
            common_t_ms = np.arange(n_grid, dtype=np.int64) * GUIDE_HOP_MS
        else:
            common_t_ms = np.zeros(0, dtype=np.int64)

        lead_grid = resample_pitch_track(
            lead_track["times_s"],
            lead_track["hz"],
            lead_track["voiced"],
            lead_track["conf"],
            lead_track["db"],
            hop_ms=GUIDE_HOP_MS,
            target_t_ms=common_t_ms,
            periodicity=lead_track["periodicity"],
        )
        fused_grid = resample_pitch_track(
            fused_track["times_s"],
            fused_track["hz"],
            fused_track["voiced"],
            fused_track["conf"],
            fused_track["db"],
            hop_ms=GUIDE_HOP_MS,
            target_t_ms=common_t_ms,
            periodicity=fused_track["periodicity"],
        )
        backing_db_grid = _resample_scalar_track(
            dual["backing_times_s"],
            dual["backing_db"],
            common_t_ms,
            default=-120.0,
        )

        audit = audit_lead_vocal_yield(
            common_t_ms,
            lead_grid["voiced"],
            fused_grid["voiced"],
            lead_grid["db"],
            backing_db_grid,
            fused_grid["db"],
            lyric_spans_ms=lyric_spans,
        )
        lead_coverage_ratio = round(float(audit["lead_coverage"]), 4)
        backing_dominance_ratio = round(float(audit["backing_dominance"]), 4)
        active_voiced_count = int(np.sum(lead_grid["voiced"] | fused_grid["voiced"]))
        dominance_arr = compute_lead_dominance(lead_grid["db"], backing_db_grid)
        t_ms = common_t_ms

        if not audit["reliable"]:
            tier = 3
            source = "combined_vocals_f0"
            lead_yield_fallback = True
            dual_stem_recovered_frames = 0
            midi_arr = fused_grid["midi"]
            voiced_arr = fused_grid["voiced"]
            conf_arr = fused_grid["conf"]
            db_arr = fused_grid["db"]
            periodicity_arr = fused_grid.get("periodicity")
        else:
            tier = 2
            source = "lead_vocals_f0"
            lead_yield_fallback = False
            arb = arbitrate_dual_stem_tracks(
                common_t_ms,
                lead_grid,
                fused_grid,
                lyric_spans_ms=lyric_spans,
                hop_ms=GUIDE_HOP_MS,
            )
            midi_arr = arb["midi"]
            voiced_arr = arb["voiced"]
            conf_arr = arb["conf"]
            db_arr = arb["db"]
            periodicity_arr = arb["periodicity"]
            recovered_arr = arb.get("recovered_mask")
            dual_stem_recovered_frames = int(arb["recovered_frames"])

        recovered_ratio = (
            (dual_stem_recovered_frames / active_voiced_count)
            if active_voiced_count > 0
            else 0.0
        )
        stem_split_health = classify_stem_split_health(
            lead_coverage_ratio,
            backing_dominance_ratio,
            reliable=bool(audit["reliable"]),
            recovered_ratio=recovered_ratio,
        )
    else:
        if primary is not None and "(lead vocals)" in primary.stem.casefold():
            stem_path = primary
            tier = 2
            source = "lead_vocals_f0"
            combined = False
        elif full is not None:
            stem_path = full
            tier = 3
            source = "combined_vocals_f0"
            combined = True
        elif primary is not None:
            stem_path = primary
            tier = 3
            source = "combined_vocals_f0"
            combined = True
        else:
            return _build_key_only_payload(fingerprint, key_tonic, key_mode, scale_pcs, sc_dur_ms)

        _check_preempt()
        with batch_gpu_use():
            track = _track_vocal_f0(stem_path, combined=combined, check=_check_preempt)
        _check_preempt()

        grid = resample_pitch_track(
            track["times_s"],
            track["hz"],
            track["voiced"],
            track["conf"],
            track["db"],
            hop_ms=GUIDE_HOP_MS,
            periodicity=track.get("periodicity"),
            dominance=track.get("dominance"),
        )
        t_ms = grid["t_ms"]
        midi_arr = grid["midi"]
        voiced_arr = grid["voiced"]
        conf_arr = grid["conf"]
        db_arr = grid["db"]
        periodicity_arr = grid.get("periodicity")
        dominance_arr = grid.get("dominance")

    # Universal continuity & octave-jump scrubbing for all vocal-stem extractions.
    soft_mask = np.zeros(t_ms.size, dtype=bool)
    midi_arr, new_voiced, scrub_soft = scrub_harmony_jumps(
        midi_arr,
        voiced_arr,
        hop_ms=GUIDE_HOP_MS,
    )
    dropped_edge = int(np.sum(voiced_arr & (~new_voiced)))
    harmony_scrubbed_frames = int(np.sum(scrub_soft)) + dropped_edge
    voiced_arr = new_voiced
    soft_mask |= scrub_soft
    soft_mask |= voiced_arr & (conf_arr < SOFT_CONF_THRESHOLD)

    voiced_arr, lyrics_gated = gate_frames_by_lyric_spans(t_ms, voiced_arr, lyric_spans)

    spoken_mask = detect_spoken_frames(
        t_ms,
        voiced_arr,
        conf_arr,
        db_arr,
        midi_arr,
        hop_ms=GUIDE_HOP_MS,
    )

    pitched_notes = segment_guide_notes(
        t_ms,
        midi_arr,
        voiced_arr,
        conf_arr,
        db_arr,
        soft_mask=soft_mask,
        spoken_mask=spoken_mask,
        periodicity=periodicity_arr,
        lead_dominance=dominance_arr,
        recovered_mask=recovered_arr,
        hop_ms=GUIDE_HOP_MS,
    )

    tuning_cents = 0
    if pitched_notes:
        devs = [n["midi_exact"] - round(n["midi_exact"]) for n in pitched_notes]
        wts = [float(max(1, n["end_ms"] - n["start_ms"])) for n in pitched_notes]
        tuning_cents = int(round(100.0 * _weighted_median(devs, wts)))
        for note in pitched_notes:
            note["midi_note"] = max(0, min(127, int(round(note["midi_exact"] - tuning_cents / 100.0))))

    # Build spoken/rap unscored notes.
    sung_mask = voiced_arr & (~spoken_mask) & np.isfinite(midi_arr)
    global_med = int(round(float(np.median(midi_arr[sung_mask])))) if np.any(sung_mask) else 60
    peak_db = (
        float(np.percentile(db_arr[voiced_arr], 95))
        if np.any(voiced_arr)
        else (float(np.percentile(db_arr, 95)) if db_arr.size else 0.0)
    )
    spoken_notes: list[dict[str, Any]] = []
    for r0, r1 in _contiguous_runs(spoken_mask):
        start_ms = int(t_ms[r0])
        end_ms = int(t_ms[r1 - 1]) + GUIDE_HOP_MS
        reg_voiced = voiced_arr[r0:r1] & np.isfinite(midi_arr[r0:r1])
        reg_midis = midi_arr[r0:r1][reg_voiced]
        midi_num = int(round(float(np.median(reg_midis)))) if reg_midis.size >= 5 else global_med
        midi_num = max(0, min(127, midi_num))
        sung_ratio = float(np.sum(reg_voiced)) / max(1, r1 - r0)
        energy_db = round(float(np.mean(db_arr[r0:r1])) - peak_db, 1)
        spoken_notes.append({
            "start_ms": start_ms,
            "end_ms": end_ms,
            "midi_note": midi_num,
            "midi_exact": float(midi_num),
            "confidence": round(sung_ratio, 2),
            "energy_db": energy_db,
            "vibrato": False,
            "glide": False,
            "spoken": True,
            "harmony": False,
            "recovered": False,
        })

    all_notes = sorted(pitched_notes + spoken_notes, key=lambda n: (n["start_ms"], n["end_ms"]))
    if not all_notes:
        return _build_key_only_payload(fingerprint, key_tonic, key_mode, scale_pcs, sc_dur_ms)

    spoken_ms = sum(n["end_ms"] - n["start_ms"] for n in spoken_notes)
    states = np.zeros(t_ms.size, dtype=np.int8)
    valid_voiced = voiced_arr & np.isfinite(midi_arr) & (~spoken_mask)
    states[valid_voiced & (~soft_mask)] = STATE_VOICED
    states[valid_voiced & soft_mask] = STATE_SOFT
    states[spoken_mask] = STATE_SPOKEN
    contour = encode_contour(t_ms, midi_arr, states, hop_ms=GUIDE_HOP_MS)

    dur_ms = max(
        sc_dur_ms,
        int(t_ms[-1]) + GUIDE_HOP_MS if t_ms.size else 0,
        all_notes[-1]["end_ms"],
    )
    return _build_payload(
        tier=tier,
        source=source,
        fingerprint=fingerprint,
        duration_ms=dur_ms,
        key_tonic=key_tonic,
        key_mode=key_mode,
        scale_pcs=scale_pcs,
        tuning_cents=tuning_cents,
        lyrics_gated=lyrics_gated,
        octave_shift=0,
        harmony_scrubbed_frames=harmony_scrubbed_frames,
        spoken_ms=spoken_ms,
        alignment_confidence=None,
        notes=all_notes,
        contour=contour,
        lead_yield_fallback=lead_yield_fallback,
        dual_stem_recovered_frames=dual_stem_recovered_frames,
        stem_split_health=stem_split_health,
        lead_coverage_ratio=lead_coverage_ratio,
        backing_dominance_ratio=backing_dominance_ratio,
    )


def build_and_save_pitch_guide(
    song_dir: Path,
    force: bool = False,
    preemptible: bool = True,
    mode: str = "audio",
) -> dict[str, Any]:
    """Build (or reuse if current) and atomically persist melody/pitch_guide[_midi].json.gz."""
    norm_mode = "midi" if mode == "midi" else "audio"
    with _song_lock(song_dir):
        if not force:
            cached = load_current_pitch_guide(song_dir, mode=norm_mode)
            if cached is not None:
                return cached
        fingerprint = compute_inputs_fingerprint(song_dir, mode=norm_mode)
        payload = _extract_pitch_guide(song_dir, fingerprint, preemptible=preemptible, mode=norm_mode)
        _write_pitch_guide_atomic(song_dir, payload, mode=norm_mode)
        return payload


def schedule_pitch_guide_refresh(song_dir: Path) -> None:
    """Queue a background low-priority pitch guide rebuild (e.g. after 3-stem upgrade)."""
    resolved = Path(song_dir)

    def _job() -> None:
        configure_worker_cpu_threads()
        with background_worker_priority():
            try:
                build_and_save_pitch_guide(resolved, force=True, preemptible=True)
            except PitchGuideDeferred:
                logger.debug("[PitchGuide] Deferred background refresh for %s (separation active)", resolved.name)
            except Exception as exc:
                logger.warning("[PitchGuide] Background refresh failed for %s: %s", resolved.name, exc)

    _heavy_executor.submit(_job)
