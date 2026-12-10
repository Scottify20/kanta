"""44.1 kHz lead-masked, section-level vocal FX analyzer (schema v3)."""
from __future__ import annotations

import math
from pathlib import Path
from typing import Any, Optional

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view

from app.services.analysis.vocal_pitch import decode_pcm, hz_to_midi, load_stereo_channels

FX_SR = 44100
FX_HOP_MS = 200
VOCAL_PROFILE_SCHEMA_VERSION = 3

AUTO_DSP_EFFECTS = ("compression", "brightness", "reverb", "harmony", "width", "pan")


def _vectorized_hop_rms(arr: np.ndarray, hop_samples: int, num_hops: int) -> np.ndarray:
    """Compute per-hop RMS across a 1D signal without Python loops."""
    out = np.zeros(num_hops, dtype=np.float32)
    if arr.size == 0 or num_hops == 0:
        return out
    full_hops = min(num_hops, arr.size // hop_samples)
    if full_hops > 0:
        blocks = arr[: full_hops * hop_samples].reshape(full_hops, hop_samples)
        out[:full_hops] = np.sqrt(np.mean(np.square(blocks, dtype=np.float64), axis=1)).astype(np.float32)
    if full_hops < num_hops:
        rem = arr[full_hops * hop_samples :]
        if rem.size > 0:
            out[full_hops] = float(np.sqrt(np.mean(np.square(rem, dtype=np.float64))))
    return out


def _vectorized_hop_peak(arr: np.ndarray, hop_samples: int, num_hops: int) -> np.ndarray:
    out = np.zeros(num_hops, dtype=np.float32)
    if arr.size == 0 or num_hops == 0:
        return out
    full_hops = min(num_hops, arr.size // hop_samples)
    if full_hops > 0:
        blocks = np.abs(arr[: full_hops * hop_samples].reshape(full_hops, hop_samples))
        out[:full_hops] = np.max(blocks, axis=1).astype(np.float32)
    if full_hops < num_hops:
        rem = arr[full_hops * hop_samples :]
        if rem.size > 0:
            out[full_hops] = float(np.max(np.abs(rem)))
    return out


def _vectorized_hop_spectra(
    mid: np.ndarray,
    sr: int,
    num_hops: int,
    hop_sec: float,
    n_fft: int = 2048,
) -> tuple[np.ndarray, np.ndarray]:
    """Compute one vectorized rfft across the track and average magnitudes per 200ms hop."""
    n_bins = n_fft // 2 + 1
    hop_mag = np.zeros((num_hops, n_bins), dtype=np.float32)
    valid = np.zeros(num_hops, dtype=bool)
    if mid.size < n_fft // 2 or num_hops == 0:
        return hop_mag, valid

    hann = np.hanning(n_fft).astype(np.float32)
    if mid.size < n_fft:
        padded = np.zeros(n_fft, dtype=np.float32)
        padded[: mid.size] = mid
        hop_mag[0] = np.abs(np.fft.rfft(padded * hann)).astype(np.float32) + 1e-9
        valid[0] = True
        return hop_mag, valid

    stft_hop = n_fft // 2
    frames = sliding_window_view(mid, n_fft)[::stft_hop]
    mags = np.abs(np.fft.rfft(frames * hann, axis=1)).astype(np.float32)

    centers_sec = (np.arange(frames.shape[0], dtype=np.float64) * stft_hop + 0.5 * n_fft) / sr
    hop_indices = np.clip((centers_sec / hop_sec).astype(np.int64), 0, num_hops - 1)

    counts = np.bincount(hop_indices, minlength=num_hops)
    accum = np.zeros((num_hops, n_bins), dtype=np.float64)
    np.add.at(accum, hop_indices, mags)

    valid = counts > 0
    hop_mag[valid] = (accum[valid] / counts[valid, None]).astype(np.float32) + 1e-9
    return hop_mag, valid


def _section_hold_curve(
    raw: np.ndarray,
    active_mask: np.ndarray,
    *,
    window_hops: int = 17,
    max_bridge_hops: int = 35,
    default_val: float = 0.0,
    hold_across_breaks: bool = True,
    quantile: float = 0.5,
    smooth_hops: int = 7,
) -> np.ndarray:
    """
    Convert per-hop measurements into a smooth section-level curve:
    - Aggregates ONLY over `active_mask` hops inside a sliding section window (~3.4s default),
      so silent breaths and consonants never drag values down toward zero.
    - Bridges breaths and phrase gaps cleanly, holding section values across pauses instead of
      flickering on/off between words.
    - Applies an edge-padded triangular low-pass pass for glitch-free Verse/Chorus transitions.
    """
    num_hops = raw.size
    if num_hops == 0 or not np.any(active_mask):
        return np.full(num_hops, default_val, dtype=np.float32)

    active_idx = np.flatnonzero(active_mask)
    half_w = max(1, window_hops // 2)
    agg_vals = np.empty(active_idx.size, dtype=np.float32)

    for k, idx in enumerate(active_idx):
        lo = int(np.searchsorted(active_idx, idx - half_w, side="left"))
        hi = int(np.searchsorted(active_idx, idx + half_w, side="right"))
        sl = raw[active_idx[lo:hi]]
        if sl.size == 1:
            agg_vals[k] = float(sl[0])
        elif quantile == 0.5:
            agg_vals[k] = float(np.median(sl))
        else:
            agg_vals[k] = float(np.quantile(sl, quantile))

    out = np.full(num_hops, default_val, dtype=np.float32)
    out[active_idx] = agg_vals

    # Leading edge before first active vocal frame
    first_idx = int(active_idx[0])
    if first_idx > 0:
        if hold_across_breaks:
            out[:first_idx] = agg_vals[0]
        else:
            ramp_len = min(3, first_idx)
            out[first_idx - ramp_len : first_idx] = np.linspace(
                default_val, float(agg_vals[0]), ramp_len + 2
            )[1:-1]

    # Trailing edge after last active vocal frame
    last_idx = int(active_idx[-1])
    if last_idx < num_hops - 1:
        if hold_across_breaks:
            out[last_idx + 1 :] = agg_vals[-1]
        else:
            rem = num_hops - 1 - last_idx
            ramp_len = min(5, rem)
            out[last_idx + 1 : last_idx + 1 + ramp_len] = np.linspace(
                float(agg_vals[-1]), default_val, ramp_len + 2
            )[1:-1]

    # Interior gaps (breaths, line pauses, and instrumental breaks)
    for k in range(active_idx.size - 1):
        a = int(active_idx[k])
        b = int(active_idx[k + 1])
        gap = b - a
        if gap <= 1:
            continue
        va = float(agg_vals[k])
        vb = float(agg_vals[k + 1])
        if hold_across_breaks or gap <= max_bridge_hops:
            out[a + 1 : b] = np.linspace(va, vb, gap + 1)[1:-1]
        else:
            out_len = min(4, (gap - 1) // 2)
            in_len = min(3, (gap - 1) - out_len)
            if out_len > 0:
                out[a + 1 : a + 1 + out_len] = np.linspace(va, default_val, out_len + 2)[1:-1]
            if in_len > 0:
                out[b - in_len : b] = np.linspace(default_val, vb, in_len + 2)[1:-1]

    if smooth_hops >= 3 and out.size >= 3:
        half_s = smooth_hops // 2
        ramp = np.arange(1, half_s + 2, dtype=np.float32)
        kernel = np.concatenate((ramp, ramp[-2::-1]))
        kernel /= float(np.sum(kernel))
        padded = np.pad(out, (half_s, half_s), mode="edge")
        out = np.convolve(padded, kernel, mode="valid").astype(np.float32)

    return out


def _compute_section_compression(
    mid_rms: np.ndarray,
    mid_peak: np.ndarray,
    active_mask: np.ndarray,
    *,
    window_hops: int = 21,
) -> np.ndarray:
    """
    Estimate vocal compression at the section level (~4.2s windows) from active lead frames
    using both peak-to-RMS crest factor and macro-dynamic RMS spread (p90 - p25 in dB).
    """
    num_hops = mid_rms.size
    if num_hops == 0 or not np.any(active_mask):
        return np.zeros(num_hops, dtype=np.float32)

    active_idx = np.flatnonzero(active_mask)
    rms_db = (20.0 * np.log10(np.maximum(mid_rms, 1e-6))).astype(np.float32)
    crest_db = (20.0 * np.log10(np.maximum(mid_peak / (mid_rms + 1e-9), 1.0))).astype(np.float32)

    half_w = max(2, window_hops // 2)
    raw_comp = np.zeros(num_hops, dtype=np.float32)

    for idx in active_idx:
        lo = int(np.searchsorted(active_idx, idx - half_w, side="left"))
        hi = int(np.searchsorted(active_idx, idx + half_w, side="right"))
        win_idx = active_idx[lo:hi]
        med_crest = float(np.median(crest_db[win_idx]))
        crest_score = max(0.0, min(1.0, (14.5 - med_crest) / 7.0))

        if win_idx.size >= 5:
            p90, p25 = np.percentile(rms_db[win_idx], [90, 25])
            dyn_spread = max(0.0, float(p90 - p25))
            spread_score = max(0.0, min(1.0, (11.5 - dyn_spread) / 7.5))
            raw_comp[idx] = 0.62 * crest_score + 0.38 * spread_score
        else:
            raw_comp[idx] = crest_score

    return _section_hold_curve(
        raw_comp,
        active_mask,
        window_hops=window_hops,
        default_val=0.0,
        hold_across_breaks=True,
        quantile=0.5,
        smooth_hops=9,
    )


def _analyze_phrase_reverb(
    tail_signal: np.ndarray,
    sr: int,
    voiced_mask: np.ndarray,
    times: np.ndarray,
    num_hops: int,
    hop_sec: float,
    *,
    backing_rms_10ms: Optional[np.ndarray] = None,
) -> tuple[np.ndarray, dict[str, Any]]:
    """
    Measure reverb decay (RT60 + tail brightness) at phrase endings from full stereo vocals,
    gated against rising backing vocal phrases, and propagate across each full phrase.
    """
    tail_reverb = np.zeros(num_hops, dtype=np.float32)
    default_summary = {
        "reverb_size": "medium",
        "reverb_tone": "neutral",
    }
    if tail_signal.size == 0 or times.size < 4 or not np.any(voiced_mask):
        return tail_reverb, default_summary

    env_step = max(1, int(sr * 0.01))
    n_env = tail_signal.size // env_step
    if n_env < 20:
        return tail_reverb, default_summary

    reshaped = tail_signal[: n_env * env_step].reshape(n_env, env_step)
    env_rms = np.sqrt(np.mean(np.square(reshaped, dtype=np.float64), axis=1)).astype(np.float32)
    env_db = (20.0 * np.log10(np.maximum(env_rms, 1e-6))).astype(np.float32)

    padded = np.concatenate(([False], voiced_mask, [False]))
    changes = np.flatnonzero(padded[1:] != padded[:-1])
    runs = list(zip(changes[0::2], changes[1::2]))

    n_fft_tail = 1024 if sr >= 32000 else 512
    tail_hann = np.hanning(n_fft_tail).astype(np.float32)
    tail_freqs = np.fft.rfftfreq(n_fft_tail, d=1.0 / sr)
    tail_hi_mask = (tail_freqs >= 2400.0) & (tail_freqs <= 10000.0)
    tail_core_mask = (tail_freqs >= 150.0) & (tail_freqs <= 10000.0)

    rt60_estimates: list[float] = []
    tail_hf_ratios: list[float] = []

    for idx, (v_start, v_end) in enumerate(runs):
        t_start = float(times[v_start])
        t_end = float(times[min(v_end - 1, times.size - 1)])
        phrase_dur = t_end - t_start
        if phrase_dur < 0.20:
            continue
        next_start = float(times[runs[idx + 1][0]]) if idx + 1 < len(runs) else (tail_signal.size / sr)
        gap_dur = next_start - t_end
        if gap_dur < 0.24:
            continue

        e0 = int(round(t_end * 100.0))
        if e0 < 10 or e0 + 18 >= n_env:
            continue
        pre_level_db = float(np.percentile(env_db[max(0, e0 - 15) : e0], 85))
        if pre_level_db < -42.0:
            continue

        tail_len_frames = min(int(round(min(gap_dur, 1.5) * 100.0)), n_env - e0)
        if tail_len_frames < 18:
            continue

        if backing_rms_10ms is not None and e0 + tail_len_frames <= backing_rms_10ms.size:
            pre_rms = float(np.percentile(env_rms[max(0, e0 - 15) : e0], 85))
            mid_gap_back = float(np.percentile(backing_rms_10ms[e0 + 8 : e0 + tail_len_frames], 80))
            if pre_rms > 1e-5 and mid_gap_back > (0.55 * pre_rms):
                continue

        tail_db = env_db[e0 : e0 + tail_len_frames]
        early_end = min(tail_len_frames, 36)
        early_db = float(np.mean(tail_db[6:early_end]))
        drop_db = max(0.0, pre_level_db - early_db)
        reverb_strength = max(0.0, min(1.0, (30.0 - drop_db) / 20.0))

        active_tail = np.flatnonzero(tail_db >= pre_level_db - 36.0)
        if active_tail.size >= 12 and reverb_strength > 0.15:
            x = active_tail.astype(np.float64) * 0.01
            y = tail_db[active_tail].astype(np.float64)
            slope = float(np.polyfit(x, y, 1)[0])
            if slope < -4.0:
                rt60_estimates.append(max(0.25, min(4.5, -60.0 / slope)))

        s_tail0 = int((t_end + 0.08) * sr)
        s_tail1 = min(tail_signal.size, int((t_end + min(0.45, gap_dur * 0.8)) * sr))
        if reverb_strength > 0.2 and s_tail1 - s_tail0 >= n_fft_tail:
            tail_seg = tail_signal[s_tail0:s_tail1]
            t_frames = sliding_window_view(tail_seg, n_fft_tail)[:: (n_fft_tail // 2)]
            spec = np.mean(np.abs(np.fft.rfft(t_frames * tail_hann, axis=1)), axis=0) + 1e-9
            core_sum = float(np.sum(spec[tail_core_mask])) + 1e-9
            tail_hf_ratios.append(float(np.sum(spec[tail_hi_mask]) / core_sum))

        h_start = max(0, int(max(t_start, t_end - 6.0) / hop_sec))
        h_end = min(num_hops, int(math.ceil((t_end + min(0.8, gap_dur)) / hop_sec)))
        if h_end > h_start:
            tail_reverb[h_start:h_end] = np.maximum(tail_reverb[h_start:h_end], reverb_strength)

    if rt60_estimates:
        med_rt60 = float(np.median(rt60_estimates))
        reverb_size = "small" if med_rt60 < 0.85 else ("large" if med_rt60 > 1.75 else "medium")
    else:
        reverb_size = "medium"

    if tail_hf_ratios:
        med_hf = float(np.median(tail_hf_ratios))
        reverb_tone = "dark" if med_hf < 0.16 else ("bright" if med_hf > 0.30 else "neutral")
    else:
        reverb_tone = "neutral"

    return tail_reverb, {
        "reverb_size": reverb_size,
        "reverb_tone": reverb_tone,
    }


def compute_fx_segments(
    mid: np.ndarray,
    side: np.ndarray,
    left: np.ndarray,
    right: np.ndarray,
    sr: int,
    pitches_arr: np.ndarray,
    voiced_mask: np.ndarray,
    times: np.ndarray,
    *,
    backing_audio_path: Optional[Path] = None,
    full_vocal_audio_path: Optional[Path] = None,
    bpm: Optional[float] = None,
    analysis_source: str = "full_vocals",
) -> tuple[dict[str, Any], dict[str, Any]]:
    del bpm  # Delay repeats stay BPM-synced client-side when enabled manually.
    hop_sec = FX_HOP_MS / 1000.0
    hop_samples = max(1, int(sr * hop_sec))
    num_hops = int(math.ceil(mid.size / hop_samples)) if mid.size > 0 else 0
    empty_summary = {
        "reverb_size": "medium",
        "reverb_tone": "neutral",
        "delay_subdivision": None,
        "delay_ms": None,
        "has_telephone_sections": False,
        "has_hard_autotune": False,
        "baseline_brightness": 0.5,
        "has_pan_automation": False,
        "analysis_source": analysis_source,
        "sample_rate": sr,
        "auto_fx": list(AUTO_DSP_EFFECTS),
    }
    if num_hops == 0:
        return {
            "hop_ms": FX_HOP_MS,
            "loudness": [],
            "reverb": [],
            "delay": [],
            "harmony": [],
            "width": [],
            "grit": [],
            "filter": [],
            "brightness": [],
            "autotune": [],
            "compression": [],
        }, empty_summary

    backing_mono: Optional[np.ndarray] = None
    backing_rms_10ms: Optional[np.ndarray] = None
    if backing_audio_path is not None and backing_audio_path.is_file():
        try:
            backing_mono = decode_pcm(backing_audio_path, sr, channels=1)
            step10 = max(1, int(sr * 0.01))
            n10 = backing_mono.size // step10
            if n10 >= 20:
                blk = backing_mono[: n10 * step10].reshape(n10, step10)
                backing_rms_10ms = np.sqrt(np.mean(np.square(blk, dtype=np.float64), axis=1)).astype(
                    np.float32
                )
        except Exception:
            backing_mono = None
            backing_rms_10ms = None

    full_mid: Optional[np.ndarray] = None
    full_side: Optional[np.ndarray] = None
    if full_vocal_audio_path is not None and full_vocal_audio_path.is_file():
        try:
            fm, fs, _, _ = load_stereo_channels(full_vocal_audio_path, sr)
            if fm.size > 0:
                full_mid, full_side = fm, fs
        except Exception:
            full_mid = full_side = None

    # 1. Vectorized energy, stereo width, pan, and backing RMS at 44.1 kHz.
    mid_rms = _vectorized_hop_rms(mid, hop_samples, num_hops)
    side_rms = _vectorized_hop_rms(side, hop_samples, num_hops) if side.size else np.zeros(num_hops, dtype=np.float32)
    left_rms = _vectorized_hop_rms(left, hop_samples, num_hops) if left.size else mid_rms
    right_rms = _vectorized_hop_rms(right, hop_samples, num_hops) if right.size else mid_rms
    back_rms = _vectorized_hop_rms(backing_mono, hop_samples, num_hops) if backing_mono is not None else np.zeros(num_hops, dtype=np.float32)
    mid_peak = _vectorized_hop_peak(mid, hop_samples, num_hops)

    peak_rms = float(np.percentile(mid_rms[mid_rms > 1e-5], 95)) if np.any(mid_rms > 1e-5) else 1.0
    loudness = np.clip(mid_rms / max(peak_rms, 1e-5), 0.0, 1.0).astype(np.float32)

    # 2. Per-hop voiced ratios & Auto-Tune pitch-lock metadata.
    voiced_ratio = np.zeros(num_hops, dtype=np.float32)
    autotune = np.zeros(num_hops, dtype=np.float32)

    midis_all = np.zeros_like(pitches_arr, dtype=np.float32)
    if np.any(voiced_mask):
        midis_all[voiced_mask] = hz_to_midi(pitches_arr[voiced_mask])

    if times.size > 0:
        edges = np.arange(num_hops + 1, dtype=np.float64) * hop_sec
        bounds = np.searchsorted(times, edges)
        for h in range(num_hops):
            i0 = int(bounds[h])
            i1 = min(int(bounds[h + 1]), voiced_mask.size)
            if i1 <= i0:
                continue
            sl_mask = voiced_mask[i0:i1]
            v_count = int(np.sum(sl_mask))
            voiced_ratio[h] = v_count / float(i1 - i0)
            if v_count >= 5:
                v_midis = midis_all[i0:i1][sl_mask]
                med_err = float(np.median(np.abs(v_midis - np.round(v_midis))))
                diffs = np.abs(np.diff(v_midis))
                sustain_diffs = diffs[diffs < 0.65]
                wobble = float(np.median(sustain_diffs)) if sustain_diffs.size >= 2 else 0.12
                lock_score = max(0.0, min(1.0, (0.20 - med_err) / 0.14))
                flat_score = max(0.0, min(1.0, (0.09 - wobble) / 0.075))
                step_bonus = 0.15 if np.any(diffs >= 0.85) and med_err < 0.14 else 0.0
                autotune[h] = max(0.0, min(1.0, 0.55 * lock_score + 0.45 * flat_score + step_bonus))

    # Strict lead-only mask: excludes silent gaps AND any frames dominated by backing vocals.
    lead_active = (mid_rms > 1e-4) & (voiced_ratio >= 0.35) & (loudness >= 0.12)
    if backing_mono is not None:
        lead_dominance = mid_rms / (mid_rms + back_rms + 1e-6)
        lead_only_mask = lead_active & (lead_dominance >= 0.58)
        if int(np.sum(lead_only_mask)) < 6:
            lead_only_mask = lead_active
    else:
        lead_only_mask = lead_active

    # 3. Section-level Compression (4.2s windowed crest + RMS dynamic spread on lead-only frames).
    compression = _compute_section_compression(mid_rms, mid_peak, lead_only_mask, window_hops=21)

    # 4. 44.1 kHz STFT Brightness (true full-bandwidth vocal air up to 12 kHz, section-held).
    n_fft = 2048 if sr >= 32000 else 1024
    hop_mag, mag_valid = _vectorized_hop_spectra(mid, sr, num_hops, hop_sec, n_fft=n_fft)
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / sr).astype(np.float32)

    vocal_span = (freqs >= 80.0) & (freqs <= min(12000.0, sr * 0.46))
    low_band = (freqs >= 80.0) & (freqs < 350.0)
    air_band = (freqs >= 3500.0) & (freqs <= min(12000.0, sr * 0.46))

    raw_brightness = np.full(num_hops, 0.5, dtype=np.float32)
    bright_mask = lead_only_mask & mag_valid
    if np.any(bright_mask):
        m = hop_mag[bright_mask]
        p = np.square(m, dtype=np.float64)
        span_mag = m[:, vocal_span]
        span_freqs = freqs[vocal_span]
        centroid_hz = np.sum(span_mag * span_freqs[None, :], axis=1) / (np.sum(span_mag, axis=1) + 1e-9)

        low_mean = np.mean(p[:, low_band], axis=1) + 1e-12
        air_mean = np.mean(p[:, air_band], axis=1) + 1e-12
        air_low_db = (10.0 * np.log10(air_mean / low_mean)).astype(np.float32)

        cent_norm = np.clip((centroid_hz - 1050.0) / 2900.0, 0.0, 1.0)
        tilt_norm = np.clip((air_low_db + 24.0) / 22.0, 0.0, 1.0)
        raw_brightness[bright_mask] = np.clip(0.55 * cent_norm + 0.45 * tilt_norm, 0.0, 1.0)

    brightness = _section_hold_curve(
        raw_brightness,
        bright_mask,
        window_hops=19,
        default_val=0.5,
        hold_across_breaks=True,
        quantile=0.5,
        smooth_hops=9,
    )
    baseline_brightness = (
        round(float(np.median(raw_brightness[bright_mask])), 2) if np.any(bright_mask) else 0.5
    )

    # 5. Section-level Doubler / Stereo Width on lead-only frames.
    stereo_ratio = side_rms / (mid_rms + side_rms + 1e-5)
    raw_width = np.where(
        lead_only_mask,
        np.clip((stereo_ratio - 0.10) / 0.44, 0.0, 1.0),
        0.0,
    ).astype(np.float32)
    width = _section_hold_curve(
        raw_width,
        lead_only_mask,
        window_hops=17,
        default_val=0.0,
        hold_across_breaks=True,
        quantile=0.55,
        smooth_hops=7,
    )

    # 6. Section-level Chorus / Harmony (genuine 3-stem Backing vs Lead ratio; strict wide fallback on 2-stem).
    if backing_mono is not None:
        harmony_active = (mid_rms >= (0.04 * peak_rms)) | (back_rms >= (0.05 * peak_rms))
        back_share = back_rms / (mid_rms + back_rms + 1e-5)
        # Subtract 10% bleed floor so faint splitter bleed never triggers Harmony on solo verses.
        raw_harmony = np.where(
            harmony_active,
            np.clip((back_share - 0.10) / 0.62, 0.0, 1.0),
            0.0,
        ).astype(np.float32)
        harmony = _section_hold_curve(
            raw_harmony,
            harmony_active,
            window_hops=13,
            max_bridge_hops=18,
            default_val=0.0,
            hold_across_breaks=False,
            quantile=0.60,
            smooth_hops=7,
        )
    else:
        raw_harmony = np.where(
            lead_only_mask,
            np.clip((stereo_ratio - 0.26) / 0.40, 0.0, 1.0),
            0.0,
        ).astype(np.float32)
        harmony = _section_hold_curve(
            raw_harmony,
            lead_only_mask,
            window_hops=15,
            max_bridge_hops=18,
            default_val=0.0,
            hold_across_breaks=False,
            quantile=0.55,
            smooth_hops=7,
        )

    # 7. Section-level Reverb from full-vocal phrase-tail decay + stereo diffusion.
    tail_source = full_mid if full_mid is not None else mid
    tail_reverb, reverb_summary = _analyze_phrase_reverb(
        tail_source,
        sr,
        voiced_mask,
        times,
        num_hops,
        hop_sec,
        backing_rms_10ms=backing_rms_10ms if full_mid is not None else None,
    )

    if full_mid is not None and full_side is not None:
        f_mid_rms = _vectorized_hop_rms(full_mid, hop_samples, num_hops)
        f_side_rms = _vectorized_hop_rms(full_side, hop_samples, num_hops)
        f_stereo_ratio = f_side_rms / (f_mid_rms + f_side_rms + 1e-5)
        low_backing = back_rms <= (0.35 * np.maximum(mid_rms, 0.08 * peak_rms))
        eff_stereo = np.where(low_backing, np.maximum(stereo_ratio, f_stereo_ratio), stereo_ratio)
    else:
        eff_stereo = stereo_ratio

    diffuse_unvoiced = np.where(
        (voiced_ratio < 0.35) & (loudness > 0.03),
        np.clip((eff_stereo - 0.08) / 0.50, 0.0, 1.0),
        np.clip((eff_stereo - 0.16) / 0.55, 0.0, 1.0) * 0.45,
    ).astype(np.float32)
    raw_reverb = np.clip(
        np.maximum(tail_reverb, 0.65 * tail_reverb + 0.50 * diffuse_unvoiced),
        0.0,
        1.0,
    ).astype(np.float32)
    reverb_active = lead_only_mask | (tail_reverb >= 0.15)
    reverb = _section_hold_curve(
        raw_reverb,
        reverb_active,
        window_hops=21,
        default_val=0.0,
        hold_across_breaks=True,
        quantile=0.65,
        smooth_hops=9,
    )

    # 8. Section-level Stereo Pan on lead-only frames (returns to center during long breaks).
    raw_pan = np.where(
        lead_only_mask,
        (right_rms - left_rms) / (right_rms + left_rms + 1e-6),
        0.0,
    ).astype(np.float32)
    pan_curve = _section_hold_curve(
        raw_pan,
        lead_only_mask,
        window_hops=11,
        max_bridge_hops=15,
        default_val=0.0,
        hold_across_breaks=False,
        quantile=0.5,
        smooth_hops=7,
    )
    has_pan = bool(int(np.sum(np.abs(pan_curve[lead_only_mask]) >= 0.20)) >= 5)

    voiced_at = autotune[lead_only_mask]
    has_hard_autotune = bool(voiced_at.size >= 8 and float(np.percentile(voiced_at, 75)) >= 0.68)

    zeros = [0.0] * num_hops
    fx_segments: dict[str, Any] = {
        "hop_ms": FX_HOP_MS,
        "loudness": [round(float(v), 2) for v in loudness],
        "reverb": [round(float(v), 2) for v in np.clip(reverb, 0.0, 1.0)],
        "delay": zeros,
        "harmony": [round(float(v), 2) for v in np.clip(harmony, 0.0, 1.0)],
        "width": [round(float(v), 2) for v in np.clip(width, 0.0, 1.0)],
        "grit": zeros,
        "filter": zeros,
        "brightness": [round(float(v), 2) for v in np.clip(brightness, 0.0, 1.0)],
        "autotune": [round(float(v), 2) for v in autotune],
        "compression": [round(float(v), 2) for v in np.clip(compression, 0.0, 1.0)],
    }
    if has_pan:
        fx_segments["pan"] = [round(float(v), 2) for v in np.clip(pan_curve, -1.0, 1.0)]

    fx_summary = {
        **reverb_summary,
        "delay_subdivision": None,
        "delay_ms": None,
        "has_telephone_sections": False,
        "has_hard_autotune": has_hard_autotune,
        "baseline_brightness": baseline_brightness,
        "has_pan_automation": has_pan,
        "analysis_source": analysis_source,
        "sample_rate": sr,
        "auto_fx": list(AUTO_DSP_EFFECTS),
    }
    return fx_segments, fx_summary