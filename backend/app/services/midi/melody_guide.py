"""Symbolic melody guide storage (melody/melody.json) and zero-dependency SMF Type 1 MIDI export/import."""
from __future__ import annotations

import json
import struct
from pathlib import Path
from typing import Any, Optional

from app.services.core.fsutil import atomic_write_json, ensure_marker_file

MELODY_SCHEMA_VERSION = 4
MELODY_DIR_NAME = "melody"
MELODY_JSON_NAME = "melody.json"
MELODY_LOCK_NAME = ".lock"
CURVE_HOP_MS = 20
PITCH_BEND_RANGE_SEMITONES = 2.0
LEGATO_MAX_GAP_MS = 55.0
PHRASE_GAP_MS = 380.0


def melody_dir(song_dir: Path) -> Path:
    return song_dir / MELODY_DIR_NAME


def melody_path(song_dir: Path) -> Path:
    return melody_dir(song_dir) / MELODY_JSON_NAME


def melody_locked(song_dir: Path) -> bool:
    return (melody_dir(song_dir) / MELODY_LOCK_NAME).is_file()


def has_melody_guide(song_dir: Path) -> bool:
    path = melody_path(song_dir)
    return path.is_file() and path.stat().st_size > 2


def read_melody_guide(song_dir: Path) -> Optional[dict[str, Any]]:
    path = melody_path(song_dir)
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
        return loaded if isinstance(loaded, dict) and isinstance(loaded.get("notes"), list) else None
    except (FileNotFoundError, OSError, ValueError):
        return None


def save_melody_guide(song_dir: Path, guide: dict[str, Any], *, lock: bool = False) -> Path:
    target_dir = melody_dir(song_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    target = target_dir / MELODY_JSON_NAME
    atomic_write_json(target, guide, indent=None)
    if lock:
        ensure_marker_file(target_dir / MELODY_LOCK_NAME)
    return target


def clear_melody_override(song_dir: Path) -> None:
    target_dir = melody_dir(song_dir)
    if not target_dir.is_dir():
        return
    for name in (MELODY_LOCK_NAME, MELODY_JSON_NAME):
        (target_dir / name).unlink(missing_ok=True)


# ---------------------------------------------------------------------------
# Zero-Dependency Standard MIDI File (SMF Type 1) Export & Import
# ---------------------------------------------------------------------------

def _encode_vlq(value: int) -> bytes:
    v = max(0, int(value))
    chunks = [v & 0x7F]
    v >>= 7
    while v:
        chunks.append((v & 0x7F) | 0x80)
        v >>= 7
    return bytes(reversed(chunks))


def _decode_vlq(data: bytes, pos: int) -> tuple[int, int]:
    val = 0
    for _ in range(4):
        if pos >= len(data):
            break
        b = data[pos]
        pos += 1
        val = (val << 7) | (b & 0x7F)
        if not (b & 0x80):
            break
    return val, pos


def export_melody_guide_to_midi(guide: dict[str, Any], title: str = "Kanta Melody Guide") -> bytes:
    tpq = 480
    bpm = float(guide.get("bpm") or 120.0)
    bpm = max(40.0, min(240.0, bpm))
    us_per_beat = int(round(60_000_000.0 / bpm))
    ticks_per_ms = (tpq * 1000.0) / us_per_beat
    hop_ms = max(5, int(guide.get("hop_ms") or CURVE_HOP_MS))
    bend_range = max(1.0, float(guide.get("pitch_bend_range") or PITCH_BEND_RANGE_SEMITONES))

    def _ms_to_tick(ms: float) -> int:
        return max(0, int(round(ms * ticks_per_ms)))

    t0 = bytearray()
    name_bytes = title.encode("utf-8", errors="ignore")[:80]
    t0 += b"\x00\xFF\x03" + _encode_vlq(len(name_bytes)) + name_bytes
    t0 += b"\x00\xFF\x51\x03" + us_per_beat.to_bytes(3, "big")
    t0 += b"\x00\xFF\x2F\x00"

    events: list[tuple[int, int, bytes]] = []
    bend_semis = max(1, min(24, int(round(bend_range))))
    events.append((0, 0, bytes([0xC0, 73])))
    events.append((0, 1, bytes([0xB0, 101, 0])))
    events.append((0, 2, bytes([0xB0, 100, 0])))
    events.append((0, 3, bytes([0xB0, 6, bend_semis])))
    events.append((0, 4, bytes([0xB0, 38, 0])))
    events.append((0, 5, bytes([0xB0, 101, 127])))
    events.append((0, 6, bytes([0xB0, 100, 127])))

    for note in guide.get("notes") or ():
        s_ms = int(note["start_ms"])
        e_ms = max(s_ms + 10, int(note["end_ms"]))
        midi_num = max(0, min(127, int(round(float(note["midi"])))))
        vel = max(1, min(127, int(round(float(note.get("velocity", 0.8)) * 127))))
        t_on = _ms_to_tick(s_ms)
        t_off = max(t_on + 1, _ms_to_tick(e_ms))

        curves_p = note.get("pitch_cents") or []
        curves_e = note.get("expr") or []
        if curves_p:
            c0 = float(curves_p[0])
            pb0 = max(0, min(16383, int(round(8192 + (c0 / (bend_semis * 100.0)) * 8191))))
            events.append((t_on, 10, bytes([0xE0, pb0 & 0x7F, (pb0 >> 7) & 0x7F])))
        if curves_e:
            cc0 = max(1, min(127, int(round(float(curves_e[0]) * 1.27))))
            events.append((t_on, 11, bytes([0xB0, 11, cc0])))

        events.append((t_on, 20, bytes([0x90, midi_num, vel])))

        steps = max(len(curves_p), len(curves_e))
        for k in range(1, steps):
            tk = _ms_to_tick(s_ms + k * hop_ms)
            if tk >= t_off:
                break
            if k < len(curves_p):
                pb = max(0, min(16383, int(round(8192 + (float(curves_p[k]) / (bend_semis * 100.0)) * 8191))))
                events.append((tk, 15, bytes([0xE0, pb & 0x7F, (pb >> 7) & 0x7F])))
            if k < len(curves_e):
                cc = max(1, min(127, int(round(float(curves_e[k]) * 1.27))))
                events.append((tk, 16, bytes([0xB0, 11, cc])))

        events.append((t_off, 5, bytes([0x80, midi_num, 0])))

    events.sort(key=lambda item: (item[0], item[1]))
    t1 = bytearray()
    last_tick = 0
    for tick, _prio, payload in events:
        t1 += _encode_vlq(tick - last_tick) + payload
        last_tick = tick
    t1 += b"\x00\xFF\x2F\x00"

    header = b"MThd" + struct.pack(">IHHH", 6, 1, 2, tpq)
    chunk0 = b"MTrk" + struct.pack(">I", len(t0)) + bytes(t0)
    chunk1 = b"MTrk" + struct.pack(">I", len(t1)) + bytes(t1)
    return header + chunk0 + chunk1


def parse_midi_to_melody_guide(
    midi_bytes: bytes,
    *,
    source_name: str = "uploaded.mid",
) -> dict[str, Any]:
    if len(midi_bytes) < 14 or midi_bytes[:4] != b"MThd":
        raise ValueError("File is not a valid Standard MIDI file (missing MThd header).")
    hdr_len, _fmt, num_tracks, division = struct.unpack(">IHHH", midi_bytes[4:14])
    if division & 0x8000:
        raise ValueError("SMPTE timecode MIDI files are not supported.")
    tpq = max(1, division)

    pos = 8 + hdr_len
    tempo_changes: list[tuple[int, int]] = [(0, 500_000)]
    track_notes: list[list[dict[str, Any]]] = []

    for _ in range(num_tracks):
        if pos + 8 > len(midi_bytes) or midi_bytes[pos : pos + 4] != b"MTrk":
            break
        trk_len = struct.unpack(">I", midi_bytes[pos + 4 : pos + 8])[0]
        pos += 8
        end = min(len(midi_bytes), pos + trk_len)

        tick = 0
        running_status = 0
        active: dict[tuple[int, int], tuple[int, int]] = {}
        notes: list[dict[str, Any]] = []

        while pos < end:
            delta, pos = _decode_vlq(midi_bytes, pos)
            tick += delta
            if pos >= end:
                break
            status = midi_bytes[pos]
            if status < 0x80:
                status = running_status
            else:
                pos += 1
                if status < 0xF0:
                    running_status = status

            if status == 0xFF:
                if pos >= end:
                    break
                meta_type = midi_bytes[pos]
                pos += 1
                mlen, pos = _decode_vlq(midi_bytes, pos)
                meta_data = midi_bytes[pos : pos + mlen]
                pos += mlen
                if meta_type == 0x51 and len(meta_data) == 3:
                    us_beat = int.from_bytes(meta_data, "big")
                    if us_beat > 0:
                        tempo_changes.append((tick, us_beat))
                continue

            if status in (0xF0, 0xF7):
                slen, pos = _decode_vlq(midi_bytes, pos)
                pos += slen
                continue

            ev_type = status & 0xF0
            channel = status & 0x0F
            if ev_type in (0xC0, 0xD0):
                pos += 1
                continue
            if pos + 2 > end:
                break
            d1, d2 = midi_bytes[pos], midi_bytes[pos + 1]
            pos += 2

            if channel == 9:
                continue
            if ev_type == 0x90 and d2 > 0:
                active[(channel, d1)] = (tick, d2)
            elif ev_type == 0x80 or (ev_type == 0x90 and d2 == 0):
                started = active.pop((channel, d1), None)
                if started is not None and tick > started[0]:
                    notes.append({
                        "start_tick": started[0],
                        "end_tick": tick,
                        "midi": d1,
                        "vel": started[1],
                    })

        if notes:
            track_notes.append(notes)
        pos = end

    if not track_notes:
        raise ValueError("No melody notes found in MIDI file.")

    def _track_score(tr: list[dict[str, Any]]) -> float:
        in_vocal = sum(1 for n in tr if 40 <= n["midi"] <= 88)
        return in_vocal * 2.0 + len(tr) * 0.25

    chosen = max(track_notes, key=_track_score)
    tempo_changes.sort(key=lambda item: item[0])

    tempo_segments: list[tuple[int, float, int]] = []
    acc_ms = 0.0
    prev_t = 0
    prev_us = 500_000
    for t_tick, us_beat in tempo_changes:
        if t_tick > prev_t:
            acc_ms += ((t_tick - prev_t) * prev_us) / (tpq * 1000.0)
        tempo_segments.append((t_tick, acc_ms, us_beat))
        prev_t = t_tick
        prev_us = us_beat

    def _tick_to_ms(target_tick: int) -> int:
        seg_tick, seg_ms, seg_us = tempo_segments[0]
        for cand in tempo_segments:
            if cand[0] <= target_tick:
                seg_tick, seg_ms, seg_us = cand
            else:
                break
        return int(round(seg_ms + ((target_tick - seg_tick) * seg_us) / (tpq * 1000.0)))

    chosen.sort(key=lambda item: (item["start_tick"], -item["midi"]))
    notes_out: list[dict[str, Any]] = []
    phrases: list[list[int]] = []

    for item in chosen:
        s_ms = _tick_to_ms(item["start_tick"])
        e_ms = max(s_ms + 30, _tick_to_ms(item["end_tick"]))
        vel = round(max(0.22, min(1.0, item["vel"] / 127.0)), 2)
        num_steps = max(2, int(round((e_ms - s_ms) / CURVE_HOP_MS)) + 1)
        expr_val = int(round(vel * 100))

        legato = False
        if notes_out:
            gap = s_ms - notes_out[-1]["end_ms"]
            if -20 <= gap <= LEGATO_MAX_GAP_MS and abs(item["midi"] - notes_out[-1]["midi"]) <= 7:
                legato = True

        notes_out.append({
            "start_ms": s_ms,
            "end_ms": e_ms,
            "midi": int(item["midi"]),
            "midi_exact": float(item["midi"]),
            "velocity": vel,
            "stability": 1.0,
            "part": 0,
            "role": 0,
            "legato": legato,
            "pitch_cents": [0] * num_steps,
            "expr": [expr_val] * num_steps,
        })
        if not phrases or (s_ms - phrases[-1][1]) > PHRASE_GAP_MS:
            phrases.append([s_ms, e_ms, 0])
        else:
            phrases[-1][1] = max(phrases[-1][1], e_ms)

    primary_bpm = round(60_000_000.0 / tempo_segments[0][2], 2) if tempo_segments else 120.0
    return {
        "schema_version": MELODY_SCHEMA_VERSION,
        "source": "midi_upload",
        "engine": "midi_upload",
        "source_stem": source_name,
        "analysis_source": "midi_upload",
        "hop_ms": CURVE_HOP_MS,
        "pitch_bend_range": PITCH_BEND_RANGE_SEMITONES,
        "tuning_cents_offset": 0.0,
        "bpm": primary_bpm,
        "musical_key": None,
        "duration_ms": notes_out[-1]["end_ms"] if notes_out else 0,
        "phrases": phrases,
        "notes": notes_out,
    }


# ---------------------------------------------------------------------------
# Phase 1 Tier-1 MIDI Pitch Reference Extractor
# ---------------------------------------------------------------------------

def _read_json_dict(path: Path) -> Optional[dict[str, Any]]:
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
        return loaded if isinstance(loaded, dict) else None
    except (FileNotFoundError, OSError, ValueError):
        return None


def _is_symbolic_guide(guide: Optional[dict[str, Any]]) -> bool:
    if not isinstance(guide, dict) or not isinstance(guide.get("notes"), list):
        return False
    source = str(guide.get("source") or "")
    engine = str(guide.get("engine") or "").lower()
    if source == "extracted" or engine.startswith(("game", "swiftf0")):
        return False
    return True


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


def _make_piecewise_time_warp(time_map: list[Any], tempo_ratio: float):
    pts: list[tuple[float, float]] = []
    for item in time_map:
        if isinstance(item, (list, tuple)) and len(item) >= 2:
            try:
                pts.append((float(item[0]), float(item[1])))
            except (TypeError, ValueError):
                continue
    pts.sort(key=lambda pair: pair[0])
    if len(pts) < 2:
        return None

    import numpy as np

    xs = np.array([p[0] for p in pts], dtype=np.float64)
    ys = np.array([p[1] for p in pts], dtype=np.float64)
    ratio = float(tempo_ratio) if tempo_ratio > 0 else 1.0

    def _warp(t_ms: float) -> int:
        if t_ms <= xs[0]:
            return max(0, int(round(ys[0] + (t_ms - xs[0]) * ratio)))
        if t_ms >= xs[-1]:
            return max(0, int(round(ys[-1] + (t_ms - xs[-1]) * ratio)))
        return max(0, int(round(float(np.interp(t_ms, xs, ys)))))

    return _warp


def _resolve_midi_key_compensation(align_info: Any) -> int:
    """Fold alignment semitone shift into [-6, +5], matching frontend resolveMidiBandKeyCompensation."""
    if not isinstance(align_info, dict):
        return 0
    raw_conf = align_info.get("confidence")
    is_reliable = bool(align_info.get("reliable")) or (
        isinstance(raw_conf, (int, float)) and float(raw_conf) >= 0.45
    )
    if not is_reliable:
        return 0
    key_mod = align_info.get("key_shift_mod12")
    if isinstance(key_mod, (int, float)):
        return max(-6, min(5, int(round(float(key_mod)))))
    raw_shift = align_info.get("semitone_shift")
    if isinstance(raw_shift, (int, float)):
        st = int(round(float(raw_shift)))
        return (((st + 6) % 12) + 12) % 12 - 6
    return 0


def build_midi_pitch_reference(
    song_dir: Path,
    *,
    vocal_median_midi: Optional[float] = None,
    mode: str = "audio",
) -> Optional[dict[str, Any]]:
    """
    Extract a Tier-1 symbolic MIDI melody reference.

    - `mode="audio"` (default): aligned to original song audio timeline.
    - `mode="midi"`: unwarped native MIDI timeline with mod-12 key compensation for hybrid tracks.

    Returns None when melody is disabled, unavailable, or contains fewer than 8 lead notes.
    """
    from app.services.midi.metadata import song_has_audio

    sidecar = _read_json_dict(song_dir / ".kanta.json") or {}
    midi_meta = sidecar.get("midi_karaoke")
    if isinstance(midi_meta, dict) and midi_meta.get("melody_disabled"):
        return None
    midi_meta = midi_meta if isinstance(midi_meta, dict) else {}

    has_audio = bool(song_has_audio(song_dir))
    chosen_guide: Optional[dict[str, Any]] = None
    source_label = "midi_native"
    alignment_conf = 1.0
    warp_fn = None
    semitone_shift = 0

    if mode == "midi":
        # Unwarped MIDI-native timeline: prefer melody_midi.json, else non-aligned melody.json, else parse .mid/.kar.
        native_guide = _read_json_dict(melody_dir(song_dir) / "melody_midi.json")
        if _is_symbolic_guide(native_guide):
            chosen_guide = native_guide
        else:
            guide = read_melody_guide(song_dir)
            if _is_symbolic_guide(guide) and str((guide or {}).get("source") or "") != "midi_karaoke_aligned":
                chosen_guide = guide
            else:
                try:
                    from app.services.midi.karaoke import find_song_midi_file, parse_midi_karaoke

                    midi_file = find_song_midi_file(song_dir)
                    if midi_file is not None and midi_file.is_file():
                        parsed = parse_midi_karaoke(midi_file.read_bytes(), filename=midi_file.name)
                        if isinstance(parsed.get("notes"), list) and parsed["notes"]:
                            chosen_guide = {
                                "notes": parsed["notes"],
                                "musical_key": parsed.get("musical_key"),
                                "duration_ms": int(round(float(parsed.get("duration_seconds") or 0) * 1000.0)),
                            }
                except Exception:
                    chosen_guide = None

        source_label = "midi_native"
        alignment_conf = 1.0
        warp_fn = None
        if has_audio:
            semitone_shift = _resolve_midi_key_compensation(midi_meta.get("alignment"))
    else:
        # (a) Prefer symbolic melody.json if present and not audio-extracted.
        guide = read_melody_guide(song_dir)
        if _is_symbolic_guide(guide):
            assert guide is not None
            chosen_guide = guide
            raw_src = str(guide.get("source") or "")
            if raw_src == "midi_karaoke_aligned":
                source_label = "midi_aligned"
            elif raw_src == "midi_upload":
                source_label = "midi_upload"
            else:
                source_label = "midi_native"
            align_info = guide.get("alignment")
            if isinstance(align_info, dict) and isinstance(align_info.get("confidence"), (int, float)):
                alignment_conf = max(0.0, min(1.0, float(align_info["confidence"])))
        else:
            midi_native_file = melody_dir(song_dir) / "melody_midi.json"
            native_guide = _read_json_dict(midi_native_file)
            if _is_symbolic_guide(native_guide):
                assert native_guide is not None
                if not has_audio:
                    # (b) Standalone MIDI-only song.
                    chosen_guide = native_guide
                    source_label = "midi_native"
                    alignment_conf = 1.0
                else:
                    # (c) Hybrid song: warp melody_midi.json using saved sidecar alignment.
                    align_info = midi_meta.get("alignment")
                    if isinstance(align_info, dict):
                        raw_conf = align_info.get("confidence")
                        time_map = align_info.get("time_map")
                        if (
                            isinstance(raw_conf, (int, float))
                            and float(raw_conf) >= 0.40
                            and isinstance(time_map, list)
                            and len(time_map) >= 2
                        ):
                            tempo_ratio = align_info.get("tempo_ratio")
                            ratio = float(tempo_ratio) if isinstance(tempo_ratio, (int, float)) and tempo_ratio > 0 else 1.0
                            warp_fn = _make_piecewise_time_warp(time_map, ratio)
                            if warp_fn is not None:
                                chosen_guide = native_guide
                                source_label = "midi_aligned"
                                alignment_conf = max(0.0, min(1.0, float(raw_conf)))
                                raw_shift = align_info.get("semitone_shift")
                                if isinstance(raw_shift, (int, float)):
                                    semitone_shift = int(round(raw_shift))

    if chosen_guide is None:
        return None

    notes_out: list[dict[str, Any]] = []
    for raw in chosen_guide.get("notes") or ():
        if not isinstance(raw, dict):
            continue
        role = raw.get("role")
        if role is not None and role != 0:
            continue
        raw_midi = raw.get("midi", raw.get("midi_exact"))
        raw_start = raw.get("start_ms")
        raw_end = raw.get("end_ms")
        if not isinstance(raw_midi, (int, float)) or not isinstance(raw_start, (int, float)) or not isinstance(raw_end, (int, float)):
            continue
        if warp_fn is not None:
            s_ms = warp_fn(float(raw_start))
            e_ms = max(s_ms + 30, warp_fn(float(raw_end)))
        else:
            s_ms = max(0, int(round(float(raw_start))))
            e_ms = max(s_ms + 30, int(round(float(raw_end))))
        midi_num = max(0, min(127, int(round(float(raw_midi))) + semitone_shift))
        raw_vel = raw.get("velocity", 0.8)
        vel = max(0.05, min(1.0, float(raw_vel))) if isinstance(raw_vel, (int, float)) else 0.8
        notes_out.append({
            "start_ms": s_ms,
            "end_ms": e_ms,
            "midi": midi_num,
            "velocity": round(vel, 3),
        })

    if len(notes_out) < 8:
        return None

    notes_out.sort(key=lambda item: (item["start_ms"], item["end_ms"]))

    octave_shift = 0
    if has_audio and vocal_median_midi is not None:
        midis = [float(n["midi"]) for n in notes_out]
        weights = [float(max(1, n["end_ms"] - n["start_ms"])) for n in notes_out]
        midi_median = _weighted_median(midis, weights)
        diff = float(vocal_median_midi) - midi_median
        k = int(round(diff / 12.0))
        if k != 0 and abs(diff - 12.0 * k) <= 4.0:
            octave_shift = 12 * k
            for note in notes_out:
                note["midi"] = max(0, min(127, int(note["midi"]) + octave_shift))

    duration_ms = max(
        int(chosen_guide.get("duration_ms") or 0) if warp_fn is None else 0,
        notes_out[-1]["end_ms"],
    )
    return {
        "source": source_label,
        "notes": notes_out,
        "alignment_confidence": round(alignment_conf, 3),
        "octave_shift": octave_shift,
        "musical_key": chosen_guide.get("musical_key"),
        "duration_ms": duration_ms,
    }