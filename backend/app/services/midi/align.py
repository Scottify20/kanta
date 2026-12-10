"""Pitch-aware audio-to-MIDI alignment: prefix-anchored DP lyrics, 10 ms chroma+onset FFT & 40 ms DTW warp."""
from __future__ import annotations

from difflib import SequenceMatcher
import math
from pathlib import Path
import re
from typing import Any, Optional
import xml.etree.ElementTree as ET

import numpy as np

from app.services.lyrics.service import get_lyrics_offset_ms
from app.services.midi.metadata import format_ttml_time, norm_words, parse_ttml_clock, read_sidecar
from app.services.midi.parser import build_melody_guide_from_notes
from app.services.analysis.vocal_pitch import PITCH_SR, decode_pcm, hz_to_midi, run_pitch_tracker

_LRC_TIME_RE = re.compile(r"\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]")
_TTML_TIMED_TAG_RE = re.compile(r"<((?:[a-zA-Z_][\w.-]*:)?(?:div|p|span))\b([^>]*?)(/?)>")
_TTML_BODY_TAG_RE = re.compile(r"<((?:[a-zA-Z_][\w.-]*:)?body)\b([^>]*?)>")
_TTML_ATTR_RE = re.compile(r'\b(begin|end|dur)\s*=\s*(["\'])([^"\']+)\2')


def _fold_semitone_mod12(shift: int) -> int:
    """Fold a semitone shift into [-6, +5] so octave offsets (-12, +12) map to 0 on the backing band."""
    return ((int(shift) + 6) % 12) - 6


def load_song_lyric_lines(song_dir: Path) -> list[dict[str, Any]]:
    lyrics_dir = song_dir / "lyrics"
    if not lyrics_dir.is_dir():
        return []
    offset_ms = get_lyrics_offset_ms(lyrics_dir)

    ttml_files = sorted(lyrics_dir.glob("*.ttml"))
    if ttml_files:
        try:
            root = ET.fromstring(ttml_files[0].read_text(encoding="utf-8", errors="ignore"))
            lines: list[dict[str, Any]] = []
            for elem in root.iter():
                if not elem.tag.endswith("}p") and elem.tag != "p":
                    continue
                b_s = parse_ttml_clock(elem.attrib.get("begin", ""))
                e_s = parse_ttml_clock(elem.attrib.get("end", ""))
                if b_s is None:
                    continue
                chunks: list[str] = []
                if elem.text:
                    chunks.append(elem.text)
                for child in elem:
                    role = next((v for k, v in child.attrib.items() if k.endswith("role")), "")
                    if role == "x-bg":
                        if child.tail:
                            chunks.append(child.tail)
                        continue
                    chunks.append("".join(child.itertext()))
                    if child.tail:
                        chunks.append(child.tail)
                text = re.sub(r"\s+", " ", "".join(chunks)).strip()
                if not text:
                    continue
                start_ms = max(0, int(round(b_s * 1000.0)) + offset_ms)
                end_ms = max(
                    start_ms + 100,
                    int(round((e_s if e_s is not None else b_s + 2.0) * 1000.0)) + offset_ms,
                )
                lines.append({"start_ms": start_ms, "end_ms": end_ms, "text": text})
            if lines:
                return sorted(lines, key=lambda l: l["start_ms"])
        except Exception:
            pass

    lrc_files = sorted(lyrics_dir.glob("*.lrc"))
    if lrc_files:
        try:
            raw_text = lrc_files[0].read_text(encoding="utf-8", errors="ignore")
            lrc_lines: list[dict[str, Any]] = []
            for raw_line in raw_text.splitlines():
                matches = list(_LRC_TIME_RE.finditer(raw_line))
                if not matches:
                    continue
                lyric_body = _LRC_TIME_RE.sub("", raw_line).strip()
                if not lyric_body:
                    continue
                for m in matches:
                    mins = int(m.group(1))
                    secs = int(m.group(2))
                    frac = m.group(3) or "0"
                    frac_ms = int(frac.ljust(3, "0")[:3])
                    start_ms = max(0, (mins * 60 + secs) * 1000 + frac_ms + offset_ms)
                    lrc_lines.append({"start_ms": start_ms, "end_ms": start_ms + 2500, "text": lyric_body})
            lrc_lines.sort(key=lambda l: l["start_ms"])
            for i in range(len(lrc_lines) - 1):
                lrc_lines[i]["end_ms"] = max(lrc_lines[i]["start_ms"] + 200, lrc_lines[i + 1]["start_ms"])
            return lrc_lines
        except Exception:
            pass
    return []


def _ensure_studio_lyrics_synced(song_dir: Path, vocal_stem: Optional[Path], vfeat: Optional[dict[str, Any]]) -> None:
    if vocal_stem is None or vfeat is None:
        return
    lyrics_dir = song_dir / "lyrics"
    if not lyrics_dir.is_dir():
        return
    if get_lyrics_offset_ms(lyrics_dir) != 0:
        return
    sidecar = read_sidecar(song_dir)
    if isinstance(sidecar.get("lyrics_sync"), dict):
        return
    try:
        from app.services.lyrics.sync import auto_sync_song_lyrics

        auto_sync_song_lyrics(
            song_dir,
            vocal_path=vocal_stem,
            voiced_mask=vfeat["voiced_mask"],
            times=vfeat["times"],
            apply=True,
            force=False,
        )
    except Exception:
        pass


def inverse_warp_studio_ttml(
    ttml_path: Path,
    song_offset_ms: int,
    *,
    anchors: list[tuple[float, float]],
    tempo_ratio: float,
    offset_ms: float,
    midi_duration_ms: int,
) -> Optional[str]:
    try:
        raw_xml = ttml_path.read_text(encoding="utf-8-sig")
    except OSError:
        return None
    if not raw_xml.strip():
        return None

    safe_ratio = tempo_ratio if 0.5 <= tempo_ratio <= 2.0 else 1.0
    use_anchors = len(anchors) >= 2
    xs = [a[0] for a in anchors] if use_anchors else []
    ys = [a[1] for a in anchors] if use_anchors else []

    def _audio_to_midi_ms(raw_ttml_ms: float) -> int:
        audio_ms = raw_ttml_ms + song_offset_ms
        if use_anchors:
            if audio_ms <= ys[0]:
                val = xs[0] + (audio_ms - ys[0]) / safe_ratio
            elif audio_ms >= ys[-1]:
                val = xs[-1] + (audio_ms - ys[-1]) / safe_ratio
            else:
                val = float(np.interp(audio_ms, ys, xs))
        else:
            val = (audio_ms - offset_ms) / safe_ratio
        return max(0, int(round(val)))

    rewritten_count = 0

    def _rewrite_timed_tag(match: re.Match[str]) -> str:
        nonlocal rewritten_count
        tag_name, attrs, self_close = match.group(1), match.group(2), match.group(3)
        parsed_vals: dict[str, float] = {}
        for m in _TTML_ATTR_RE.finditer(attrs):
            attr_name = m.group(1)
            if attr_name in ("begin", "end"):
                sec = parse_ttml_clock(m.group(3))
                if sec is not None:
                    parsed_vals[attr_name] = sec * 1000.0

        if not parsed_vals:
            return match.group(0)

        new_begin: Optional[int] = (
            _audio_to_midi_ms(parsed_vals["begin"]) if "begin" in parsed_vals else None
        )
        new_end: Optional[int] = (
            _audio_to_midi_ms(parsed_vals["end"]) if "end" in parsed_vals else None
        )
        if new_begin is not None and new_end is not None:
            new_end = max(new_begin + 30, new_end)

        def _replace_attr(am: re.Match[str]) -> str:
            nonlocal rewritten_count
            name, quote_ch = am.group(1), am.group(2)
            if name == "begin" and new_begin is not None:
                rewritten_count += 1
                return f"begin={quote_ch}{format_ttml_time(new_begin)}{quote_ch}"
            if name == "end" and new_end is not None:
                rewritten_count += 1
                return f"end={quote_ch}{format_ttml_time(new_end)}{quote_ch}"
            return am.group(0)

        new_attrs = _TTML_ATTR_RE.sub(_replace_attr, attrs)
        return f"<{tag_name}{new_attrs}{self_close}>"

    warped_xml = _TTML_TIMED_TAG_RE.sub(_rewrite_timed_tag, raw_xml)
    if rewritten_count < 4:
        return None

    if midi_duration_ms > 0:
        def _rewrite_body(bm: re.Match[str]) -> str:
            tag_name, attrs = bm.group(1), bm.group(2)
            new_attrs = _TTML_ATTR_RE.sub(
                lambda am: (
                    f"dur={am.group(2)}{format_ttml_time(midi_duration_ms)}{am.group(2)}"
                    if am.group(1) == "dur"
                    else am.group(0)
                ),
                attrs,
            )
            return f"<{tag_name}{new_attrs}>"

        warped_xml = _TTML_BODY_TAG_RE.sub(_rewrite_body, warped_xml, count=1)

    return warped_xml


def _line_start_similarity(
    a_norm: str,
    a_compact: str,
    a_toks: set[str],
    b_norm: str,
    b_compact: str,
    b_toks: set[str],
) -> float:
    if not a_compact or not b_compact:
        return 0.0
    if a_compact == b_compact:
        return 1.0

    shorter_c, longer_c = (
        (a_compact, b_compact) if len(a_compact) <= len(b_compact) else (b_compact, a_compact)
    )
    len_ratio = len(shorter_c) / max(1, len(longer_c))

    if len_ratio < 0.72 and len(shorter_c) >= 6:
        pos = longer_c.find(shorter_c)
        if pos >= 4:
            return 0.0
        prefix_slice = longer_c[: min(len(longer_c), len(shorter_c) + 3)]
        prefix_ratio = SequenceMatcher(None, shorter_c, prefix_slice).ratio()
        if prefix_ratio >= 0.78:
            return min(0.96, 0.72 + 0.24 * prefix_ratio)
        if prefix_ratio < 0.55:
            return 0.0

    open_a = a_compact[: min(len(a_compact), 10)]
    open_b = b_compact[: min(len(b_compact), 10)]
    open_sim = SequenceMatcher(None, open_a, open_b).ratio()
    if open_sim < 0.40:
        return 0.0

    seq_c = SequenceMatcher(None, a_compact, b_compact).ratio()
    jacc = (len(a_toks & b_toks) / len(a_toks | b_toks)) if (a_toks and b_toks) else 0.0
    return 0.65 * seq_c + 0.20 * jacc + 0.15 * open_sim


def _match_lyric_anchors(
    midi_lines: list[dict[str, Any]],
    song_lines: list[dict[str, Any]],
) -> tuple[list[tuple[float, float]], float]:
    m_prep = []
    for l in midi_lines:
        txt = norm_words(l["text"])
        comp = txt.replace(" ", "")
        if len(comp) >= 4:
            m_prep.append((l["start_ms"], txt, comp, set(txt.split())))

    s_prep = []
    for l in song_lines:
        txt = norm_words(l["text"])
        comp = txt.replace(" ", "")
        if len(comp) >= 4:
            s_prep.append((l["start_ms"], txt, comp, set(txt.split())))

    m_len, s_len = len(m_prep), len(s_prep)
    if m_len < 4 or s_len < 4:
        return [], 0.0

    dp = np.zeros((m_len + 1, s_len + 1), dtype=np.float32)
    bt = np.zeros((m_len + 1, s_len + 1), dtype=np.int8)

    for i in range(1, m_len + 1):
        _, m_txt, m_comp, m_toks = m_prep[i - 1]
        for j in range(1, s_len + 1):
            _, s_txt, s_comp, s_toks = s_prep[j - 1]
            sim = _line_start_similarity(m_txt, m_comp, m_toks, s_txt, s_comp, s_toks)
            diag = dp[i - 1, j - 1] + (sim if sim >= 0.55 else -0.15)
            up = dp[i - 1, j]
            left = dp[i, j - 1]
            if diag >= up and diag >= left and sim >= 0.55:
                dp[i, j] = diag
                bt[i, j] = 1
            elif up >= left:
                dp[i, j] = up
                bt[i, j] = 2
            else:
                dp[i, j] = left
                bt[i, j] = 3

    raw_anchors: list[tuple[float, float, float]] = []
    i, j = m_len, s_len
    while i > 0 and j > 0:
        move = int(bt[i, j])
        if move == 1:
            sim = _line_start_similarity(
                m_prep[i - 1][1],
                m_prep[i - 1][2],
                m_prep[i - 1][3],
                s_prep[j - 1][1],
                s_prep[j - 1][2],
                s_prep[j - 1][3],
            )
            if sim >= 0.55:
                raw_anchors.append((float(m_prep[i - 1][0]), float(s_prep[j - 1][0]), sim))
            i -= 1
            j -= 1
        elif move == 2:
            i -= 1
        else:
            j -= 1

    raw_anchors.reverse()
    if len(raw_anchors) < 4:
        return [], 0.0

    slopes = [
        (b[1] - a[1]) / (b[0] - a[0])
        for a, b in zip(raw_anchors, raw_anchors[1:])
        if (b[0] - a[0]) >= 500.0
    ]
    if not slopes:
        return [], 0.0
    med_slope = float(np.median(slopes))
    if not (0.78 <= med_slope <= 1.28):
        return [], 0.0

    n_raw = len(raw_anchors)
    consistent: list[tuple[float, float]] = []
    for idx, (m_ms, s_ms, _sim) in enumerate(raw_anchors):
        ok_prev = False
        if idx > 0:
            pm, ps, _ = raw_anchors[idx - 1]
            dm = m_ms - pm
            if dm >= 250.0 and s_ms > ps:
                err = abs((s_ms - ps) - med_slope * dm)
                ok_prev = err <= max(1800.0, 0.22 * dm)
        ok_next = False
        if idx + 1 < n_raw:
            nm, ns, _ = raw_anchors[idx + 1]
            dm = nm - m_ms
            if dm >= 250.0 and ns > s_ms:
                err = abs((ns - s_ms) - med_slope * dm)
                ok_next = err <= max(1800.0, 0.22 * dm)
        if not (ok_prev or ok_next):
            continue
        if consistent and (m_ms - consistent[-1][0] < 250.0 or s_ms <= consistent[-1][1]):
            continue
        consistent.append((m_ms, s_ms))

    if len(consistent) < 4:
        return [], 0.0

    coverage = len(consistent) / max(1, min(m_len, s_len))
    confidence = min(1.0, 0.35 + 0.65 * min(1.0, coverage / 0.65))
    return consistent, round(confidence, 3)


def _stabilize_lyric_anchors(
    raw_anchors: list[tuple[float, float]],
) -> tuple[list[tuple[float, float]], float, float]:
    if len(raw_anchors) < 2:
        return raw_anchors, 1.0, 0.0

    xs = np.asarray([a[0] for a in raw_anchors], dtype=np.float64)
    ys = np.asarray([a[1] for a in raw_anchors], dtype=np.float64)
    n = xs.size

    best_inliers = np.zeros(n, dtype=bool)
    best_count = -1
    best_slope = 1.0
    best_intercept = float(np.median(ys - xs))

    step = max(1, n // 40)
    for i in range(0, n, step):
        for j in range(i + 1, n, step):
            dx = xs[j] - xs[i]
            if dx < 8000.0:
                continue
            slope = (ys[j] - ys[i]) / dx
            if not (0.82 <= slope <= 1.22):
                continue
            intercept = ys[i] - slope * xs[i]
            residuals = np.abs(ys - (slope * xs + intercept))
            inliers = residuals <= 380.0
            cnt = int(np.sum(inliers))
            if cnt > best_count:
                best_count = cnt
                best_inliers = inliers
                best_slope = slope
                best_intercept = intercept

    if best_count >= 4:
        in_x = xs[best_inliers]
        in_y = ys[best_inliers]
        slope_fit, intercept_fit = np.polyfit(in_x, in_y, 1)
        if 0.82 <= slope_fit <= 1.22:
            best_slope = float(slope_fit)
            best_intercept = float(intercept_fit)

    residuals = ys - (best_slope * xs + best_intercept)
    inlier_ratio = float(np.mean(np.abs(residuals) <= 550.0))
    if inlier_ratio >= 0.78:
        linear_anchors = [
            (float(xs[0]), max(0.0, float(best_slope * xs[0] + best_intercept))),
            (float(xs[-1]), max(0.0, float(best_slope * xs[-1] + best_intercept))),
        ]
        return linear_anchors, best_slope, best_intercept

    stabilized: list[tuple[float, float]] = []
    for idx in range(n):
        lo = max(0, idx - 2)
        hi = min(n, idx + 3)
        local_res = float(np.median(residuals[lo:hi]))
        target_y = max(0.0, float(best_slope * xs[idx] + best_intercept + local_res))
        if stabilized and target_y <= stabilized[-1][1] + 50.0:
            continue
        stabilized.append((float(xs[idx]), target_y))

    if len(stabilized) < 2:
        return [
            (float(xs[0]), max(0.0, float(best_slope * xs[0] + best_intercept))),
            (float(xs[-1]), max(0.0, float(best_slope * xs[-1] + best_intercept))),
        ], best_slope, best_intercept

    return stabilized, best_slope, best_intercept


def verify_midi_lyrics_against_song(
    parsed: dict[str, Any],
    song_dir: Path,
    *,
    song_lines: Optional[list[dict[str, Any]]] = None,
) -> tuple[bool, float, int]:
    midi_lines = parsed.get("lyric_lines") or []
    if len(midi_lines) < 4:
        return False, 0.0, 0
    resolved_lines = song_lines if song_lines is not None else load_song_lyric_lines(song_dir)
    if len(resolved_lines) < 4:
        return False, 0.0, 0
    anchors, conf = _match_lyric_anchors(midi_lines, resolved_lines)
    return (len(anchors) >= 6 and conf >= 0.65), conf, len(anchors)


def _extract_vocal_features(vocal_path: Path) -> Optional[dict[str, Any]]:
    try:
        audio = decode_pcm(vocal_path, PITCH_SR, channels=1)
    except Exception:
        return None
    if audio.size < PITCH_SR * 4:
        return None

    try:
        pitches, voiced_mask, times, _, _, _ = run_pitch_tracker(audio, PITCH_SR)
    except Exception:
        pitches = np.zeros(0, dtype=np.float32)
        voiced_mask = np.zeros(0, dtype=bool)
        times = np.zeros(0, dtype=np.float32)

    hop10 = PITCH_SR // 100
    n10 = audio.size // hop10
    if n10 < 100:
        return None
    frames10 = audio[: n10 * hop10].reshape(n10, hop10)
    rms10 = np.sqrt(np.mean(np.square(frames10, dtype=np.float64), axis=1)).astype(np.float32)
    rms_db10 = 20.0 * np.log10(np.maximum(rms10, 1e-6))
    p95 = float(np.percentile(rms_db10, 95))
    env10 = np.clip((rms_db10 - (p95 - 24.0)) / 24.0, 0.0, 1.0).astype(np.float32)
    onset10 = np.maximum(0.0, np.diff(env10, prepend=env10[0])).astype(np.float32)

    f0_midi_10 = np.zeros(n10, dtype=np.float32)
    f0_voiced_10 = np.zeros(n10, dtype=bool)
    v_chroma_10 = np.zeros((12, n10), dtype=np.float32)
    if times.size > 0 and np.any(voiced_mask):
        f0_vals = np.where(voiced_mask, hz_to_midi(pitches), 0.0).astype(np.float32)
        idx_10 = np.clip((times * 100.0).astype(np.int64), 0, n10 - 1)
        for k in np.flatnonzero(voiced_mask):
            b = int(idx_10[k])
            val = float(f0_vals[k])
            f0_midi_10[b] = val
            f0_voiced_10[b] = True
            pc = int(round(val)) % 12
            v_chroma_10[pc, b] = 1.0

    return {
        "duration_ms": int(round((audio.size / PITCH_SR) * 1000.0)),
        "env10": env10,
        "onset10": onset10,
        "f0_midi_10": f0_midi_10,
        "f0_voiced_10": f0_voiced_10,
        "v_chroma_10": v_chroma_10,
        "times": times,
        "voiced_mask": voiced_mask,
        "pitches": pitches,
    }


def _pitch_chroma_align_to_vocal(
    notes: list[dict[str, Any]],
    vfeat: dict[str, Any],
) -> tuple[float, float, float]:
    f0_midi_10: np.ndarray = vfeat["f0_midi_10"]
    f0_voiced_10: np.ndarray = vfeat["f0_voiced_10"]
    env10: np.ndarray = vfeat["env10"]
    n50 = env10.size // 5
    if n50 < 40 or not notes:
        return 0.0, 1.0, 0.0

    v_chroma = np.zeros((12, n50), dtype=np.float32)
    v_act = np.mean(env10[: n50 * 5].reshape(n50, 5), axis=1).astype(np.float32)
    has_pitch = bool(np.sum(f0_voiced_10) >= 80)
    if has_pitch:
        v_bins = np.flatnonzero(f0_voiced_10[: n50 * 5])
        b50 = v_bins // 5
        pcs = np.mod(np.round(f0_midi_10[v_bins]).astype(np.int32), 12)
        np.add.at(v_chroma, (pcs, b50), 0.2)
        v_chroma = np.clip(v_chroma, 0.0, 1.0)

    m_len50 = max(n50, int(math.ceil(notes[-1]["end_ms"] / 50.0)) + 20)
    m_chroma_base = np.zeros((12, m_len50), dtype=np.float32)
    m_act_base = np.zeros(m_len50, dtype=np.float32)
    for n in notes:
        b0 = max(0, int(n["start_ms"] // 50))
        b1 = min(m_len50, int(math.ceil(n["end_ms"] / 50.0)))
        if b1 <= b0:
            continue
        pc = int(round(float(n["midi"]))) % 12
        m_chroma_base[pc, b0:b1] = 1.0
        m_act_base[b0:b1] = 1.0

    pc_shifts = [0]
    if has_pitch:
        v_hist = np.sum(v_chroma, axis=1)
        m_hist = np.sum(m_chroma_base, axis=1)
        scored_shifts = sorted(
            ((float(np.dot(v_hist, np.roll(m_hist, sh))), sh) for sh in range(12)),
            reverse=True,
        )
        pc_shifts = [sh for _sc, sh in scored_shifts[:3]]

    v_act_zm = v_act - float(np.mean(v_act))
    v_chroma_zm = v_chroma - np.mean(v_chroma, axis=1, keepdims=True)
    v_act_norm = float(np.linalg.norm(v_act_zm))
    v_chr_norm = float(np.linalg.norm(v_chroma_zm)) if has_pitch else 0.0
    if v_act_norm < 1e-4:
        return 0.0, 1.0, 0.0

    def _eval_scales(scales: np.ndarray, shifts_to_try: list[int]) -> tuple[float, float, float]:
        best_score = -1.0
        best_off = 0.0
        best_sc = 1.0
        src_x = np.arange(m_len50, dtype=np.float32)

        for scale in scales:
            scaled_len = max(10, int(round(m_len50 * float(scale))))
            idx_src = np.linspace(0.0, m_len50 - 1.0, scaled_len, dtype=np.float32)
            fft_len = 1 << int(math.ceil(math.log2(n50 + scaled_len)))
            max_lag = min(900, n50 // 2)

            m_act = np.interp(idx_src, src_x, m_act_base).astype(np.float32)
            m_act_zm = m_act - float(np.mean(m_act))
            m_act_norm = float(np.linalg.norm(m_act_zm))
            if m_act_norm < 1e-4:
                continue

            cc_act = np.fft.irfft(
                np.fft.rfft(v_act_zm, fft_len) * np.conj(np.fft.rfft(m_act_zm, fft_len)),
                fft_len,
            ) / (v_act_norm * m_act_norm)

            if has_pitch and v_chr_norm > 1e-4:
                m_chr_scaled = np.empty((12, scaled_len), dtype=np.float32)
                for c in range(12):
                    m_chr_scaled[c] = np.interp(idx_src, src_x, m_chroma_base[c])
                m_chr_zm = m_chr_scaled - np.mean(m_chr_scaled, axis=1, keepdims=True)
                m_chr_norm = float(np.linalg.norm(m_chr_zm))

                v_fft = np.fft.rfft(v_chroma_zm, fft_len, axis=1)
                m_fft = np.fft.rfft(m_chr_zm, fft_len, axis=1)

                for sh in shifts_to_try:
                    m_fft_rolled = np.roll(m_fft, sh, axis=0) if sh else m_fft
                    cc_chr = np.fft.irfft(
                        np.sum(v_fft * np.conj(m_fft_rolled), axis=0),
                        fft_len,
                    ) / max(1e-4, v_chr_norm * m_chr_norm)
                    combined = 0.72 * cc_chr + 0.28 * cc_act
                    pos_lags = combined[: max_lag + 1]
                    neg_lags = combined[fft_len - max_lag :]
                    bp = int(np.argmax(pos_lags))
                    bn = int(np.argmax(neg_lags))
                    if float(pos_lags[bp]) >= float(neg_lags[bn]):
                        lag_bins, sc_val = bp, float(pos_lags[bp])
                    else:
                        lag_bins, sc_val = bn - max_lag, float(neg_lags[bn])
                    if sc_val > best_score:
                        best_score = sc_val
                        best_off = lag_bins * 50.0
                        best_sc = float(scale)
            else:
                pos_lags = cc_act[: max_lag + 1]
                neg_lags = cc_act[fft_len - max_lag :]
                bp = int(np.argmax(pos_lags))
                bn = int(np.argmax(neg_lags))
                if float(pos_lags[bp]) >= float(neg_lags[bn]):
                    lag_bins, sc_val = bp, float(pos_lags[bp])
                else:
                    lag_bins, sc_val = bn - max_lag, float(neg_lags[bn])
                if sc_val > best_score:
                    best_score = sc_val
                    best_off = lag_bins * 50.0
                    best_sc = float(scale)
        return best_score, best_off, best_sc

    _, _, coarse_scale = _eval_scales(np.linspace(0.90, 1.10, 41), pc_shifts[:1])
    fine_scales = np.linspace(max(0.88, coarse_scale - 0.008), min(1.12, coarse_scale + 0.008), 33)
    best_corr, best_offset_ms, best_scale = _eval_scales(fine_scales, pc_shifts)

    confidence = round(max(0.0, min(1.0, (best_corr - 0.10) / 0.45)), 3)
    return best_offset_ms, best_scale, confidence


def _refine_fine_offset_10ms(
    warped_notes: list[dict[str, Any]],
    vfeat: dict[str, Any],
    *,
    win_start_ms: int = 0,
    win_end_ms: Optional[int] = None,
    max_shift_ms: int = 2500,
    pc_shift_hint: Optional[int] = None,
) -> tuple[int, float]:
    """Full-lag 10 ms 12-bin chroma + vocal-onset FFT cross-correlation (octave-invariant)."""
    env10: np.ndarray = vfeat["env10"]
    onset10: np.ndarray = vfeat["onset10"]
    v_chroma_full: np.ndarray = vfeat["v_chroma_10"]
    f0_voiced_10: np.ndarray = vfeat["f0_voiced_10"]
    total_bins = env10.size
    if total_bins < 100 or not warped_notes:
        return 0, 0.0

    b_start = max(0, win_start_ms // 10)
    b_end = min(total_bins, (win_end_ms // 10) if win_end_ms is not None else total_bins)
    win_len = b_end - b_start
    if win_len < 150:
        return 0, 0.0

    v_sig = env10[b_start:b_end] + 1.8 * onset10[b_start:b_end]
    v_sig = v_sig - float(np.mean(v_sig))
    v_norm = float(np.linalg.norm(v_sig))
    if v_norm < 1e-4:
        return 0, 0.0

    m_env = np.zeros(win_len, dtype=np.float32)
    m_onset = np.zeros(win_len, dtype=np.float32)
    m_chroma = np.zeros((12, win_len), dtype=np.float32)
    note_hits = 0
    for n in warped_notes:
        nb0 = int(n["start_ms"] // 10) - b_start
        nb1 = int(math.ceil(n["end_ms"] / 10.0)) - b_start
        if nb0 >= win_len or nb1 <= 0:
            continue
        c0 = max(0, nb0)
        c1 = min(win_len, nb1)
        m_env[c0:c1] = 1.0
        pc = int(round(float(n["midi"]))) % 12
        m_chroma[pc, c0:c1] = 1.0
        if 0 <= nb0 < win_len:
            m_onset[nb0] = 1.0
            if nb0 + 1 < win_len:
                m_onset[nb0 + 1] = 0.6
        note_hits += 1

    if note_hits < 6:
        return 0, 0.0

    m_sig = m_env + 1.8 * m_onset
    m_sig = m_sig - float(np.mean(m_sig))
    m_norm = float(np.linalg.norm(m_sig))
    if m_norm < 1e-4:
        return 0, 0.0

    fft_len = 1 << int(math.ceil(math.log2(win_len * 2)))
    max_lag = min(max_shift_ms // 10, win_len // 4)
    if max_lag < 2:
        return 0, 0.0

    cc_env = np.fft.irfft(
        np.fft.rfft(v_sig, fft_len) * np.conj(np.fft.rfft(m_sig, fft_len)),
        fft_len,
    ) / (v_norm * m_norm)

    v_chr = v_chroma_full[:, b_start:b_end]
    has_pitch = bool(np.sum(f0_voiced_10[b_start:b_end]) >= 40)

    if has_pitch:
        v_chr_zm = v_chr - np.mean(v_chr, axis=1, keepdims=True)
        m_chr_zm = m_chroma - np.mean(m_chroma, axis=1, keepdims=True)
        v_chr_norm = float(np.linalg.norm(v_chr_zm))
        m_chr_norm = float(np.linalg.norm(m_chr_zm))
        if v_chr_norm > 1e-4 and m_chr_norm > 1e-4:
            if pc_shift_hint is not None:
                shifts_to_try = [int(pc_shift_hint) % 12]
            else:
                v_hist = np.sum(v_chr, axis=1)
                m_hist = np.sum(m_chroma, axis=1)
                scored = sorted(
                    ((float(np.dot(v_hist, np.roll(m_hist, sh))), sh) for sh in range(12)),
                    reverse=True,
                )
                shifts_to_try = [sh for _sc, sh in scored[:3]]

            v_fft = np.fft.rfft(v_chr_zm, fft_len, axis=1)
            m_fft = np.fft.rfft(m_chr_zm, fft_len, axis=1)
            best_combined: Optional[np.ndarray] = None
            best_peak = -1e9
            for sh in shifts_to_try:
                m_fft_rolled = np.roll(m_fft, sh, axis=0) if sh else m_fft
                cc_chr = np.fft.irfft(
                    np.sum(v_fft * np.conj(m_fft_rolled), axis=0),
                    fft_len,
                ) / (v_chr_norm * m_chr_norm)
                comb = 0.65 * cc_chr + 0.35 * cc_env
                peak_here = max(float(np.max(comb[: max_lag + 1])), float(np.max(comb[fft_len - max_lag :])))
                if peak_here > best_peak:
                    best_peak = peak_here
                    best_combined = comb
            combined = best_combined if best_combined is not None else cc_env
        else:
            combined = cc_env
    else:
        combined = cc_env

    pos_slice = combined[: max_lag + 1]
    neg_slice = combined[fft_len - max_lag :]
    bp = int(np.argmax(pos_slice))
    bn = int(np.argmax(neg_slice))
    if float(pos_slice[bp]) >= float(neg_slice[bn]):
        best_lag = bp
        best_score = float(pos_slice[bp])
    else:
        best_lag = bn - max_lag
        best_score = float(neg_slice[bn])

    zero_score = float(combined[0])
    gain = best_score - zero_score
    if gain < 0.008 or best_score < 0.10:
        return 0, 0.0
    return int(best_lag * 10), round(gain, 4)


def _dtw_warp_time_map(
    raw_notes: list[dict[str, Any]],
    base_warp_fn,
    vfeat: dict[str, Any],
    *,
    pc_shift: int,
    tempo_ratio: float,
    band_ms: int = 2600,
) -> list[tuple[float, float]]:
    """
    Vectorized 40 ms slope-constrained DTW (0.5x..2.0x) on 12-bin chroma + vocal activity + onset.
    Tracks rubato, held notes, and bar-to-bar drift continuously even with Fast/Basic stem bleed.
    """
    if len(raw_notes) < 16:
        return []
    hop_ms = 40
    env10: np.ndarray = vfeat["env10"]
    onset10: np.ndarray = vfeat["onset10"]
    v_chr10: np.ndarray = vfeat["v_chroma_10"]
    n40 = env10.size // 4
    if n40 < 80:
        return []

    first_m = float(raw_notes[0]["start_ms"])
    last_m = float(raw_notes[-1]["end_ms"])
    span_m = last_m - first_m
    if span_m < 8000.0:
        return []

    # 1. Downsample vocal features to 40 ms frames.
    v_env = np.mean(env10[: n40 * 4].reshape(n40, 4), axis=1).astype(np.float32)
    v_ons = np.max(onset10[: n40 * 4].reshape(n40, 4), axis=1).astype(np.float32)
    v_ons = np.clip(v_ons * 2.0, 0.0, 1.0)
    v_chr = np.mean(v_chr10[:, : n40 * 4].reshape(12, n40, 4), axis=2).astype(np.float32)
    v_chr_max = np.max(v_chr, axis=0, keepdims=True)
    v_chr = np.where(v_chr_max > 0.05, v_chr / np.maximum(v_chr_max, 1e-6), 0.0)

    # 2. Rasterize MIDI melody notes onto a 40 ms grid starting at first_m.
    m_len = max(20, int(math.ceil(span_m / hop_ms)) + 1)
    m_env = np.zeros(m_len, dtype=np.float32)
    m_ons = np.zeros(m_len, dtype=np.float32)
    m_chr = np.zeros((12, m_len), dtype=np.float32)
    shift_mod = int(pc_shift) % 12

    for n in raw_notes:
        b0 = max(0, int((float(n["start_ms"]) - first_m) // hop_ms))
        b1 = min(m_len, int(math.ceil((float(n["end_ms"]) - first_m) / hop_ms)))
        if b1 <= b0:
            continue
        m_env[b0:b1] = 1.0
        pc = (int(round(float(n["midi"]))) + shift_mod) % 12
        m_chr[pc, b0:b1] = 1.0
        m_ons[b0] = 1.0

    # 3. Build Sakoe-Chiba band centers from the global linear/lyric warp.
    centers = np.empty(m_len, dtype=np.int32)
    for i in range(m_len):
        a_ms = float(base_warp_fn(first_m + i * hop_ms))
        centers[i] = max(0, min(n40 - 1, int(round(a_ms / hop_ms))))

    rad = max(20, min(80, band_ms // hop_ms))
    bw = 2 * rad + 1
    offsets = np.arange(-rad, rad + 1, dtype=np.int32)
    # Gentle quadratic prior pulls silent instrumental breaks softly back toward the global path.
    prior_pen = (0.045 * ((offsets.astype(np.float32) / float(rad)) ** 2)).astype(np.float32)

    # 4. Vectorized local cost matrix C[m_len, bw].
    j_idx = centers[:, None] + offsets[None, :]
    valid_mask = (j_idx >= 0) & (j_idx < n40)
    j_clip = np.clip(j_idx, 0, n40 - 1)

    v_env_band = v_env[j_clip]
    v_ons_band = v_ons[j_clip]
    # Pitch-class dot product across the band: sum_c m_chr[c, i] * v_chr[c, j_clip[i, k]]
    chr_sim = np.zeros((m_len, bw), dtype=np.float32)
    for c in range(12):
        mc = m_chr[c]
        if np.any(mc > 0):
            chr_sim += mc[:, None] * v_chr[c, j_clip]

    env_agree = np.where(
        m_env[:, None] > 0.5,
        v_env_band,
        np.clip(1.0 - v_env_band * 1.4, 0.0, 1.0),
    )
    ons_agree = m_ons[:, None] * v_ons_band

    has_note = m_env[:, None] > 0.5
    sim = np.where(
        has_note,
        0.58 * chr_sim + 0.27 * env_agree + 0.15 * ons_agree,
        0.35 + 0.35 * env_agree,
    )
    cost = (1.0 - np.clip(sim, 0.0, 1.0)) + prior_pen[None, :]
    cost = np.where(valid_mask, cost, 1e6).astype(np.float32)

    # 5. Slope-constrained vectorized DP: steps (1,1), (1,2), (2,1) -> zero horizontal dependency.
    inf = np.float32(1e9)
    dp = np.full((m_len, bw), inf, dtype=np.float32)
    bt = np.zeros((m_len, bw), dtype=np.int8)
    dp[0] = cost[0]

    def _shifted_row(prev_row: np.ndarray, shift: int) -> np.ndarray:
        out = np.full(bw, inf, dtype=np.float32)
        if shift == 0:
            out[:] = prev_row
        elif shift > 0:
            if shift < bw:
                out[: bw - shift] = prev_row[shift:]
        else:
            s = -shift
            if s < bw:
                out[s:] = prev_row[: bw - s]
        return out

    for i in range(1, m_len):
        dc1 = int(centers[i] - centers[i - 1])
        c11 = _shifted_row(dp[i - 1], dc1 - 1)
        c12 = _shifted_row(dp[i - 1], dc1 - 2) + 0.08
        if i >= 2:
            dc2 = int(centers[i] - centers[i - 2])
            c21 = _shifted_row(dp[i - 2], dc2 - 1) + 0.08
        else:
            c21 = np.full(bw, inf, dtype=np.float32)

        best = c11
        move = np.ones(bw, dtype=np.int8)

        m2 = c12 < best
        best = np.where(m2, c12, best)
        move = np.where(m2, np.int8(2), move)

        m3 = c21 < best
        best = np.where(m3, c21, best)
        move = np.where(m3, np.int8(3), move)

        dp[i] = cost[i] + best
        bt[i] = move

    # 6. Backtrack optimal warping path.
    end_k = int(np.argmin(dp[m_len - 1]))
    if not np.isfinite(dp[m_len - 1, end_k]) or dp[m_len - 1, end_k] >= 1e8:
        return []

    path_m: list[float] = []
    path_a: list[float] = []
    i = m_len - 1
    j = int(centers[i] + end_k - rad)

    while i >= 0:
        path_m.append(first_m + i * hop_ms)
        path_a.append(float(max(0, j * hop_ms)))
        if i == 0:
            break
        k = j - int(centers[i]) + rad
        if k < 0 or k >= bw:
            break
        mv = int(bt[i, k])
        if mv == 1:
            i -= 1
            j -= 1
        elif mv == 2:
            i -= 1
            j -= 2
        elif mv == 3:
            i -= 2
            j -= 1
        else:
            break

    if len(path_m) < 8:
        return []

    path_m.reverse()
    path_a.reverse()

    # 7. Smooth path slightly (5-frame moving average) & enforce strict monotonicity.
    arr_m = np.asarray(path_m, dtype=np.float64)
    arr_a = np.asarray(path_a, dtype=np.float64)
    if arr_a.size >= 7:
        kernel = np.ones(5, dtype=np.float64) / 5.0
        padded = np.pad(arr_a, (2, 2), mode="edge")
        arr_a = np.convolve(padded, kernel, mode="valid")

    anchors: list[tuple[float, float]] = []
    for m_val, a_val in zip(arr_m, arr_a):
        a_clamped = max(0.0, float(a_val))
        if anchors and (m_val <= anchors[-1][0] + 20.0 or a_clamped <= anchors[-1][1] + 20.0):
            continue
        anchors.append((float(m_val), a_clamped))

    if len(anchors) < 4:
        return []

    # Downsample cleanly to ~64 control points for fast frontend interpolation.
    if len(anchors) > 64:
        idxs = np.linspace(0, len(anchors) - 1, 64).round().astype(int)
        seen: set[int] = set()
        sampled: list[tuple[float, float]] = []
        for idx in idxs:
            ii = int(idx)
            if ii not in seen:
                seen.add(ii)
                sampled.append(anchors[ii])
        anchors = sampled

    return anchors


def _estimate_semitone_shift_from_features(
    warped_notes: list[dict[str, Any]],
    vfeat: dict[str, Any],
) -> tuple[int, float]:
    times: np.ndarray = vfeat["times"]
    voiced_mask: np.ndarray = vfeat["voiced_mask"]
    pitches: np.ndarray = vfeat["pitches"]
    if times.size == 0 or not np.any(voiced_mask) or not warped_notes:
        return 0, 0.0

    f0_midi = np.where(voiced_mask, hz_to_midi(pitches), 0.0).astype(np.float32)
    diffs: list[float] = []
    for n in warped_notes:
        s_s = n["start_ms"] / 1000.0
        e_s = n["end_ms"] / 1000.0
        i0 = int(np.searchsorted(times, s_s))
        i1 = int(np.searchsorted(times, e_s, side="right"))
        if i1 <= i0:
            continue
        seg = f0_midi[i0:i1][voiced_mask[i0:i1]]
        if seg.size >= 2:
            diffs.append(float(np.median(seg)) - float(n["midi"]))

    if len(diffs) < 12:
        return 0, 0.0
    arr = np.asarray(diffs, dtype=np.float32)
    med = float(np.median(arr))
    shift = int(round(med))
    inliers = float(np.mean(np.abs(arr - shift) <= 1.25))
    if inliers < 0.25:
        return 0, round(inliers, 3)
    shift = max(-24, min(24, shift))
    return shift, round(inliers, 3)


def _find_vocal_stem(song_dir: Path) -> Optional[Path]:
    stems_dir = song_dir / "stems"
    if not stems_dir.is_dir():
        return None
    files = sorted(f for f in stems_dir.iterdir() if f.is_file())
    for suffix in ("(lead vocals)", "(vocals)"):
        hit = next((f for f in files if f.stem.casefold().endswith(suffix)), None)
        if hit is not None:
            return hit
    return None


def _downsample_time_map(anchors: list[tuple[float, float]], max_points: int = 64) -> list[list[int]]:
    if not anchors:
        return []
    if len(anchors) <= max_points:
        return [[int(round(m)), int(round(a))] for m, a in anchors]
    idxs = np.linspace(0, len(anchors) - 1, max_points).round().astype(int)
    seen: set[int] = set()
    out: list[list[int]] = []
    for idx in idxs:
        i = int(idx)
        if i in seen:
            continue
        seen.add(i)
        m, a = anchors[i]
        out.append([int(round(m)), int(round(a))])
    return out


def align_midi_detailed(
    parsed: dict[str, Any],
    song_dir: Path,
    *,
    source_name: str,
) -> tuple[Optional[dict[str, Any]], dict[str, Any], list[tuple[float, float]]]:
    notes = parsed.get("notes") or []
    midi_lines = parsed.get("lyric_lines") or []
    vocal_stem = _find_vocal_stem(song_dir)
    vfeat = _extract_vocal_features(vocal_stem) if vocal_stem is not None else None

    _ensure_studio_lyrics_synced(song_dir, vocal_stem, vfeat)
    song_lines = load_song_lyric_lines(song_dir)

    anchors: list[tuple[float, float]] = []
    method = "unaligned"
    confidence = 0.0
    tempo_ratio = 1.0
    offset_ms = 0.0

    if midi_lines and song_lines:
        raw_anchors, confidence = _match_lyric_anchors(midi_lines, song_lines)
        if len(raw_anchors) >= 4:
            method = "lyric_anchors"
            anchors, tempo_ratio, offset_ms = _stabilize_lyric_anchors(raw_anchors)

    if not notes:
        return (
            None,
            {
                "method": method,
                "confidence": round(confidence, 3),
                "reliable": confidence >= 0.65,
                "anchors": len(anchors),
                "tempo_ratio": round(tempo_ratio, 4),
                "offset_ms": int(round(offset_ms)),
                "fine_offset_ms": 0,
                "semitone_shift": 0,
                "key_shift_mod12": 0,
                "time_map": _downsample_time_map(anchors),
            },
            anchors,
        )

    def _make_warp(anchor_pts: list[tuple[float, float]], ratio: float, off: float):
        if len(anchor_pts) >= 2:
            xs = [a[0] for a in anchor_pts]
            ys = [a[1] for a in anchor_pts]

            def _fn(t_ms: float) -> int:
                if t_ms <= xs[0]:
                    return max(0, int(round(ys[0] + (t_ms - xs[0]) * ratio)))
                if t_ms >= xs[-1]:
                    return max(0, int(round(ys[-1] + (t_ms - xs[-1]) * ratio)))
                return max(0, int(round(float(np.interp(t_ms, xs, ys)))))

            return _fn

        def _lin(t_ms: float) -> int:
            return max(0, int(round(t_ms * ratio + off)))

        return _lin

    def _warp_notes(wfn) -> list[dict[str, Any]]:
        return [
            {
                **n,
                "start_ms": wfn(float(n["start_ms"])),
                "end_ms": max(wfn(float(n["start_ms"])) + 30, wfn(float(n["end_ms"]))),
            }
            for n in notes
        ]

    if method == "unaligned" and vfeat is not None:
        offset_ms, tempo_ratio, confidence = _pitch_chroma_align_to_vocal(notes, vfeat)
        if confidence >= 0.25:
            method = "vocal_pitch_chroma"
            first_m = float(notes[0]["start_ms"])
            last_m = float(notes[-1]["end_ms"])
            anchors = [
                (first_m, max(0.0, first_m * tempo_ratio + offset_ms)),
                (last_m, max(0.0, last_m * tempo_ratio + offset_ms)),
            ]

    warp_fn = _make_warp(anchors, tempo_ratio, offset_ms)
    warped_notes = _warp_notes(warp_fn)

    # Step 1: Global 10 ms chroma+onset snap directly onto the sung vocal stem.
    fine_offset_ms = 0
    if vfeat is not None and method != "unaligned":
        fine_offset_ms, _ = _refine_fine_offset_10ms(warped_notes, vfeat, max_shift_ms=2500)
        if fine_offset_ms != 0:
            offset_ms += fine_offset_ms
            if anchors:
                anchors = [(m, max(0.0, a + fine_offset_ms)) for m, a in anchors]
            warp_fn = _make_warp(anchors, tempo_ratio, offset_ms)
            warped_notes = _warp_notes(warp_fn)

    # Step 2: Check pitch agreement; if lyric-anchors did not lock strongly onto vocals, race direct chroma.
    semitone_shift = 0
    pitch_match_ratio = 0.0
    if vfeat is not None and method != "unaligned":
        semitone_shift, pitch_match_ratio = _estimate_semitone_shift_from_features(warped_notes, vfeat)

        if method == "lyric_anchors" and pitch_match_ratio < 0.52:
            pc_off, pc_ratio, pc_conf = _pitch_chroma_align_to_vocal(notes, vfeat)
            if pc_conf >= 0.25:
                first_m = float(notes[0]["start_ms"])
                last_m = float(notes[-1]["end_ms"])
                pc_anchors = [
                    (first_m, max(0.0, first_m * pc_ratio + pc_off)),
                    (last_m, max(0.0, last_m * pc_ratio + pc_off)),
                ]
                pc_warp = _make_warp(pc_anchors, pc_ratio, pc_off)
                pc_notes = _warp_notes(pc_warp)
                pc_fine, _ = _refine_fine_offset_10ms(pc_notes, vfeat, max_shift_ms=1200)
                if pc_fine != 0:
                    pc_off += pc_fine
                    pc_anchors = [(m, max(0.0, a + pc_fine)) for m, a in pc_anchors]
                    pc_warp = _make_warp(pc_anchors, pc_ratio, pc_off)
                    pc_notes = _warp_notes(pc_warp)
                pc_shift, pc_pitch = _estimate_semitone_shift_from_features(pc_notes, vfeat)
                if pc_pitch >= pitch_match_ratio + 0.06:
                    method = "vocal_pitch_chroma"
                    anchors = pc_anchors
                    tempo_ratio = pc_ratio
                    offset_ms = pc_off
                    fine_offset_ms = pc_fine
                    confidence = max(pc_conf, confidence * 0.85)
                    warp_fn = pc_warp
                    warped_notes = pc_notes
                    semitone_shift = pc_shift
                    pitch_match_ratio = pc_pitch

    # Step 3: Band-constrained 40 ms chroma + vocal-onset DTW force-alignment across the whole song.
    if vfeat is not None and method != "unaligned" and (confidence >= 0.22 or pitch_match_ratio >= 0.25):
        dtw_anchors = _dtw_warp_time_map(
            notes,
            warp_fn,
            vfeat,
            pc_shift=semitone_shift % 12,
            tempo_ratio=tempo_ratio,
            band_ms=2600,
        )
        if len(dtw_anchors) >= 4:
            cand_warp = _make_warp(dtw_anchors, tempo_ratio, offset_ms)
            cand_notes = _warp_notes(cand_warp)
            cand_shift, cand_pitch = _estimate_semitone_shift_from_features(cand_notes, vfeat)
            if cand_pitch >= pitch_match_ratio - 0.02:
                anchors = dtw_anchors
                warp_fn = cand_warp
                warped_notes = cand_notes
                semitone_shift = cand_shift
                pitch_match_ratio = cand_pitch

    if semitone_shift != 0:
        for n in warped_notes:
            n["midi"] = int(n["midi"]) + semitone_shift
            n["midi_exact"] = float(n["midi"])
    if pitch_match_ratio > 0.0:
        confidence = round(0.50 * confidence + 0.50 * min(1.0, pitch_match_ratio / 0.60), 3)

    final_conf = round(confidence, 3)
    key_shift_mod12 = _fold_semitone_mod12(semitone_shift)
    alignment_info = {
        "method": method,
        "confidence": final_conf,
        "reliable": final_conf >= 0.45,
        "anchors": len(anchors),
        "tempo_ratio": round(tempo_ratio, 4),
        "offset_ms": int(round(offset_ms)),
        "fine_offset_ms": fine_offset_ms,
        "semitone_shift": semitone_shift,
        "key_shift_mod12": key_shift_mod12,
        "pitch_agreement": pitch_match_ratio,
        "time_map": _downsample_time_map(anchors),
    }

    guide = build_melody_guide_from_notes(
        warped_notes,
        source="midi_karaoke_aligned",
        engine="midi_karaoke",
        source_stem=source_name,
        bpm=parsed.get("bpm"),
        duration_ms=warped_notes[-1]["end_ms"] if warped_notes else parsed.get("duration_ms", 0),
        midi_channel=parsed.get("melody_channel"),
        midi_track=parsed.get("melody_track"),
        midi_channels=parsed.get("melody_channels"),
        alignment=alignment_info,
    )
    return guide, alignment_info, anchors


def align_midi_to_song_audio(
    parsed: dict[str, Any],
    song_dir: Path,
    *,
    source_name: str,
) -> tuple[Optional[dict[str, Any]], dict[str, Any]]:
    guide, alignment_info, _ = align_midi_detailed(parsed, song_dir, source_name=source_name)
    return guide, alignment_info