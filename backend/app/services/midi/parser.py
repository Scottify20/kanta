"""Binary Standard MIDI / .kar parser, strict multi-layer vocal detector, duet-aware syllable TTML & melody builders."""
from __future__ import annotations

from bisect import bisect_left
from pathlib import Path
import re
import struct
from typing import Any, Mapping, Optional, Sequence
from xml.sax.saxutils import escape as xml_escape

import numpy as np

from app.services.midi.melody_guide import (
    CURVE_HOP_MS,
    LEGATO_MAX_GAP_MS,
    MELODY_SCHEMA_VERSION,
    PHRASE_GAP_MS,
    PITCH_BEND_RANGE_SEMITONES,
)
from app.services.midi.language import analyze_midi_semantics
from app.services.midi.metadata import (
    build_normalized_lyric_blob,
    clean_midi_display_name,
    extract_filename_pair_candidates,
    format_ttml_time,
    infer_names_from_filename,
    orient_artist_title_pair,
    parse_kar_header_lines,
    parse_videoke_metadata,
    strip_double_midi_ext,
)
from app.services.analysis.vocal_pitch import MIN_VOICED_FRAMES, summarize_pitches

_POSITIVE_NAME_RE = re.compile(
    r"\b(melod\w*|vocal\w*|vox|lead|voice|sing\w*|cant\w*|chant|gesang|vokal\w*|"
    r"part\s+vocals|harm(?:ony|onies|\d+)|duet|karaoke|soprano|tenor|alto|main\s*mel|rap\s*line)\b",
    re.IGNORECASE,
)
_NEGATIVE_NAME_RE = re.compile(
    r"\b(drum\w*|perc\w*|bass|chord\w*|rhythm|accomp\w*|backing|pad\w*|arp\w*|"
    r"click|metronome|tempo|beat|kit|hihat|snare|kick|tom|cymbal)\b",
    re.IGNORECASE,
)
_SOFT_NEGATIVE_NAME_RE = re.compile(
    r"\b(piano|pno|guitar|gtr|organ|string\w*|str\b|harpsichord|clav|rhodes|epiano|brass|horn\w*|synth)\b",
    re.IGNORECASE,
)
_MELODY_GM_PROGRAMS = set(range(52, 55)) | set(range(64, 76)) | set(range(80, 82))
_BASS_GM_PROGRAMS = set(range(32, 40))
_VOCAL_HARMONY_INTERVALS = {3, 4, 5, 7, 8, 9}
_KAR_TAG_RE = re.compile(r"^@([A-Za-z])(.*)$")

_DUET_PREFIX_RE = re.compile(
    r"^\s*(?:"
    r"(?P<br>[\(\[\<])\s*(?P<btag>male|female|both|duet|all|man|woman|boy|girl|guy|m&f|f&m|m/f|f/m|v1|v2|m|f|b|d)\s*[\)\]\>]\s*:?\s*"
    r"|"
    r"(?P<ctag>male|female|both|duet|all|man|woman|boy|girl|guy|m&f|f&m|m/f|f/m|v1|v2|m|f|b|d)\s*:\s*"
    r")",
    re.IGNORECASE,
)


def _duet_tag_to_agent(tag: str) -> Optional[str]:
    low = tag.strip().lower()
    if low in ("m", "male", "man", "boy", "guy", "v1"):
        return "v1"
    if low in ("f", "female", "woman", "girl", "v2"):
        return "v2"
    if low in ("b", "d", "both", "duet", "all", "m&f", "f&m", "m/f", "f/m"):
        return "v1000"
    return None


def _decode_midi_text(raw: bytes) -> str:
    cleaned = raw.replace(b"\x00", b"")
    for enc in ("utf-8", "cp1252", "latin-1"):
        try:
            return cleaned.decode(enc)
        except UnicodeDecodeError:
            continue
    return cleaned.decode("latin-1", errors="ignore")


def _decode_vlq(data: bytes, pos: int, end: int) -> tuple[int, int]:
    val = 0
    for _ in range(4):
        if pos >= end:
            break
        b = data[pos]
        pos += 1
        val = (val << 7) | (b & 0x7F)
        if not (b & 0x80):
            break
    return val, pos


def _dedup_ticks(ticks: list[int], min_gap: int) -> list[int]:
    if not ticks:
        return []
    ordered = sorted(ticks)
    out = [ordered[0]]
    for t in ordered[1:]:
        if (t - out[-1]) >= min_gap:
            out.append(t)
    return out


def _has_near_tick(sorted_ticks: list[int], target: int, tol: int) -> bool:
    idx = bisect_left(sorted_ticks, target)
    if idx < len(sorted_ticks) and abs(sorted_ticks[idx] - target) <= tol:
        return True
    if idx > 0 and abs(sorted_ticks[idx - 1] - target) <= tol:
        return True
    return False


def _compute_monophony(notes: list[tuple[int, int, int, int]], legato_tol: int) -> float:
    if len(notes) <= 1:
        return 1.0
    ordered = sorted(notes, key=lambda n: (n[0], n[1]))
    poly_count = 0
    active_end = ordered[0][1]
    for s, e, _pitch, _vel in ordered[1:]:
        dur = max(1, e - s)
        overlap = active_end - s
        if overlap > legato_tol and (overlap / dur) > 0.25:
            poly_count += 1
        if e > active_end:
            active_end = e
    return max(0.0, 1.0 - (poly_count / len(ordered)))


def _measure_layer_relation(
    cand_notes: list[tuple[int, int, int, int]],
    primary_sorted: list[tuple[int, int, int, int]],
    primary_starts: list[int],
    double_tol: int,
) -> tuple[float, float, float, float]:
    if not cand_notes or not primary_sorted:
        return 0.0, 0.0, 0.0, 0.0

    aligned = 0
    unison_oct = 0
    close_harmony = 0
    overlapping = 0
    n_prim = len(primary_sorted)

    for s, _e, pitch, _vel in cand_notes:
        idx = bisect_left(primary_starts, s)
        best_p: Optional[int] = None
        best_dist = double_tol + 1
        overlaps_here = False

        for ci in (idx - 1, idx, idx + 1):
            if 0 <= ci < n_prim:
                ps, pe, pp, _ = primary_sorted[ci]
                if ps <= s < pe:
                    overlaps_here = True
                dist = abs(ps - s)
                if dist <= double_tol and dist < best_dist:
                    best_dist = dist
                    best_p = pp

        if overlaps_here:
            overlapping += 1
        if best_p is not None:
            aligned += 1
            interval = abs(pitch - best_p)
            if interval in (0, 12):
                unison_oct += 1
            elif interval in _VOCAL_HARMONY_INTERVALS:
                close_harmony += 1

    total = len(cand_notes)
    return (
        aligned / total,
        (unison_oct / aligned) if aligned else 0.0,
        (close_harmony / aligned) if aligned else 0.0,
        overlapping / total,
    )


def _detect_melody_layers(
    chosen: dict[str, Any],
    candidates: list[dict[str, Any]],
    lyric_ticks: list[int],
    sync_tol: int,
    double_tol: int,
    *,
    has_lyrics: bool,
    explicit_single: bool,
    preferred_streams: Optional[Sequence[tuple[int, int]]] = None,
    preferred_channels: Optional[Sequence[int]] = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    def _layer_info(cand: dict[str, Any], role: str) -> dict[str, Any]:
        return {
            "track": cand["track"],
            "channel": cand["channel"],
            "channel_display": cand["channel"] + 1,
            "track_name": cand["track_name"],
            "role": role,
            "score": cand["score"],
        }

    layers: list[dict[str, Any]] = [_layer_info(chosen, "primary")]
    complementary: list[dict[str, Any]] = []

    primary_sorted = sorted(chosen["_raw_notes"], key=lambda n: (n[0], -n[2]))
    primary_starts = [n[0] for n in primary_sorted]

    if preferred_streams:
        want_pairs = {(int(t), int(c)) for t, c in preferred_streams if int(c) != 9}
        for cand in candidates:
            if cand["channel"] == 9:
                continue
            pair = (cand["track"], cand["channel"])
            if pair == (chosen["track"], chosen["channel"]):
                continue
            if pair in want_pairs:
                _, _, _, overlap_r = _measure_layer_relation(
                    cand["_raw_notes"], primary_sorted, primary_starts, double_tol
                )
                role = "complementary" if overlap_r < 0.35 else "manual_layer"
                layers.append(_layer_info(cand, role))
                if overlap_r < 0.35:
                    complementary.append(cand)
        return layers, complementary

    if preferred_channels:
        want_c = {int(c) for c in preferred_channels if 0 <= int(c) <= 15 and int(c) != 9}
        for cand in candidates:
            if cand["channel"] == 9:
                continue
            if cand["track"] == chosen["track"] and cand["channel"] == chosen["channel"]:
                continue
            if cand["channel"] in want_c:
                _, _, _, overlap_r = _measure_layer_relation(
                    cand["_raw_notes"], primary_sorted, primary_starts, double_tol
                )
                role = "complementary" if overlap_r < 0.35 else "manual_layer"
                layers.append(_layer_info(cand, role))
                if overlap_r < 0.35:
                    complementary.append(cand)
        return layers, complementary

    if explicit_single:
        return layers, complementary

    active_channels = {c["channel"] for c in candidates if c["channel"] != 9}
    if len(active_channels) <= 1:
        return layers, complementary
    max_auto_channels = max(1, min(3, len(active_channels) - 1))
    selected_channels = {chosen["channel"]}

    uncovered_lyrics = (
        [lt for lt in lyric_ticks if not _has_near_tick(chosen["_note_starts"], lt, sync_tol)]
        if has_lyrics
        else []
    )
    prim_note_count = max(1, len(chosen["_raw_notes"]))

    for cand in candidates:
        if cand["track"] == chosen["track"] and cand["channel"] == chosen["channel"]:
            continue
        ch = cand["channel"]
        if ch == 9 or cand["name_neg"] or cand["program"] in _BASS_GM_PROGRAMS:
            continue
        if ch not in selected_channels and len(selected_channels) >= max_auto_channels:
            continue
        if cand["in_vocal_range"] < 0.78 or not (48 <= cand["med_pitch"] <= 84):
            continue

        count_ratio = len(cand["_raw_notes"]) / prim_note_count
        aligned_r, unison_r, harmony_r, overlap_r = _measure_layer_relation(
            cand["_raw_notes"], primary_sorted, primary_starts, double_tol
        )

        role: Optional[str] = None
        merge_into_guide = False

        if (
            cand["mono"] >= 0.85
            and 0.35 <= count_ratio <= 1.50
            and aligned_r >= 0.72
            and unison_r >= 0.82
        ):
            role = "unison_double"

        elif (
            has_lyrics
            and len(uncovered_lyrics) >= max(8, int(len(lyric_ticks) * 0.12))
            and cand["mono"] >= 0.84
            and overlap_r < 0.25
            and cand["note_prec"] >= 0.50
        ):
            uncovered_hits = sum(
                1 for lt in uncovered_lyrics if _has_near_tick(cand["_note_starts"], lt, sync_tol)
            )
            if uncovered_hits >= 8 and (uncovered_hits / max(1, len(uncovered_lyrics))) >= 0.40:
                role = "complementary"
                merge_into_guide = True
                uncovered_lyrics = [
                    lt
                    for lt in uncovered_lyrics
                    if not _has_near_tick(cand["_note_starts"], lt, sync_tol)
                ]

        elif (
            ch == chosen["channel"]
            and cand["track"] != chosen["track"]
            and cand["mono"] >= 0.85
            and overlap_r < 0.25
            and cand["score"] >= 35.0
        ):
            role = "complementary"
            merge_into_guide = True

        elif (
            cand["mono"] >= 0.86
            and not cand["name_soft_neg"]
            and 0.30 <= count_ratio <= 1.45
            and aligned_r >= 0.75
            and (unison_r + harmony_r) >= 0.82
            and (cand["name_pos"] or cand["lyric_sync"] >= 0.62)
        ):
            role = "harmony_double"

        elif (
            cand["name_pos"]
            and cand["mono"] >= 0.85
            and cand["score"] >= 48.0
            and (not has_lyrics or cand["lyric_recall"] >= 0.35)
        ):
            role = "named_layer"
            merge_into_guide = overlap_r < 0.25

        if role is not None:
            layers.append(_layer_info(cand, role))
            selected_channels.add(ch)
            if merge_into_guide:
                complementary.append(cand)
            if len(layers) >= 4:
                break

    return layers, complementary


def _raw_notes_to_ms_list(
    raw_notes: list[tuple[int, int, int, int]],
    tick_to_ms,
    *,
    part: int = 0,
) -> list[dict[str, Any]]:
    raw_sorted = sorted(raw_notes, key=lambda item: (item[0], -item[2]))
    out: list[dict[str, Any]] = []
    for s_tick, e_tick, pitch, vel in raw_sorted:
        s_ms = tick_to_ms(s_tick)
        e_ms = max(s_ms + 30, tick_to_ms(e_tick))
        if out:
            prev = out[-1]
            if abs(s_ms - prev["start_ms"]) <= 25:
                if pitch > prev["midi"]:
                    prev["midi"] = int(pitch)
                    prev["midi_exact"] = float(pitch)
                    prev["end_ms"] = max(prev["end_ms"], e_ms)
                continue
            if prev["end_ms"] > s_ms:
                prev["end_ms"] = max(prev["start_ms"] + 25, s_ms)
        out.append({
            "start_ms": s_ms,
            "end_ms": e_ms,
            "midi": int(pitch),
            "midi_exact": float(pitch),
            "velocity": round(max(0.24, min(1.0, vel / 127.0)), 2),
            "part": part,
        })
    return out


def _merge_complementary_notes(
    primary_notes: list[dict[str, Any]],
    extra_note_lists: list[list[dict[str, Any]]],
) -> list[dict[str, Any]]:
    if not extra_note_lists:
        return primary_notes
    merged = list(primary_notes)
    prim_starts = [n["start_ms"] for n in primary_notes]

    for extra in extra_note_lists:
        for note in extra:
            s_ms, e_ms = note["start_ms"], note["end_ms"]
            idx = bisect_left(prim_starts, s_ms)
            collides = False
            for ci in (idx - 1, idx):
                if 0 <= ci < len(primary_notes):
                    pn = primary_notes[ci]
                    overlap = min(e_ms, pn["end_ms"]) - max(s_ms, pn["start_ms"])
                    if overlap > 45:
                        collides = True
                        break
            if not collides:
                merged.append(note)

    merged.sort(key=lambda n: (n["start_ms"], n.get("part", 0), -n["midi"]))
    cleaned: list[dict[str, Any]] = []
    for n in merged:
        if cleaned and cleaned[-1]["end_ms"] > n["start_ms"]:
            cleaned[-1]["end_ms"] = max(cleaned[-1]["start_ms"] + 25, n["start_ms"])
        cleaned.append(n)
    return cleaned


def _enforce_monotonic_line_tokens(tokens: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Guarantee strictly sequential, non-overlapping spans inside a single line (single sweeper)."""
    if not tokens:
        return []
    out: list[dict[str, Any]] = []
    for raw in tokens:
        s_ms = max(0, int(raw["start_ms"]))
        e_ms = max(s_ms + 30, int(raw["end_ms"]))
        if out:
            prev = out[-1]
            if s_ms < prev["start_ms"]:
                s_ms = prev["end_ms"]
            if prev["end_ms"] > s_ms:
                if s_ms - prev["start_ms"] >= 25:
                    prev["end_ms"] = s_ms
                else:
                    s_ms = prev["end_ms"]
            if e_ms <= s_ms:
                e_ms = s_ms + 30
        out.append({**raw, "start_ms": s_ms, "end_ms": e_ms})
    return out


def _apply_duet_agents_to_lines(lines: list[dict[str, Any]]) -> None:
    """Detect inline karaoke duet prefixes (M:/F:/B:/D:/[Male]/[Female]) and assign TTML agents."""
    if not lines:
        return
    explicit_agents: list[Optional[str]] = []
    cleaned_first_texts: list[Optional[tuple[int, str]]] = []

    for line in lines:
        full_text = str(line.get("text") or "")
        m = _DUET_PREFIX_RE.match(full_text)
        if not m:
            explicit_agents.append(None)
            cleaned_first_texts.append(None)
            continue
        tag = m.group("btag") or m.group("ctag") or ""
        agent = _duet_tag_to_agent(tag)
        explicit_agents.append(agent)
        cleaned_first_texts.append((m.end(), full_text[m.end():].lstrip()))

    distinct = {a for a in explicit_agents if a is not None}
    if len(distinct) < 2 and "v2" not in distinct and "v1000" not in distinct:
        return

    active_agent = "v1"
    for line, found_agent, strip_info in zip(lines, explicit_agents, cleaned_first_texts):
        if found_agent is not None:
            active_agent = found_agent
            if strip_info is not None:
                strip_len, new_text = strip_info
                tokens = line.get("tokens") or []
                rem = strip_len
                new_tokens: list[dict[str, Any]] = []
                for tok in tokens:
                    txt = str(tok["text"])
                    if rem > 0:
                        if len(txt) <= rem:
                            rem -= len(txt)
                            continue
                        txt = txt[rem:].lstrip()
                        rem = 0
                        if not txt:
                            continue
                    new_tokens.append({**tok, "text": txt})
                if new_tokens and new_text:
                    line["tokens"] = new_tokens
                    line["text"] = new_text
        line["agent"] = active_agent


def _reconstruct_lyric_lines(
    raw_events: list[tuple[int, str]],
    tick_to_ms,
    melody_notes: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    if not raw_events:
        return []

    ordered_events = sorted(enumerate(raw_events), key=lambda pair: (pair[1][0], pair[0]))
    deduped: list[tuple[int, str]] = []
    for _, (tick, txt) in ordered_events:
        if deduped and abs(tick - deduped[-1][0]) <= 4 and txt.strip() and txt.strip() == deduped[-1][1].strip():
            continue
        deduped.append((tick, txt))

    note_starts = [n["start_ms"] for n in melody_notes]
    lines: list[dict[str, Any]] = []
    cur_tokens: list[dict[str, Any]] = []
    last_ms = -1

    def _flush_line() -> None:
        if not cur_tokens:
            return
        for i, tok in enumerate(cur_tokens):
            s_ms = tok["start_ms"]
            nxt_ms = cur_tokens[i + 1]["start_ms"] if i + 1 < len(cur_tokens) else None
            matched_end: Optional[int] = None
            if note_starts:
                idx = bisect_left(note_starts, s_ms)
                best_n = None
                for cand_i in (idx - 1, idx):
                    if 0 <= cand_i < len(melody_notes):
                        if abs(melody_notes[cand_i]["start_ms"] - s_ms) <= 140:
                            best_n = melody_notes[cand_i]
                            break
                if best_n is not None:
                    matched_end = best_n["end_ms"]
            if nxt_ms is not None:
                e_ms = min(matched_end, nxt_ms) if matched_end else nxt_ms
                e_ms = max(s_ms + 30, min(e_ms, max(s_ms + 30, nxt_ms), s_ms + 3000))
            else:
                e_ms = matched_end if (matched_end and matched_end > s_ms) else (s_ms + 550)
                e_ms = max(s_ms + 80, min(e_ms, s_ms + 4500))
            tok["end_ms"] = int(e_ms)

        monotonic = _enforce_monotonic_line_tokens(cur_tokens)
        text = "".join(t["text"] for t in monotonic).strip()
        text = re.sub(r"\s+", " ", text)
        if text:
            lines.append({
                "start_ms": monotonic[0]["start_ms"],
                "end_ms": max(t["end_ms"] for t in monotonic),
                "text": text,
                "tokens": monotonic,
            })
        cur_tokens.clear()

    for tick, raw_txt in deduped:
        cleaned = raw_txt.replace("\r\n", "\n").replace("\r", "\n")
        if not cleaned.strip() and "\n" not in cleaned:
            if cur_tokens and not cur_tokens[-1]["text"].endswith(" "):
                cur_tokens[-1]["text"] += " "
            continue

        ms = tick_to_ms(tick)
        force_break = False
        if cleaned.startswith(("/", "\\", "\n")):
            force_break = True
            cleaned = cleaned.lstrip("/\\\n")
        elif last_ms >= 0 and (ms - last_ms) >= 1800 and cur_tokens:
            force_break = True

        if force_break:
            _flush_line()

        trailing_break = cleaned.endswith(("\n", "/", "\\"))
        cleaned = cleaned.rstrip("\n/\\")
        if cleaned:
            cleaned = cleaned.replace("\n", " ")
            cur_tokens.append({"start_ms": ms, "end_ms": ms + 250, "text": cleaned})
            last_ms = ms

        if trailing_break:
            _flush_line()

    _flush_line()
    _apply_duet_agents_to_lines(lines)
    return lines


def parse_midi_karaoke(
    midi_bytes: bytes,
    *,
    filename: str = "track.kar",
    parent_hint: str = "",
    known_artists: Optional[Mapping[str, int]] = None,
    preferred_track: Optional[int] = None,
    preferred_channel: Optional[int] = None,
    preferred_streams: Optional[Sequence[tuple[int, int]]] = None,
    preferred_channels: Optional[Sequence[int]] = None,
    disable_melody: bool = False,
) -> dict[str, Any]:
    hdr_idx = midi_bytes.find(b"MThd", 0, 128)
    if hdr_idx < 0 or hdr_idx + 14 > len(midi_bytes):
        raise ValueError("File is not a valid Standard MIDI / KAR file (missing MThd header).")

    pos = hdr_idx + 4
    hdr_len, smf_fmt, num_tracks, division = struct.unpack(">IHHH", midi_bytes[pos : pos + 10])
    pos = hdr_idx + 8 + hdr_len
    if division & 0x8000:
        raise ValueError("SMPTE timecode MIDI files are not supported.")
    tpq = max(1, division)

    tempo_changes: list[tuple[int, int]] = [(0, 500_000)]
    smf_key_sig: Optional[tuple[int, int]] = None
    track_names: dict[int, str] = {}
    markers: list[tuple[int, str]] = []
    stream_notes: dict[tuple[int, int], list[tuple[int, int, int, int]]] = {}
    stream_program: dict[tuple[int, int], int] = {}
    lyric_ff05: list[tuple[int, str]] = []
    text_ff01_by_track: dict[int, list[tuple[int, str]]] = {}
    kar_titles: list[str] = []
    kar_lang = ""
    is_soft_karaoke = False
    max_song_tick = 0
    is_kar_ext = Path(filename).suffix.lower() == ".kar" or ".kar." in filename.lower()

    for t_idx in range(num_tracks):
        trk_sig = midi_bytes.find(b"MTrk", pos, min(len(midi_bytes), pos + 32))
        if trk_sig < 0 or trk_sig + 8 > len(midi_bytes):
            break
        trk_len = struct.unpack(">I", midi_bytes[trk_sig + 4 : trk_sig + 8])[0]
        pos = trk_sig + 8
        end = min(len(midi_bytes), pos + trk_len)

        tick = 0
        running_status = 0
        active: dict[tuple[int, int], list[tuple[int, int]]] = {}

        while pos < end:
            delta, pos = _decode_vlq(midi_bytes, pos, end)
            tick += delta
            if tick > max_song_tick:
                max_song_tick = tick
            if pos >= end:
                break

            status = midi_bytes[pos]
            if status < 0x80:
                if running_status == 0:
                    break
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
                mlen, pos = _decode_vlq(midi_bytes, pos, end)
                mdata = midi_bytes[pos : min(end, pos + mlen)]
                pos = min(end, pos + mlen)

                if meta_type == 0x51 and len(mdata) == 3:
                    us_beat = int.from_bytes(mdata, "big")
                    if us_beat > 0:
                        tempo_changes.append((tick, us_beat))
                elif meta_type == 0x59 and len(mdata) == 2 and smf_key_sig is None:
                    sf = struct.unpack("b", mdata[0:1])[0]
                    mi = mdata[1]
                    if -7 <= sf <= 7 and mi in (0, 1):
                        smf_key_sig = (sf, mi)
                elif meta_type == 0x03:
                    name = _decode_midi_text(mdata).strip()
                    if name and t_idx not in track_names:
                        track_names[t_idx] = name
                elif meta_type == 0x05:
                    raw_txt = _decode_midi_text(mdata)
                    if raw_txt and not raw_txt.strip().startswith("{#"):
                        lyric_ff05.append((tick, raw_txt))
                elif meta_type == 0x06:
                    marker_txt = _decode_midi_text(mdata).strip()
                    if marker_txt:
                        markers.append((tick, marker_txt))
                elif meta_type == 0x01:
                    raw_txt = _decode_midi_text(mdata)
                    stripped = raw_txt.strip()
                    if stripped:
                        m = _KAR_TAG_RE.match(stripped)
                        if m:
                            code, val = m.group(1).upper(), m.group(2).strip()
                            if code == "K":
                                is_soft_karaoke = True
                            elif code == "L" and not kar_lang:
                                kar_lang = val
                            elif code == "T" and val:
                                kar_titles.append(val)
                            continue
                    if tick > 0 and raw_txt:
                        text_ff01_by_track.setdefault(t_idx, []).append((tick, raw_txt))
                continue

            if status in (0xF0, 0xF7):
                slen, pos = _decode_vlq(midi_bytes, pos, end)
                pos = min(end, pos + slen)
                continue

            ev_type = status & 0xF0
            channel = status & 0x0F
            if ev_type == 0xC0:
                if pos < end:
                    prog = midi_bytes[pos]
                    pos += 1
                    stream_program.setdefault((t_idx, channel), prog)
                continue
            if ev_type == 0xD0:
                pos = min(end, pos + 1)
                continue

            if pos + 2 > end:
                break
            d1, d2 = midi_bytes[pos], midi_bytes[pos + 1]
            pos += 2

            if ev_type == 0x90 and d2 > 0:
                active.setdefault((channel, d1), []).append((tick, d2))
            elif ev_type == 0x80 or (ev_type == 0x90 and d2 == 0):
                starts = active.get((channel, d1))
                if starts:
                    s_tick, vel = starts.pop(0)
                    if tick > s_tick:
                        stream_notes.setdefault((t_idx, channel), []).append((s_tick, tick, d1, vel))

        for (ch, pitch), starts in active.items():
            for s_tick, vel in starts:
                if tick > s_tick:
                    stream_notes.setdefault((t_idx, ch), []).append((s_tick, tick, pitch, vel))
        pos = end

    tempo_changes.sort(key=lambda item: item[0])
    dedup_tempos: list[tuple[int, int]] = []
    for t_tick, us_beat in tempo_changes:
        if dedup_tempos and dedup_tempos[-1][0] == t_tick:
            dedup_tempos[-1] = (t_tick, us_beat)
        else:
            dedup_tempos.append((t_tick, us_beat))

    tempo_segments: list[tuple[int, float, int]] = []
    acc_ms = 0.0
    prev_t = 0
    prev_us = dedup_tempos[0][1]
    for t_tick, us_beat in dedup_tempos:
        if t_tick > prev_t:
            acc_ms += ((t_tick - prev_t) * prev_us) / (tpq * 1000.0)
        tempo_segments.append((t_tick, acc_ms, us_beat))
        prev_t = t_tick
        prev_us = us_beat

    seg_ticks = [seg[0] for seg in tempo_segments]

    def _tick_to_ms(target_tick: int) -> int:
        idx = max(0, bisect_left(seg_ticks, target_tick + 1) - 1)
        s_tick, s_ms, s_us = tempo_segments[idx]
        return int(round(s_ms + ((target_tick - s_tick) * s_us) / (tpq * 1000.0)))

    duration_ms = max(0, _tick_to_ms(max_song_tick))
    primary_bpm = round(60_000_000.0 / tempo_segments[0][2], 2) if tempo_segments else 120.0

    lyric_kind = "none"
    raw_lyric_events: list[tuple[int, str]] = []
    if len([e for e in lyric_ff05 if e[1].strip() not in ("", "/", "\\")]) >= 10:
        lyric_kind = "smf_lyric"
        raw_lyric_events = lyric_ff05
    elif text_ff01_by_track:
        best_txt = max(text_ff01_by_track.values(), key=len)
        useful = [e for e in best_txt if e[1].strip() not in ("", "/", "\\")]
        if len(useful) >= 12 and (is_soft_karaoke or is_kar_ext or len(useful) >= 25):
            lyric_kind = "kar_text"
            raw_lyric_events = best_txt

    lyric_ticks = _dedup_ticks(
        [t for t, txt in raw_lyric_events if txt.strip() not in ("", "/", "\\")],
        max(1, tpq // 16),
    )
    has_lyrics = len(lyric_ticks) >= 10

    legato_tol = max(1, tpq // 8)
    sync_tol = max(1, tpq // 4)
    double_tol = max(1, tpq // 16)
    candidates: list[dict[str, Any]] = []
    percussion_candidates: list[dict[str, Any]] = []

    for (t_idx, ch), notes in stream_notes.items():
        if len(notes) < 12:
            continue
        t_name = track_names.get(t_idx, "")
        prog = stream_program.get((t_idx, ch), -1)

        # Keep GM Channel 10 (percussion/drums) visible for playback mute/solo, never as vocal melody.
        if ch == 9:
            percussion_candidates.append({
                "score": -500.0,
                "track": t_idx,
                "channel": ch,
                "channel_display": ch + 1,
                "track_name": t_name or "Drums / Percussion",
                "program": prog,
                "note_count": len(notes),
                "mono": 0.0,
                "lyric_sync": 0.0,
                "lyric_recall": 0.0,
                "note_prec": 0.0,
                "in_vocal_range": 0.0,
                "med_pitch": 0,
                "span_ratio": 1.0,
                "name_pos": False,
                "name_neg": True,
                "name_soft_neg": True,
                "is_percussion": True,
                "_raw_notes": notes,
                "_note_starts": [],
            })
            continue

        pitches = sorted(n[2] for n in notes)
        n_count = len(pitches)
        med_pitch = pitches[n_count // 2]
        in_vocal_range = sum(1 for p in pitches if 45 <= p <= 84) / n_count
        mono = _compute_monophony(notes, legato_tol)

        first_t = min(n[0] for n in notes)
        last_t = max(n[1] for n in notes)
        span_ratio = (last_t - first_t) / max(1, max_song_tick)

        note_starts = _dedup_ticks([n[0] for n in notes], max(1, tpq // 16))
        lyric_recall = 0.0
        note_prec = 0.0
        lyric_sync = 0.0
        if has_lyrics and note_starts:
            l_hits = sum(1 for lt in lyric_ticks if _has_near_tick(note_starts, lt, sync_tol))
            n_hits = sum(1 for nt in note_starts if _has_near_tick(lyric_ticks, nt, sync_tol))
            lyric_recall = l_hits / len(lyric_ticks)
            note_prec = n_hits / len(note_starts)
            if lyric_recall > 0.0 and note_prec > 0.0:
                lyric_sync = 0.65 * lyric_recall + 0.35 * note_prec

        score = 0.0
        if mono >= 0.90:
            score += 30.0
        elif mono >= 0.80:
            score += 18.0
        elif mono >= 0.70:
            score += 5.0
        else:
            score -= 40.0

        if has_lyrics:
            if lyric_sync >= 0.70:
                score += 55.0
            elif lyric_sync >= 0.50:
                score += 38.0
            elif lyric_sync >= 0.35:
                score += 15.0
            else:
                score -= 26.0

        name_pos = bool(t_name and _POSITIVE_NAME_RE.search(t_name))
        name_neg = bool(t_name and _NEGATIVE_NAME_RE.search(t_name)) and not name_pos
        name_soft_neg = bool(t_name and _SOFT_NEGATIVE_NAME_RE.search(t_name))
        if name_pos:
            score += 28.0
        if name_neg:
            score -= 38.0
        elif name_soft_neg and not name_pos:
            score -= 14.0

        if ch == 3 and (is_kar_ext or is_soft_karaoke):
            score += 8.0
        if prog in _MELODY_GM_PROGRAMS:
            score += 6.0
        elif prog in _BASS_GM_PROGRAMS:
            score -= 26.0

        if in_vocal_range >= 0.85 and 50 <= med_pitch <= 81:
            score += 15.0
        elif in_vocal_range >= 0.65:
            score += 6.0
        else:
            score -= 25.0

        if span_ratio >= 0.35 and n_count >= 45:
            score += 8.0
        elif n_count < 30 or span_ratio < 0.15:
            score -= 12.0

        candidates.append({
            "score": round(score, 1),
            "track": t_idx,
            "channel": ch,
            "channel_display": ch + 1,
            "track_name": t_name,
            "program": prog,
            "note_count": n_count,
            "mono": round(mono, 3),
            "lyric_sync": round(lyric_sync, 3),
            "lyric_recall": round(lyric_recall, 3),
            "note_prec": round(note_prec, 3),
            "in_vocal_range": round(in_vocal_range, 3),
            "med_pitch": int(med_pitch),
            "span_ratio": round(span_ratio, 3),
            "name_pos": name_pos,
            "name_neg": name_neg,
            "name_soft_neg": name_soft_neg,
            "is_percussion": False,
            "_raw_notes": notes,
            "_note_starts": note_starts,
        })

    candidates.sort(key=lambda c: c["score"], reverse=True)

    clean_streams: Optional[list[tuple[int, int]]] = None
    if not disable_melody and preferred_streams:
        clean_streams = [
            (int(t), int(c))
            for t, c in preferred_streams
            if 0 <= int(c) <= 15 and int(c) != 9
        ] or None

    clean_channels: Optional[list[int]] = None
    if not disable_melody and not clean_streams and preferred_channels:
        clean_channels = [
            int(c) for c in preferred_channels if 0 <= int(c) <= 15 and int(c) != 9
        ] or None

    explicit_multi = bool(clean_streams or clean_channels)
    explicit_single = (
        not disable_melody
        and (preferred_track is not None or preferred_channel is not None)
        and not explicit_multi
    )
    explicit_override = explicit_single or explicit_multi

    chosen: Optional[dict[str, Any]] = None
    if not disable_melody:
        if clean_streams:
            want_set = set(clean_streams)
            for cand in candidates:
                if (cand["track"], cand["channel"]) in want_set:
                    chosen = cand
                    break
        elif clean_channels:
            want_c = set(clean_channels)
            for cand in candidates:
                if cand["channel"] in want_c:
                    chosen = cand
                    break
        elif explicit_single:
            for cand in candidates:
                if (preferred_track is None or cand["track"] == preferred_track) and (
                    preferred_channel is None or cand["channel"] == preferred_channel
                ):
                    chosen = cand
                    break

        if chosen is None and candidates:
            chosen = candidates[0]

    verdict = "NO_MELODY"
    if not disable_melody and chosen is not None:
        is_disqualified = chosen["name_neg"] or chosen["program"] in _BASS_GM_PROGRAMS
        if not is_disqualified:
            if has_lyrics:
                if chosen["mono"] >= 0.80 and chosen["lyric_recall"] >= 0.45 and (
                    chosen["lyric_sync"] >= 0.45
                    or (chosen["lyric_recall"] >= 0.58 and chosen["score"] >= 58.0)
                    or (chosen["name_pos"] and chosen["score"] >= 55.0)
                ):
                    verdict = "MELODY"
                elif (
                    chosen["mono"] >= 0.76
                    and chosen["lyric_recall"] >= 0.38
                    and chosen["lyric_sync"] >= 0.32
                    and chosen["score"] >= 42.0
                ):
                    verdict = "POSSIBLE"
            else:
                vocal_ok = (
                    chosen["in_vocal_range"] >= 0.80
                    and 50 <= chosen["med_pitch"] <= 81
                    and chosen["span_ratio"] >= 0.42
                )
                if vocal_ok and chosen["mono"] >= 0.88 and (
                    (chosen["name_pos"] and chosen["score"] >= 55.0)
                    or (
                        not chosen["name_soft_neg"]
                        and chosen["score"] >= 62.0
                        and chosen["note_count"] >= 60
                    )
                ):
                    verdict = "MELODY"
                elif (
                    vocal_ok
                    and chosen["mono"] >= 0.84
                    and not chosen["name_soft_neg"]
                    and chosen["score"] >= 50.0
                    and chosen["note_count"] >= 45
                ):
                    verdict = "POSSIBLE"

    has_valid_melody = (
        not disable_melody
        and chosen is not None
        and (verdict in ("MELODY", "POSSIBLE") or explicit_override)
    )

    melody_notes: list[dict[str, Any]] = []
    melody_layers: list[dict[str, Any]] = []
    melody_channels: list[int] = []
    melody_tracks: list[int] = []

    if has_valid_melody and chosen is not None:
        melody_layers, complementary_cands = _detect_melody_layers(
            chosen,
            candidates,
            lyric_ticks,
            sync_tol,
            double_tol,
            has_lyrics=has_lyrics,
            explicit_single=explicit_single,
            preferred_streams=clean_streams,
            preferred_channels=clean_channels,
        )
        seen_ch: set[int] = set()
        seen_tr: set[int] = set()
        for layer in melody_layers:
            if layer["channel"] not in seen_ch:
                seen_ch.add(layer["channel"])
                melody_channels.append(layer["channel"])
            if layer["track"] not in seen_tr:
                seen_tr.add(layer["track"])
                melody_tracks.append(layer["track"])

        primary_notes = _raw_notes_to_ms_list(chosen["_raw_notes"], _tick_to_ms, part=0)
        extra_lists = [
            _raw_notes_to_ms_list(comp["_raw_notes"], _tick_to_ms, part=1)
            for comp in complementary_cands
        ]
        melody_notes = _merge_complementary_notes(primary_notes, extra_lists)

    lyric_lines = _reconstruct_lyric_lines(raw_lyric_events, _tick_to_ms, melody_notes)
    lyric_blob = build_normalized_lyric_blob(lyric_lines)

    kar_artist, kar_title, kar_pairs = parse_kar_header_lines(
        kar_titles,
        lyric_blob=lyric_blob,
        parent_hint=parent_hint,
        known_artists=known_artists,
    )
    fn_pairs = extract_filename_pair_candidates(
        filename,
        parent_hint,
        lyric_blob=lyric_blob,
        known_artists=known_artists,
    )
    fn_artist, fn_title = infer_names_from_filename(
        filename,
        parent_hint=parent_hint,
        lyric_blob=lyric_blob,
        known_artists=known_artists,
    )

    videoke_meta = parse_videoke_metadata(
        markers,
        track_names,
        filename=filename,
        fn_artist=fn_artist,
        fn_title=fn_title,
    )
    vk_title = videoke_meta["title"]
    vk_artist = videoke_meta["artist"]
    vk_structured = bool(videoke_meta["structured"])
    karaoke_code = videoke_meta["karaoke_code"]
    karaoke_source = videoke_meta["karaoke_source"]

    pair_candidates: list[tuple[str, str]] = []
    seen_pairs: set[tuple[str, str]] = set()
    vk_pairs = [(vk_artist, vk_title)] if vk_title else []
    for a, t in (*vk_pairs, *kar_pairs, *fn_pairs):
        key = (a.casefold(), t.casefold())
        if t and key not in seen_pairs:
            seen_pairs.add(key)
            pair_candidates.append((a, t))

    raw_title = (
        vk_title
        or kar_title
        or fn_title
        or clean_midi_display_name(strip_double_midi_ext(filename))
        or Path(filename).stem
    )
    raw_artist = vk_artist or kar_artist or fn_artist or "Unknown Artist"

    structured_meta = bool(vk_structured or (karaoke_code and fn_artist and fn_title and not kar_title))

    if (
        not structured_meta
        and raw_artist
        and raw_title
        and raw_artist.casefold() != "unknown artist"
    ):
        raw_artist, raw_title = orient_artist_title_pair(
            raw_artist,
            raw_title,
            lyric_blob=lyric_blob,
            parent_hint=parent_hint,
            known_artists=known_artists,
            prior_bias=0.6,
        )

    semantics = analyze_midi_semantics(
        markers,
        track_names,
        filename=filename,
        raw_artist=raw_artist,
        raw_title=raw_title,
        lyric_lines=lyric_lines,
        lyric_blob=lyric_blob,
        smf_key_sig=smf_key_sig,
    )

    _HIDDEN_CAND_KEYS = {
        "name_neg",
        "name_soft_neg",
        "in_vocal_range",
        "med_pitch",
        "note_prec",
        "span_ratio",
    }
    combined_public = list(candidates[:15]) + percussion_candidates[:1]
    public_candidates = [
        {k: v for k, v in c.items() if not k.startswith("_") and k not in _HIDDEN_CAND_KEYS}
        for c in combined_public
    ]

    return {
        "verdict": verdict,
        "smf_format": smf_fmt,
        "duration_ms": duration_ms,
        "duration_seconds": round(duration_ms / 1000.0, 3),
        "bpm": primary_bpm,
        "lyric_kind": lyric_kind,
        "lyric_count": len(lyric_ticks),
        "lyric_lines": lyric_lines,
        "lyric_blob": lyric_blob,
        "kar_title": kar_title,
        "kar_artist": kar_artist,
        "raw_title": raw_title,
        "raw_artist": raw_artist,
        "structured_meta": structured_meta,
        "karaoke_code": karaoke_code or None,
        "karaoke_source": karaoke_source or None,
        "language": semantics["language"],
        "detected_key": semantics["detected_key"],
        "detected_key_mode": semantics["detected_key_mode"],
        "detected_vocal_gender": semantics["detected_vocal_gender"],
        "detected_genre": semantics["detected_genre"],
        "pair_candidates": pair_candidates,
        "kar_lang": kar_lang,
        "melody_disabled": bool(disable_melody),
        "melody_track": chosen["track"] if (has_valid_melody and chosen is not None) else None,
        "melody_channel": chosen["channel"] if (has_valid_melody and chosen is not None) else None,
        "melody_tracks": melody_tracks,
        "melody_channels": melody_channels,
        "melody_layers": melody_layers,
        "melody_track_name": chosen["track_name"] if (has_valid_melody and chosen is not None) else "",
        "melody_score": chosen["score"] if (has_valid_melody and chosen is not None) else 0.0,
        "melody_mono": chosen["mono"] if (has_valid_melody and chosen is not None) else 0.0,
        "melody_lyric_sync": chosen["lyric_sync"] if (has_valid_melody and chosen is not None) else 0.0,
        "candidates": public_candidates,
        "notes": melody_notes,
    }


def generate_ttml_from_midi_lyrics(
    lyric_lines: list[dict[str, Any]],
    duration_ms: int,
    *,
    lang: str = "en",
    strip_syllable_hyphens: bool = True,
) -> Optional[str]:
    if not lyric_lines:
        return None

    ordered_lines = sorted(lyric_lines, key=lambda ln: int(ln["start_ms"]))
    agents_used = {
        str(ln["agent"])
        for ln in ordered_lines
        if ln.get("agent") in ("v1", "v2", "v3", "v1000")
    }
    has_duet = any(a in agents_used for a in ("v2", "v3", "v1000"))

    prepared: list[tuple[list[dict[str, Any]], str]] = []
    for line in ordered_lines:
        tokens = _enforce_monotonic_line_tokens(line.get("tokens") or [])
        if not tokens:
            continue
        agent = str(line.get("agent") or ("v1" if has_duet else ""))
        if prepared and (not has_duet or prepared[-1][1] == agent):
            prev_tokens = prepared[-1][0]
            next_start = tokens[0]["start_ms"]
            if prev_tokens[-1]["end_ms"] > next_start > prev_tokens[-1]["start_ms"] + 25:
                prev_tokens[-1]["end_ms"] = next_start
        prepared.append((tokens, agent))

    if not prepared:
        return None

    total_dur = format_ttml_time(max(duration_ms, prepared[-1][0][-1]["end_ms"]))
    body_start = format_ttml_time(prepared[0][0][0]["start_ms"])
    body_end = format_ttml_time(prepared[-1][0][-1]["end_ms"])

    parts: list[str] = [
        '<?xml version="1.0" encoding="utf-8"?>',
        (
            '<tt xmlns="http://www.w3.org/ns/ttml" '
            'xmlns:ttm="http://www.w3.org/ns/ttml#metadata" '
            'xmlns:itunes="http://music.apple.com/lyric-ttml-internal" '
            f'itunes:timing="Word" xml:lang="{xml_escape(lang or "en")}">'
        ),
    ]

    if has_duet:
        parts.extend([
            "  <head>",
            "    <metadata>",
            '      <ttm:agent type="person" xml:id="v1"/>',
            '      <ttm:agent type="person" xml:id="v2"/>',
        ])
        if "v3" in agents_used:
            parts.append('      <ttm:agent type="person" xml:id="v3"/>')
        if "v1000" in agents_used:
            parts.append('      <ttm:agent type="other" xml:id="v1000"/>')
        parts.extend([
            "    </metadata>",
            "  </head>",
        ])

    parts.extend([
        f'  <body dur="{total_dur}">',
        f'    <div begin="{body_start}" end="{body_end}">',
    ])

    for idx, (tokens, agent) in enumerate(prepared, 1):
        p_begin_ms = tokens[0]["start_ms"]
        p_end_ms = max(p_begin_ms + 60, tokens[-1]["end_ms"])
        p_begin = format_ttml_time(p_begin_ms)
        p_end = format_ttml_time(p_end_ms)

        spans: list[str] = []
        for t_idx, tok in enumerate(tokens):
            raw = str(tok["text"])
            lead_sp = " " if raw.startswith(" ") else ""
            trail_sp = " " if raw.endswith(" ") else ""
            core = raw.strip()
            if not core:
                continue
            next_tok = str(tokens[t_idx + 1]["text"]) if t_idx + 1 < len(tokens) else ""
            if (
                strip_syllable_hyphens
                and len(core) > 1
                and core.endswith("-")
                and not trail_sp
                and next_tok
                and not next_tok.startswith(" ")
            ):
                core = core[:-1]
            sb = format_ttml_time(tok["start_ms"])
            se = format_ttml_time(max(tok["start_ms"] + 25, tok["end_ms"]))
            spans.append(f'{lead_sp}<span begin="{sb}" end="{se}">{xml_escape(core)}</span>{trail_sp}')
        if not spans:
            continue
        joined = "".join(spans).strip()
        agent_attr = f' ttm:agent="{xml_escape(agent)}"' if has_duet and agent else ""
        parts.append(f'      <p begin="{p_begin}" end="{p_end}"{agent_attr} itunes:key="L{idx}">{joined}</p>')

    parts.extend([
        "    </div>",
        "  </body>",
        "</tt>",
    ])
    return "\n".join(parts) + "\n"


def build_melody_guide_from_notes(
    notes: list[dict[str, Any]],
    *,
    source: str,
    engine: str,
    source_stem: str,
    bpm: Optional[float] = None,
    musical_key: Optional[str] = None,
    duration_ms: int = 0,
    midi_channel: Optional[int] = None,
    midi_track: Optional[int] = None,
    midi_channels: Optional[list[int]] = None,
    alignment: Optional[dict[str, Any]] = None,
) -> dict[str, Any]:
    ordered = sorted(notes, key=lambda n: (n["start_ms"], -n["midi"]))
    notes_out: list[dict[str, Any]] = []
    phrases: list[list[int]] = []

    for item in ordered:
        s_ms = max(0, int(round(item["start_ms"])))
        e_ms = max(s_ms + 30, int(round(item["end_ms"])))
        if notes_out and notes_out[-1]["end_ms"] > s_ms:
            notes_out[-1]["end_ms"] = max(notes_out[-1]["start_ms"] + 25, s_ms)
        midi_num = max(24, min(108, int(round(float(item["midi"])))))
        vel = round(max(0.22, min(1.0, float(item.get("velocity", 0.8)))), 2)
        num_steps = max(2, int(round((e_ms - s_ms) / CURVE_HOP_MS)) + 1)
        expr_val = int(round(vel * 100))

        legato = False
        if notes_out:
            gap = s_ms - notes_out[-1]["end_ms"]
            if -15 <= gap <= LEGATO_MAX_GAP_MS and abs(midi_num - notes_out[-1]["midi"]) <= 7:
                legato = True

        notes_out.append({
            "start_ms": s_ms,
            "end_ms": e_ms,
            "midi": midi_num,
            "midi_exact": float(midi_num),
            "velocity": vel,
            "stability": 1.0,
            "part": int(item.get("part", 0)),
            "role": int(item.get("role", 0)),
            "legato": legato,
            "pitch_cents": [0] * num_steps,
            "expr": [expr_val] * num_steps,
        })
        if not phrases or (s_ms - phrases[-1][1]) > PHRASE_GAP_MS:
            phrases.append([s_ms, e_ms, 0])
        else:
            phrases[-1][1] = max(phrases[-1][1], e_ms)

    final_dur = max(duration_ms, notes_out[-1]["end_ms"] if notes_out else 0)
    payload: dict[str, Any] = {
        "schema_version": MELODY_SCHEMA_VERSION,
        "source": source,
        "engine": engine,
        "source_stem": source_stem,
        "analysis_source": source,
        "hop_ms": CURVE_HOP_MS,
        "pitch_bend_range": PITCH_BEND_RANGE_SEMITONES,
        "tuning_cents_offset": 0.0,
        "bpm": round(float(bpm), 2) if isinstance(bpm, (int, float)) and bpm > 0 else None,
        "musical_key": musical_key,
        "duration_ms": final_dur,
        "phrases": phrases,
        "notes": notes_out,
    }
    if midi_channel is not None:
        payload["midi_channel"] = midi_channel
    if midi_track is not None:
        payload["midi_track"] = midi_track
    if midi_channels:
        payload["midi_channels"] = list(midi_channels)
    if alignment is not None:
        payload["alignment"] = alignment
    return payload


def summarize_midi_vocal_range(notes: list[dict[str, Any]]) -> Optional[dict[str, Any]]:
    if len(notes) < 8:
        return None
    hz_samples: list[float] = []
    for n in notes:
        midi_val = float(n["midi"])
        hz = 440.0 * (2.0 ** ((midi_val - 69.0) / 12.0))
        reps = max(1, min(40, int(round((n["end_ms"] - n["start_ms"]) / 50.0))))
        hz_samples.extend([hz] * reps)
    if len(hz_samples) < MIN_VOICED_FRAMES:
        return None
    return summarize_pitches(np.asarray(hz_samples, dtype=np.float32), MIN_VOICED_FRAMES)