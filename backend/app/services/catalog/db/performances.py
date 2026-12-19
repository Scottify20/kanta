"""Per-singer performance history persistence and clean high-confidence tessitura learning."""
from __future__ import annotations

import json
import math
import time
from typing import Any, Optional, Sequence

from app.services.catalog.db.core import _write_lock, get_conn

HIGH_CONFIDENCE_THRESHOLD = 0.75
TESSITURA_MIN_PERFORMANCES = 3
TESSITURA_MIN_TOTAL_MS = 30_000
TESSITURA_MIN_BIN_MS = 1_200
TESSITURA_MIN_DISTINCT_BINS = 4
TESSITURA_COMFORT_QUALITY_MIN = 72.0
TESSITURA_MAX_BLEND_WEIGHT = 0.45

VALID_DIFFICULTIES = ("casual", "standard", "studio")
_NOTE_NAMES = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")


def _clamp_float(value: Any, lo: float, hi: float, default: float = 0.0) -> float:
    try:
        num = float(value)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(num):
        return default
    return max(lo, min(hi, num))


def _midi_to_hz(midi: float) -> float:
    return round(440.0 * (2.0 ** ((midi - 69.0) / 12.0)), 2)


def _midi_to_note_label(midi: float) -> str:
    rounded = int(round(midi))
    return f"{_NOTE_NAMES[((rounded % 12) + 12) % 12]}{(rounded // 12) - 1}"


def sanitize_semitone_bins(
    raw_bins: Any,
    *,
    reference_tier: int,
) -> list[dict[str, Any]]:
    """
    Validate and compact per-semitone accuracy/stability bins with strict clean tessitura gating.

    Tier 4 tracks are never persisted. For Tier 2/3 vocal-stem tracks, bins flagged low-confidence
    (confidence < 0.75), high_confidence=False, recovered=True, or harmony=True are stripped so
    separation artifacts never pollute a singer's learned tessitura.
    """
    if reference_tier == 4 or not isinstance(raw_bins, (list, tuple)):
        return []

    agg: dict[int, list[float]] = {}
    for entry in raw_bins[:64]:
        if not isinstance(entry, dict):
            continue
        raw_midi = entry.get("midi")
        raw_ms = entry.get("ms")
        if isinstance(raw_midi, bool) or not isinstance(raw_midi, (int, float)):
            continue
        if isinstance(raw_ms, bool) or not isinstance(raw_ms, (int, float)):
            continue

        midi = int(round(float(raw_midi)))
        ms = int(round(float(raw_ms)))
        if not (33 <= midi <= 96) or ms <= 0:
            continue
        ms = min(ms, 600_000)

        if reference_tier != 1:
            if entry.get("high_confidence") is False:
                continue
            if entry.get("recovered") is True or entry.get("harmony") is True:
                continue
            raw_conf = entry.get("confidence")
            if raw_conf is not None:
                try:
                    conf_val = float(raw_conf)
                except (TypeError, ValueError):
                    continue
                if not math.isfinite(conf_val) or conf_val < HIGH_CONFIDENCE_THRESHOLD:
                    continue

        acc = _clamp_float(entry.get("acc"), 0.0, 100.0, -1.0)
        stab = _clamp_float(entry.get("stab"), 0.0, 100.0, -1.0)
        if acc < 0.0 or stab < 0.0:
            continue

        bucket = agg.get(midi)
        if bucket is None:
            agg[midi] = [float(ms), acc * ms, stab * ms]
        else:
            bucket[0] += float(ms)
            bucket[1] += acc * ms
            bucket[2] += stab * ms

    out: list[dict[str, Any]] = []
    for midi in sorted(agg.keys()):
        tot_ms, acc_w, stab_w = agg[midi]
        if tot_ms <= 0:
            continue
        out.append(
            {
                "midi": midi,
                "ms": int(round(tot_ms)),
                "acc": round(acc_w / tot_ms, 1),
                "stab": round(stab_w / tot_ms, 1),
            }
        )
    return out


def _row_to_perf_dict(row: Any) -> dict[str, Any]:
    raw_json = row["semitone_bins_json"] or "[]"
    try:
        bins = json.loads(raw_json)
        if not isinstance(bins, list):
            bins = []
    except (ValueError, TypeError):
        bins = []
    return {
        "id": int(row["id"]),
        "singer_id": str(row["singer_id"]),
        "song_key": str(row["song_key"]),
        "display_title": row["display_title"],
        "display_artist": row["display_artist"],
        "played_at": float(row["played_at"]),
        "score": int(row["score"]),
        "pitch_accuracy": round(float(row["pitch_accuracy"]), 1),
        "tone_stability": round(float(row["tone_stability"]), 1),
        "timing_phrasing": round(float(row["timing_phrasing"]), 1),
        "dynamics_range": round(float(row["dynamics_range"]), 1),
        "key_shift": int(row["key_shift"]),
        "difficulty": str(row["difficulty"]),
        "reference_tier": int(row["reference_tier"]),
        "scorable_ms": int(row["scorable_ms"]),
        "semitone_bins": bins,
    }


def _weighted_quantile(items: list[tuple[float, float]], q: float) -> float:
    """Compute weighted quantile for sorted `(value, weight)` pairs with positive weights."""
    total = sum(w for _, w in items)
    if total <= 0.0:
        return items[0][0]
    target = max(0.0, min(1.0, q)) * total
    acc = 0.0
    for val, w in items:
        acc += w
        if acc >= target:
            return val
    return items[-1][0]


def _compute_learned_tessitura_from_conn(conn: Any, singer_id: str) -> Optional[dict[str, Any]]:
    sid = (singer_id or "").strip()
    if not sid:
        return None

    rows = conn.execute(
        """
        SELECT semitone_bins_json
        FROM singer_performances
        WHERE singer_id = ?
          AND reference_tier != 4
          AND semitone_bins_json != '[]'
        ORDER BY played_at DESC
        LIMIT 40
        """,
        (sid,),
    ).fetchall()

    perf_count = 0
    total_raw_ms = 0.0
    # midi -> [weighted_ms, raw_ms, weighted_acc_sum, weighted_stab_sum]
    bins: dict[int, list[float]] = {}

    for idx, row in enumerate(rows):
        try:
            parsed = json.loads(row["semitone_bins_json"] or "[]")
        except (ValueError, TypeError):
            continue
        if not isinstance(parsed, list) or not parsed:
            continue

        decay = max(0.4, 0.96 ** idx)
        has_valid_bin = False
        for item in parsed:
            if not isinstance(item, dict):
                continue
            try:
                midi = int(item["midi"])
                ms = float(item["ms"])
                acc = float(item["acc"])
                stab = float(item["stab"])
            except (KeyError, TypeError, ValueError):
                continue
            if not (33 <= midi <= 96) or ms <= 0:
                continue
            has_valid_bin = True
            total_raw_ms += ms
            w_ms = ms * decay
            bucket = bins.get(midi)
            if bucket is None:
                bins[midi] = [w_ms, ms, acc * w_ms, stab * w_ms]
            else:
                bucket[0] += w_ms
                bucket[1] += ms
                bucket[2] += acc * w_ms
                bucket[3] += stab * w_ms
        if has_valid_bin:
            perf_count += 1

    if perf_count < TESSITURA_MIN_PERFORMANCES or total_raw_ms < TESSITURA_MIN_TOTAL_MS:
        return None

    comfortable: list[tuple[float, float]] = []
    for midi in sorted(bins.keys()):
        w_ms, raw_ms, acc_sum, stab_sum = bins[midi]
        if raw_ms < TESSITURA_MIN_BIN_MS or w_ms <= 0.0:
            continue
        mean_acc = acc_sum / w_ms
        mean_stab = stab_sum / w_ms
        quality = 0.65 * mean_acc + 0.35 * mean_stab
        if quality < TESSITURA_COMFORT_QUALITY_MIN:
            continue
        comfortable.append((float(midi), w_ms * (quality / 100.0)))

    if len(comfortable) < TESSITURA_MIN_DISTINCT_BINS:
        return None

    min_midi = _weighted_quantile(comfortable, 0.15)
    max_midi = _weighted_quantile(comfortable, 0.85)
    min_bound = comfortable[0][0]
    max_bound = comfortable[-1][0]

    if max_midi - min_midi < 4.0:
        if max_bound - min_bound < 4.0:
            return None
        mid = (min_midi + max_midi) / 2.0
        min_midi = max(min_bound, mid - 2.0)
        max_midi = min(max_bound, min_midi + 4.0)
        if max_midi - min_midi < 4.0:
            min_midi = max(min_bound, max_midi - 4.0)

    blend_weight = min(
        TESSITURA_MAX_BLEND_WEIGHT,
        0.15 + 0.05 * (perf_count - TESSITURA_MIN_PERFORMANCES),
    )
    return {
        "min_midi": round(min_midi, 2),
        "max_midi": round(max_midi, 2),
        "min_hz": _midi_to_hz(min_midi),
        "max_hz": _midi_to_hz(max_midi),
        "min_note": _midi_to_note_label(min_midi),
        "max_note": _midi_to_note_label(max_midi),
        "performance_count": perf_count,
        "total_ms": int(round(total_raw_ms)),
        "blend_weight": round(blend_weight, 3),
    }


def compute_singer_learned_tessitura(singer_id: str) -> Optional[dict[str, Any]]:
    conn = get_conn()
    return _compute_learned_tessitura_from_conn(conn, singer_id)


def get_learned_tessitura_map(singer_ids: Sequence[str]) -> dict[str, dict[str, Any]]:
    if not singer_ids:
        return {}
    conn = get_conn()
    out: dict[str, dict[str, Any]] = {}
    for sid in dict.fromkeys(str(s).strip() for s in singer_ids if s):
        learned = _compute_learned_tessitura_from_conn(conn, sid)
        if learned is not None:
            out[sid] = learned
    return out


def insert_performance(
    *,
    singer_id: str,
    song_key: str,
    display_title: Optional[str] = None,
    display_artist: Optional[str] = None,
    score: int,
    pitch_accuracy: float,
    tone_stability: float,
    timing_phrasing: float,
    dynamics_range: float,
    key_shift: int = 0,
    difficulty: str = "casual",
    reference_tier: int = 2,
    scorable_ms: int = 0,
    semitone_bins: Any = None,
    played_at: Optional[float] = None,
) -> dict[str, Any]:
    clean_singer = (singer_id or "").strip()[:120]
    clean_song = (song_key or "").strip()[:512]
    if not clean_singer or not clean_song:
        raise ValueError("singer_id and song_key are required.")

    clean_title = (display_title or "").strip()[:256] or None
    clean_artist = (display_artist or "").strip()[:256] or None
    clean_score = int(max(0, min(100, round(float(score)))))
    clean_pitch = round(_clamp_float(pitch_accuracy, 0.0, 100.0), 1)
    clean_tone = round(_clamp_float(tone_stability, 0.0, 100.0), 1)
    clean_timing = round(_clamp_float(timing_phrasing, 0.0, 100.0), 1)
    clean_dyn = round(_clamp_float(dynamics_range, 0.0, 100.0), 1)
    clean_shift = int(max(-6, min(6, round(float(key_shift)))))
    clean_diff = difficulty if difficulty in VALID_DIFFICULTIES else "casual"
    clean_tier = int(max(1, min(4, int(reference_tier))))
    clean_scorable_ms = int(max(0, min(3_600_000, int(scorable_ms))))
    clean_bins = sanitize_semitone_bins(semitone_bins, reference_tier=clean_tier)
    clean_bins_json = json.dumps(clean_bins, separators=(",", ":"))
    ts = round(float(played_at) if played_at is not None else time.time(), 3)

    with _write_lock:
        conn = get_conn()
        with conn:
            prev_row = conn.execute(
                """
                SELECT MAX(score) AS prev_best
                FROM singer_performances
                WHERE singer_id = ? AND song_key = ?
                """,
                (clean_singer, clean_song),
            ).fetchone()
            prev_best = (
                int(prev_row["prev_best"])
                if prev_row is not None and prev_row["prev_best"] is not None
                else None
            )

            cursor = conn.execute(
                """
                INSERT INTO singer_performances (
                    singer_id, song_key, display_title, display_artist, played_at,
                    score, pitch_accuracy, tone_stability, timing_phrasing, dynamics_range,
                    key_shift, difficulty, reference_tier, scorable_ms, semitone_bins_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    clean_singer,
                    clean_song,
                    clean_title,
                    clean_artist,
                    ts,
                    clean_score,
                    clean_pitch,
                    clean_tone,
                    clean_timing,
                    clean_dyn,
                    clean_shift,
                    clean_diff,
                    clean_tier,
                    clean_scorable_ms,
                    clean_bins_json,
                ),
            )
            perf_id = int(cursor.lastrowid or 0)

        learned = _compute_learned_tessitura_from_conn(conn, clean_singer)

    best_score = max(prev_best, clean_score) if prev_best is not None else clean_score
    is_new_best = prev_best is None or clean_score > prev_best
    return {
        "performance": {
            "id": perf_id,
            "singer_id": clean_singer,
            "song_key": clean_song,
            "display_title": clean_title,
            "display_artist": clean_artist,
            "played_at": ts,
            "score": clean_score,
            "pitch_accuracy": clean_pitch,
            "tone_stability": clean_tone,
            "timing_phrasing": clean_timing,
            "dynamics_range": clean_dyn,
            "key_shift": clean_shift,
            "difficulty": clean_diff,
            "reference_tier": clean_tier,
            "scorable_ms": clean_scorable_ms,
            "semitone_bins": clean_bins,
        },
        "best_score": best_score,
        "is_new_best": is_new_best,
        "learned_tessitura": learned,
    }


def list_singer_performances(
    singer_id: str,
    *,
    limit: int = 30,
    song_key: Optional[str] = None,
) -> list[dict[str, Any]]:
    sid = (singer_id or "").strip()
    if not sid:
        return []
    safe_limit = max(1, min(200, int(limit)))
    conn = get_conn()
    if song_key and song_key.strip():
        rows = conn.execute(
            """
            SELECT * FROM singer_performances
            WHERE singer_id = ? AND song_key = ?
            ORDER BY played_at DESC
            LIMIT ?
            """,
            (sid, song_key.strip(), safe_limit),
        ).fetchall()
    else:
        rows = conn.execute(
            """
            SELECT * FROM singer_performances
            WHERE singer_id = ?
            ORDER BY played_at DESC
            LIMIT ?
            """,
            (sid, safe_limit),
        ).fetchall()
    return [_row_to_perf_dict(r) for r in rows]


def get_singer_song_bests(
    singer_id: str,
    *,
    song_keys: Optional[list[str]] = None,
) -> dict[str, dict[str, Any]]:
    sid = (singer_id or "").strip()
    if not sid:
        return {}
    conn = get_conn()
    if song_keys:
        clean_keys = [k.strip() for k in song_keys if isinstance(k, str) and k.strip()]
        if not clean_keys:
            return {}
        placeholders = ",".join("?" for _ in clean_keys)
        rows = conn.execute(
            f"""
            SELECT song_key, MAX(score) AS best_score, COUNT(*) AS play_count, MAX(played_at) AS last_played_at
            FROM singer_performances
            WHERE singer_id = ? AND song_key IN ({placeholders})
            GROUP BY song_key
            """,
            [sid, *clean_keys],
        ).fetchall()
    else:
        rows = conn.execute(
            """
            SELECT song_key, MAX(score) AS best_score, COUNT(*) AS play_count, MAX(played_at) AS last_played_at
            FROM singer_performances
            WHERE singer_id = ?
            GROUP BY song_key
            """,
            (sid,),
        ).fetchall()

    return {
        str(r["song_key"]): {
            "best_score": int(r["best_score"]),
            "play_count": int(r["play_count"]),
            "last_played_at": float(r["last_played_at"]),
        }
        for r in rows
    }
