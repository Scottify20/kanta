"""Unified lyrics fusion: bidirectional uncensoring, single-sweeper line reflow, duet preservation & line->word upgrade."""
from __future__ import annotations

from collections import Counter
from difflib import SequenceMatcher
from pathlib import Path
import re
from typing import Any, Optional
import xml.etree.ElementTree as ET

import numpy as np

from app.services.lyrics.service import classify_lyrics_file, get_lyrics_offset_ms
from app.services.midi.align import _match_lyric_anchors, inverse_warp_studio_ttml
from app.services.midi.metadata import format_ttml_time, norm_words, parse_ttml_clock
from app.services.midi.parser import generate_ttml_from_midi_lyrics

_LRC_TIME_RE = re.compile(r"\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]")
_CENSORED_MASK_RE = re.compile(
    r"^(?:[\*#_\-]{2,}|[A-Za-z]{1,3}[\*#_]{1,}[A-Za-z0-9\*#_]*|[A-Za-z]{1,2}-{2,}[A-Za-z-]*)$"
)
_WORD_PARTS_RE = re.compile(r"^([^A-Za-z0-9\*#_-]*)(.*?)([^A-Za-z0-9\*#_-]*)$")
_PROFANITY_HINT_WORDS = frozenset({
    "fuck", "fucked", "fucker", "fuckers", "fuckin", "fucking", "motherfucker", "motherfucking",
    "shit", "shitty", "shitting", "bullshit", "bitch", "bitches", "bitching",
    "ass", "asses", "asshole", "assholes", "damn", "damned", "goddamn",
    "hell", "dick", "dicks", "cock", "cocks", "pussy", "cunt", "whore", "slut",
    "bastard", "nigga", "niggas", "nigger", "piss", "pissed", "crap", "hoe", "hoes",
    "tits", "titties", "weed", "cocaine", "drugs", "sex", "sexy", "kill", "gun",
})


def is_censored_token(token: str) -> bool:
    """Return True if a token contains profanity masking characters like f***, s**t, b****, ****, or f---."""
    core = _strip_edge_punct(token)[1]
    if not core:
        return False
    if "*" in core or "#" in core:
        return bool(_CENSORED_MASK_RE.match(core))
    if "--" in core and re.search(r"[A-Za-z]", core):
        return bool(_CENSORED_MASK_RE.match(core))
    return False


def _strip_edge_punct(token: str) -> tuple[str, str, str]:
    m = _WORD_PARTS_RE.match(token or "")
    if not m:
        return "", token or "", ""
    return m.group(1), m.group(2), m.group(3)


def _match_case(template: str, clean: str) -> str:
    letters = [ch for ch in template if ch.isalpha()]
    if not letters:
        return clean
    if len(letters) >= 2 and all(ch.isupper() for ch in letters):
        return clean.upper()
    if letters[0].isupper():
        return clean[0].upper() + clean[1:].lower() if len(clean) > 1 else clean.upper()
    return clean.lower()


def _censored_matches_clean(censored: str, clean: str) -> bool:
    if not is_censored_token(censored) or is_censored_token(clean):
        return False
    _, c_core, _ = _strip_edge_punct(censored)
    _, r_core, _ = _strip_edge_punct(clean)
    r_low = re.sub(r"[^a-z0-9]", "", r_core.lower())
    if len(r_low) < 2:
        return False

    c_low = c_core.lower()
    if not any(ch.isalpha() for ch in c_low):
        return r_low in _PROFANITY_HINT_WORDS or abs(len(r_low) - len(c_low)) <= 3

    pattern_parts: list[str] = ["^"]
    i = 0
    while i < len(c_low):
        ch = c_low[i]
        if ch in ("*", "#", "-", "_"):
            while i < len(c_low) and c_low[i] in ("*", "#", "-", "_"):
                i += 1
            pattern_parts.append("[a-z0-9]+")
        elif ch.isalnum():
            pattern_parts.append(re.escape(ch))
            i += 1
        else:
            i += 1
    pattern_parts.append("$")
    if re.match("".join(pattern_parts), r_low):
        return True

    first_alpha = next((ch for ch in c_low if ch.isalpha()), "")
    if first_alpha and r_low.startswith(first_alpha) and r_low in _PROFANITY_HINT_WORDS:
        return True
    return False


def uncensor_token_from(target_token: str, reference_token: str) -> str:
    if not _censored_matches_clean(target_token, reference_token):
        return target_token
    lead, core, trail = _strip_edge_punct(target_token)
    _, ref_core, _ = _strip_edge_punct(reference_token)
    if not ref_core:
        return target_token
    restored = _match_case(core, ref_core)
    return f"{lead}{restored}{trail}"


def _token_norm_key(text: str) -> str:
    if is_censored_token(text):
        _, core, _ = _strip_edge_punct(text)
        first = next((ch.lower() for ch in core if ch.isalpha()), "*")
        return f"__censored_{first}__"
    return norm_words(text).replace(" ", "")


def _flatten_midi_words(midi_lines: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """
    Merge syllable-level MIDI tokens into word units with duet agent metadata,
    sorted monotonically and deduplicated across overlapping karaoke lines.
    """
    words: list[dict[str, Any]] = []
    for line in sorted(midi_lines, key=lambda ln: int(ln["start_ms"])):
        line_agent = line.get("agent")
        raw_tokens = line.get("tokens") or []
        if not raw_tokens:
            text = str(line.get("text") or "").strip()
            if not text:
                continue
            parts = text.split()
            span = max(80, int(line["end_ms"]) - int(line["start_ms"]))
            step = span / max(1, len(parts))
            for idx, part in enumerate(parts):
                s_ms = int(round(line["start_ms"] + idx * step))
                e_ms = int(round(line["start_ms"] + (idx + 1) * step))
                words.append({
                    "text": part,
                    "norm": _token_norm_key(part),
                    "start_ms": s_ms,
                    "end_ms": max(s_ms + 40, e_ms),
                    "agent": line_agent,
                    "syllables": [{"start_ms": s_ms, "end_ms": max(s_ms + 40, e_ms), "text": part}],
                })
            continue

        cur_syls: list[dict[str, Any]] = []

        def _flush_word() -> None:
            if not cur_syls:
                return
            joined = "".join(str(s["text"]) for s in cur_syls).strip()
            if joined:
                cleaned_syls = [dict(s) for s in cur_syls]
                cleaned_syls[0]["text"] = str(cleaned_syls[0]["text"]).lstrip()
                cleaned_syls[-1]["text"] = str(cleaned_syls[-1]["text"]).rstrip()
                cleaned_syls = [s for s in cleaned_syls if str(s["text"])]
                if cleaned_syls:
                    words.append({
                        "text": joined,
                        "norm": _token_norm_key(joined),
                        "start_ms": int(cleaned_syls[0]["start_ms"]),
                        "end_ms": max(int(s["end_ms"]) for s in cleaned_syls),
                        "agent": line_agent,
                        "syllables": cleaned_syls,
                    })
            cur_syls.clear()

        for tok in raw_tokens:
            raw = str(tok.get("text") or "")
            if not raw:
                continue
            lead_space = raw[0].isspace()
            trail_space = raw[-1].isspace()
            core = raw.strip()
            if not core:
                _flush_word()
                continue
            if lead_space and cur_syls:
                _flush_word()

            parts = core.split()
            if len(parts) == 1:
                cur_syls.append({
                    "start_ms": int(tok["start_ms"]),
                    "end_ms": max(int(tok["start_ms"]) + 30, int(tok["end_ms"])),
                    "text": parts[0],
                })
                if trail_space:
                    _flush_word()
            else:
                _flush_word()
                s_base = int(tok["start_ms"])
                e_base = max(s_base + 40, int(tok["end_ms"]))
                step = (e_base - s_base) / len(parts)
                for pi, part in enumerate(parts):
                    ps = int(round(s_base + pi * step))
                    pe = max(ps + 30, int(round(s_base + (pi + 1) * step)))
                    cur_syls.append({"start_ms": ps, "end_ms": pe, "text": part})
                    if pi < len(parts) - 1 or trail_space:
                        _flush_word()
        _flush_word()

    # Sort stably by start_ms and drop exact duplicate echo words from overlapping MIDI lines.
    words.sort(key=lambda w: int(w["start_ms"]))
    deduped: list[dict[str, Any]] = []
    for w in words:
        if deduped and abs(w["start_ms"] - deduped[-1]["start_ms"]) <= 120 and w["norm"] == deduped[-1]["norm"]:
            continue
        deduped.append(w)
    return deduped


def _parse_fetched_lyrics_lines(path: Path, offset_ms: int = 0) -> tuple[list[dict[str, Any]], str]:
    if not path.is_file():
        return [], "none"
    level = classify_lyrics_file(path)
    if level == "none":
        return [], "none"

    suffix = path.suffix.lower()
    raw = path.read_text(encoding="utf-8-sig", errors="replace")

    if suffix == ".ttml":
        try:
            root = ET.fromstring(raw)
        except ET.ParseError:
            return [], "none"
        lines: list[dict[str, Any]] = []
        for elem in root.iter():
            if elem.tag.rsplit("}", 1)[-1].lower() != "p":
                continue
            attrs = {k.rsplit("}", 1)[-1].lower(): v for k, v in elem.attrib.items()}
            role = attrs.get("role", "").lower()
            if role in {"x-roman", "x-translation", "x-translit"}:
                continue
            b_s = parse_ttml_clock(attrs.get("begin", ""))
            e_s = parse_ttml_clock(attrs.get("end", ""))
            chunks: list[str] = []
            if elem.text:
                chunks.append(elem.text)
            for child in elem:
                c_role = next((v for k, v in child.attrib.items() if k.rsplit("}", 1)[-1].lower() == "role"), "")
                if c_role in {"x-bg", "x-roman", "x-translation", "x-translit"}:
                    if child.tail:
                        chunks.append(child.tail)
                    continue
                chunks.append("".join(child.itertext()))
                if child.tail:
                    chunks.append(child.tail)
            text = re.sub(r"\s+", " ", "".join(chunks)).strip()
            if not text or b_s is None:
                continue
            start_ms = max(0, int(round(b_s * 1000.0)) + offset_ms)
            end_ms = max(
                start_ms + 120,
                int(round((e_s if e_s is not None else b_s + 2.5) * 1000.0)) + offset_ms,
            )
            lines.append({
                "start_ms": start_ms,
                "end_ms": end_ms,
                "text": text,
                "words": text.split(),
                "agent": attrs.get("agent") or None,
            })
        lines.sort(key=lambda ln: ln["start_ms"])
        return lines, level

    if suffix == ".lrc":
        lrc_lines: list[dict[str, Any]] = []
        for raw_line in raw.splitlines():
            matches = list(_LRC_TIME_RE.finditer(raw_line))
            if not matches:
                continue
            body = _LRC_TIME_RE.sub("", raw_line)
            body = re.sub(r"<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>", "", body)
            body = re.sub(r"\s+", " ", body).strip()
            if not body:
                continue
            for m in matches:
                mins = int(m.group(1))
                secs = int(m.group(2))
                frac = m.group(3) or "0"
                frac_ms = int(frac.ljust(3, "0")[:3])
                start_ms = max(0, (mins * 60 + secs) * 1000 + frac_ms + offset_ms)
                lrc_lines.append({
                    "start_ms": start_ms,
                    "end_ms": start_ms + 3000,
                    "text": body,
                    "words": body.split(),
                    "agent": None,
                })
        lrc_lines.sort(key=lambda ln: ln["start_ms"])
        for i in range(len(lrc_lines) - 1):
            lrc_lines[i]["end_ms"] = max(
                lrc_lines[i]["start_ms"] + 250,
                min(lrc_lines[i]["start_ms"] + 8000, lrc_lines[i + 1]["start_ms"]),
            )
        return lrc_lines, "line"

    return [], "none"


def _align_word_sequences(
    fetched_words: list[str],
    midi_words: list[dict[str, Any]],
) -> tuple[dict[int, int], float]:
    if not fetched_words or not midi_words:
        return {}, 0.0

    f_keys = [_token_norm_key(w) for w in fetched_words]
    m_keys = [str(w["norm"]) for w in midi_words]

    sm = SequenceMatcher(None, f_keys, m_keys, autojunk=False)
    mapping: dict[int, int] = {}

    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            for k in range(i2 - i1):
                mapping[i1 + k] = j1 + k
        elif tag == "replace":
            span = min(i2 - i1, j2 - j1)
            for k in range(span):
                fi = i1 + k
                mj = j1 + k
                fw = fetched_words[fi]
                mw = str(midi_words[mj]["text"])
                if (
                    _censored_matches_clean(fw, mw)
                    or _censored_matches_clean(mw, fw)
                    or SequenceMatcher(None, f_keys[fi], m_keys[mj]).ratio() >= 0.68
                ):
                    mapping[fi] = mj

    coverage = len(mapping) / max(1, len(fetched_words))
    return mapping, coverage


def _warp_ms(
    t_ms: float,
    anchors: list[tuple[float, float]],
    tempo_ratio: float,
    offset_ms: float,
) -> int:
    safe_ratio = tempo_ratio if 0.5 <= tempo_ratio <= 2.0 else 1.0
    if len(anchors) >= 2:
        xs = [a[0] for a in anchors]
        ys = [a[1] for a in anchors]
        if t_ms <= xs[0]:
            return max(0, int(round(ys[0] + (t_ms - xs[0]) * safe_ratio)))
        if t_ms >= xs[-1]:
            return max(0, int(round(ys[-1] + (t_ms - xs[-1]) * safe_ratio)))
        return max(0, int(round(float(np.interp(t_ms, xs, ys)))))
    return max(0, int(round(t_ms * safe_ratio + offset_ms)))


def _slice_studio_word_across_syllables(
    studio_word: str,
    midi_syls: list[dict[str, Any]],
    map_time_fn,
) -> list[dict[str, Any]]:
    """
    Preserve exact studio word casing/letters/punctuation while keeping MIDI syllable timings.
    Produces flush, non-overlapping spans so multi-syllable words sweep as one continuous stroke.
    """
    if len(midi_syls) <= 1 or len(studio_word) < len(midi_syls):
        s_ms = map_time_fn(float(midi_syls[0]["start_ms"]))
        e_ms = max(s_ms + 35, map_time_fn(float(max(s["end_ms"] for s in midi_syls))))
        return [{"start_ms": s_ms, "end_ms": e_ms, "text": studio_word + " "}]

    weights = [max(1, len(re.sub(r"[\s\-]+", "", str(s.get("text") or "")))) for s in midi_syls]
    total_w = sum(weights)
    n_chars = len(studio_word)

    cuts = [0]
    acc_w = 0
    for idx in range(len(midi_syls) - 1):
        acc_w += weights[idx]
        ideal = round((acc_w / total_w) * n_chars)
        min_pos = cuts[-1] + 1
        max_pos = n_chars - (len(midi_syls) - 1 - idx)
        cuts.append(max(min_pos, min(max_pos, ideal)))
    cuts.append(n_chars)

    tokens: list[dict[str, Any]] = []
    for i, syl in enumerate(midi_syls):
        chunk = studio_word[cuts[i] : cuts[i + 1]]
        if not chunk:
            continue
        s_ms = map_time_fn(float(syl["start_ms"]))
        e_ms = max(s_ms + 30, map_time_fn(float(syl["end_ms"])))
        if tokens:
            prev_end = tokens[-1]["end_ms"]
            if s_ms < prev_end:
                if s_ms - tokens[-1]["start_ms"] >= 25:
                    tokens[-1]["end_ms"] = s_ms
                else:
                    s_ms = prev_end
            else:
                # Keep intra-word syllable spans flush so the sweep never stalls mid-word.
                tokens[-1]["end_ms"] = s_ms
            e_ms = max(s_ms + 30, e_ms)
        if i == len(midi_syls) - 1:
            chunk = chunk + " "
        tokens.append({"start_ms": s_ms, "end_ms": e_ms, "text": chunk})

    if not tokens:
        s_ms = map_time_fn(float(midi_syls[0]["start_ms"]))
        e_ms = max(s_ms + 35, map_time_fn(float(midi_syls[-1]["end_ms"])))
        return [{"start_ms": s_ms, "end_ms": e_ms, "text": studio_word + " "}]
    return tokens


def _enforce_single_sweeper_line(tokens: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """
    Guarantee every token in a joined line is strictly sequential and non-overlapping
    (`tok[i].start_ms < tok[i].end_ms <= tok[i+1].start_ms`), eliminating double sweepers.
    """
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
            e_ms = max(s_ms + 30, e_ms)
        out.append({**raw, "start_ms": s_ms, "end_ms": e_ms})
    return out


def uncensor_ttml_xml_with_midi(
    ttml_xml: str,
    midi_lines: list[dict[str, Any]],
) -> tuple[str, int]:
    if not ttml_xml or not midi_lines:
        return ttml_xml, 0
    if not any(ch in ttml_xml for ch in ("*", "#", "--")):
        return ttml_xml, 0

    midi_words = _flatten_midi_words(midi_lines)
    if not midi_words:
        return ttml_xml, 0

    span_re = re.compile(r"(<(?:[a-zA-Z_][\w.-]*:)?span\b[^>]*>)([^<>]+)(</(?:[a-zA-Z_][\w.-]*:)?span>)")
    matches = list(span_re.finditer(ttml_xml))
    if not matches:
        return ttml_xml, 0

    word_slots: list[tuple[int, int, str]] = []
    for m in matches:
        inner = m.group(2)
        base = m.start(2)
        for wm in re.finditer(r"\S+", inner):
            word_slots.append((base + wm.start(), base + wm.end(), wm.group(0)))

    if not any(is_censored_token(w) for _, _, w in word_slots):
        return ttml_xml, 0

    fetched_words = [w for _, _, w in word_slots]
    mapping, coverage = _align_word_sequences(fetched_words, midi_words)
    if coverage < 0.35:
        return ttml_xml, 0

    replacements: list[tuple[int, int, str]] = []
    for f_idx, m_idx in mapping.items():
        start, end, orig = word_slots[f_idx]
        if not is_censored_token(orig):
            continue
        clean_ref = str(midi_words[m_idx]["text"])
        fixed = uncensor_token_from(orig, clean_ref)
        if fixed != orig:
            replacements.append((start, end, fixed))

    if not replacements:
        return ttml_xml, 0

    out_parts: list[str] = []
    cursor = 0
    for start, end, fixed in sorted(replacements, key=lambda r: r[0]):
        out_parts.append(ttml_xml[cursor:start])
        out_parts.append(fixed)
        cursor = end
    out_parts.append(ttml_xml[cursor:])
    return "".join(out_parts), len(replacements)


def build_reflowed_ttml_from_midi(
    fetched_lines: list[dict[str, Any]],
    midi_lines: list[dict[str, Any]],
    *,
    duration_ms: int,
    lang: str = "en",
    warp_anchors: Optional[list[tuple[float, float]]] = None,
    tempo_ratio: float = 1.0,
    offset_ms: float = 0.0,
    apply_warp: bool = False,
) -> Optional[str]:
    """
    Keep natural line breaks, exact casing/punctuation, and duet speakers from `fetched_lines`,
    transferring non-overlapping word/syllable timings from `midi_lines` (optionally warped to audio).
    """
    midi_words = _flatten_midi_words(midi_lines)
    if len(fetched_lines) < 2 or len(midi_words) < 6:
        return None

    flat_fetched: list[str] = []
    line_word_slices: list[tuple[int, int, dict[str, Any]]] = []
    for ln in fetched_lines:
        words = list(ln.get("words") or str(ln.get("text") or "").split())
        if not words:
            continue
        start_i = len(flat_fetched)
        flat_fetched.extend(words)
        line_word_slices.append((start_i, len(flat_fetched), ln))

    if len(flat_fetched) < 6:
        return None

    mapping, coverage = _align_word_sequences(flat_fetched, midi_words)
    if coverage < 0.48:
        return None

    def _map_time(ms: float) -> int:
        if not apply_warp:
            return max(0, int(round(ms)))
        return _warp_ms(ms, warp_anchors or [], tempo_ratio, offset_ms)

    n_words = len(flat_fetched)
    resolved: list[Optional[dict[str, Any]]] = [None] * n_words

    for f_idx, m_idx in mapping.items():
        fw = flat_fetched[f_idx]
        mw = midi_words[m_idx]
        mw_text = str(mw["text"])
        final_text = uncensor_token_from(fw, mw_text) if is_censored_token(fw) else fw

        syls = mw.get("syllables") or []
        if len(syls) > 1 and norm_words(final_text) == norm_words(mw_text):
            tok_list = _slice_studio_word_across_syllables(final_text, syls, _map_time)
            resolved[f_idx] = {
                "start_ms": tok_list[0]["start_ms"],
                "end_ms": max(t["end_ms"] for t in tok_list),
                "agent": mw.get("agent"),
                "tokens": tok_list,
            }
        else:
            s_ms = _map_time(float(mw["start_ms"]))
            e_ms = max(s_ms + 40, _map_time(float(mw["end_ms"])))
            resolved[f_idx] = {
                "start_ms": s_ms,
                "end_ms": e_ms,
                "agent": mw.get("agent"),
                "tokens": [{"start_ms": s_ms, "end_ms": e_ms, "text": final_text + " "}],
            }

    matched_indices = [i for i, item in enumerate(resolved) if item is not None]
    if len(matched_indices) < 4:
        return None

    for idx in range(n_words):
        if resolved[idx] is not None:
            continue
        prev_i = next((m for m in reversed(matched_indices) if m < idx), None)
        next_i = next((m for m in matched_indices if m > idx), None)
        if prev_i is not None and next_i is not None:
            t0 = float(resolved[prev_i]["end_ms"])  # type: ignore[index]
            t1 = float(resolved[next_i]["start_ms"])  # type: ignore[index]
            gap_n = next_i - prev_i - 1
            pos_k = idx - prev_i - 1
            span = max(80.0 * gap_n, t1 - t0)
            step = span / max(1, gap_n)
            s_ms = int(round(t0 + pos_k * step))
            e_ms = max(s_ms + 35, int(round(t0 + (pos_k + 1) * step)))
        elif next_i is not None:
            t1 = float(resolved[next_i]["start_ms"])  # type: ignore[index]
            dist = next_i - idx
            s_ms = max(0, int(round(t1 - dist * 260)))
            e_ms = max(s_ms + 35, int(round(t1 - (dist - 1) * 260)))
        else:
            assert prev_i is not None
            t0 = float(resolved[prev_i]["end_ms"])  # type: ignore[index]
            dist = idx - prev_i
            s_ms = int(round(t0 + (dist - 1) * 260))
            e_ms = max(s_ms + 35, int(round(t0 + dist * 260)))

        word_txt = flat_fetched[idx]
        resolved[idx] = {
            "start_ms": s_ms,
            "end_ms": e_ms,
            "agent": None,
            "tokens": [{"start_ms": s_ms, "end_ms": e_ms, "text": word_txt + " "}],
        }

    out_lines: list[dict[str, Any]] = []
    for start_i, end_i, src_ln in line_word_slices:
        raw_tokens: list[dict[str, Any]] = []
        midi_agent_votes: Counter[str] = Counter()
        for wi in range(start_i, end_i):
            item = resolved[wi]
            if item is None:
                continue
            if item.get("agent"):
                midi_agent_votes[str(item["agent"])] += 1
            for tok in item["tokens"]:
                raw_tokens.append(dict(tok))
        if not raw_tokens:
            continue

        line_tokens = _enforce_single_sweeper_line(raw_tokens)
        line_tokens[-1]["text"] = str(line_tokens[-1]["text"]).rstrip()
        text = "".join(str(t["text"]) for t in line_tokens).strip()
        if not text:
            continue

        line_agent = src_ln.get("agent") or (
            midi_agent_votes.most_common(1)[0][0] if midi_agent_votes else None
        )
        out_lines.append({
            "start_ms": int(line_tokens[0]["start_ms"]),
            "end_ms": max(int(t["end_ms"]) for t in line_tokens),
            "text": text,
            "agent": line_agent,
            "tokens": line_tokens,
        })

    if len(out_lines) < 2:
        return None
    return generate_ttml_from_midi_lyrics(
        out_lines,
        duration_ms,
        lang=lang,
        strip_syllable_hyphens=False,
    )


def _shift_ttml_xml(raw_xml: str, shift_ms: int) -> str:
    if abs(shift_ms) < 20:
        return raw_xml
    tag_re = re.compile(r"<((?:[a-zA-Z_][\w.-]*:)?(?:div|p|span))\b([^>]*?)(/?)>")
    attr_re = re.compile(r'\b(begin|end)\s*=\s*(["\'])([^"\']+)\2')

    def _rewrite_tag(match: re.Match[str]) -> str:
        tag_name, attrs, self_close = match.group(1), match.group(2), match.group(3)

        def _shift_attr(am: re.Match[str]) -> str:
            sec = parse_ttml_clock(am.group(3))
            if sec is None:
                return am.group(0)
            shifted = max(0, int(round(sec * 1000.0)) + shift_ms)
            return f"{am.group(1)}={am.group(2)}{format_ttml_time(shifted)}{am.group(2)}"

        return f"<{tag_name}{attr_re.sub(_shift_attr, attrs)}{self_close}>"

    return tag_re.sub(_rewrite_tag, raw_xml)


def reconcile_hybrid_lyrics(
    song_dir: Path,
    parsed_midi: dict[str, Any],
    *,
    title_dir: str,
    anchors: list[tuple[float, float]],
    tempo_ratio: float,
    offset_ms: float,
    alignment_confidence: float,
) -> dict[str, Any]:
    """
    Fuse fetched studio lyrics and MIDI lyrics on a hybrid (audio + MIDI) song:
      - Studio word TTML + high alignment (>= 0.70): prefer uncensored inverse-warped studio TTML for MIDI mode
        so exact wording, duet speakers, and x-bg vocals stay intact; fall back to single-sweeper MIDI reflow.
      - Studio line LRC/TTML: upgrade studio lyrics to word-synced TTML using aligned MIDI timings + studio lines,
        and reflow MIDI lyrics into those natural lines for MIDI mode.
    """
    ldir = song_dir / "lyrics"
    midi_lines = parsed_midi.get("lyric_lines") or []
    midi_dur_ms = int(parsed_midi.get("duration_ms") or 0)
    lang = str(parsed_midi.get("kar_lang") or "en")

    studio_ttmls = sorted(ldir.glob("*.ttml")) if ldir.is_dir() else []
    studio_lrcs = sorted(ldir.glob("*.lrc")) if ldir.is_dir() else []
    studio_file = studio_ttmls[0] if studio_ttmls else (studio_lrcs[0] if studio_lrcs else None)
    if studio_file is None:
        return {"midi_ttml": None, "midi_lyrics_source": None, "upgraded_studio": False}

    song_offset_ms = get_lyrics_offset_ms(ldir)
    fetched_lines, studio_level = _parse_fetched_lyrics_lines(studio_file, offset_ms=song_offset_ms)
    if studio_level == "none" or not fetched_lines:
        return {"midi_ttml": None, "midi_lyrics_source": None, "upgraded_studio": False}

    upgraded_studio = False
    midi_ttml: Optional[str] = None
    midi_source: Optional[str] = None

    # 1. Studio has word-synced TTML: uncensor from MIDI, then prefer inverse-warped studio TTML when confident.
    if studio_level == "word" and studio_file.suffix.lower() == ".ttml":
        raw_xml = studio_file.read_text(encoding="utf-8-sig", errors="replace")
        uncensored_xml, fixed_cnt = uncensor_ttml_xml_with_midi(raw_xml, midi_lines)
        if fixed_cnt > 0:
            studio_file.write_text(uncensored_xml, encoding="utf-8")

        if alignment_confidence >= 0.70:
            warped_studio = inverse_warp_studio_ttml(
                studio_file,
                song_offset_ms,
                anchors=anchors,
                tempo_ratio=tempo_ratio,
                offset_ms=offset_ms,
                midi_duration_ms=midi_dur_ms,
            )
            if warped_studio:
                midi_ttml = warped_studio
                midi_source = "studio_ttml_warped"

        if midi_ttml is None and len(midi_lines) >= 4:
            reflowed = build_reflowed_ttml_from_midi(
                fetched_lines,
                midi_lines,
                duration_ms=midi_dur_ms,
                lang=lang,
                apply_warp=False,
            )
            if reflowed:
                midi_ttml = reflowed
                midi_source = "midi_reflowed_from_ttml"

        if midi_ttml is None and alignment_confidence >= 0.45:
            warped_studio = inverse_warp_studio_ttml(
                studio_file,
                song_offset_ms,
                anchors=anchors,
                tempo_ratio=tempo_ratio,
                offset_ms=offset_ms,
                midi_duration_ms=midi_dur_ms,
            )
            if warped_studio:
                midi_ttml = warped_studio
                midi_source = "studio_ttml_warped"

        return {
            "midi_ttml": midi_ttml,
            "midi_lyrics_source": midi_source,
            "upgraded_studio": upgraded_studio,
        }

    # 2. Studio only has line-synced lyrics (LRC or line-TTML): upgrade studio + reflow MIDI.
    if len(midi_lines) >= 4:
        if alignment_confidence >= 0.45:
            studio_dur_ms = max(
                midi_dur_ms,
                fetched_lines[-1]["end_ms"],
                int(round(anchors[-1][1])) if anchors else 0,
            )
            upgraded_xml = build_reflowed_ttml_from_midi(
                fetched_lines,
                midi_lines,
                duration_ms=studio_dur_ms,
                lang=lang,
                warp_anchors=anchors,
                tempo_ratio=tempo_ratio,
                offset_ms=offset_ms,
                apply_warp=True,
            )
            if upgraded_xml:
                ldir.mkdir(parents=True, exist_ok=True)
                target_ttml = ldir / f"{title_dir}.ttml"
                target_ttml.write_text(upgraded_xml, encoding="utf-8")
                for pattern in ("*.ttml", "*.lrc"):
                    for old in ldir.glob(pattern):
                        if old != target_ttml:
                            old.unlink(missing_ok=True)
                upgraded_studio = True

        reflowed_midi = build_reflowed_ttml_from_midi(
            fetched_lines,
            midi_lines,
            duration_ms=midi_dur_ms,
            lang=lang,
            apply_warp=False,
        )
        if reflowed_midi:
            midi_ttml = reflowed_midi
            midi_source = "midi_reflowed_from_lrc"

    return {
        "midi_ttml": midi_ttml,
        "midi_lyrics_source": midi_source,
        "upgraded_studio": upgraded_studio,
    }


def reconcile_midi_only_lyrics(
    song_dir: Path,
    parsed_midi: dict[str, Any],
    *,
    title_dir: str,
) -> dict[str, Any]:
    ldir = song_dir / "lyrics"
    midi_ttml_path = song_dir / "midi" / "lyrics.ttml"
    midi_lines = parsed_midi.get("lyric_lines") or []
    midi_dur_ms = int(parsed_midi.get("duration_ms") or 0)
    lang = str(parsed_midi.get("kar_lang") or "en")

    studio_ttmls = sorted(ldir.glob("*.ttml")) if ldir.is_dir() else []
    studio_lrcs = sorted(ldir.glob("*.lrc")) if ldir.is_dir() else []
    fetched_file = studio_ttmls[0] if studio_ttmls else (studio_lrcs[0] if studio_lrcs else None)
    if fetched_file is None:
        return {"updated": False, "source": "midi_kar"}

    fetched_lines, fetched_level = _parse_fetched_lyrics_lines(fetched_file, offset_ms=0)
    if fetched_level == "none" or not fetched_lines:
        return {"updated": False, "source": "midi_kar"}

    def _write_both(ttml_xml: str) -> None:
        ldir.mkdir(parents=True, exist_ok=True)
        target_ttml = ldir / f"{title_dir}.ttml"
        target_ttml.write_text(ttml_xml, encoding="utf-8")
        for pattern in ("*.ttml", "*.lrc"):
            for old in ldir.glob(pattern):
                if old != target_ttml:
                    old.unlink(missing_ok=True)
        midi_ttml_path.parent.mkdir(parents=True, exist_ok=True)
        midi_ttml_path.write_text(ttml_xml, encoding="utf-8")

    # Case 1: MIDI file has no embedded lyrics — mirror fetched lyrics directly.
    if len(midi_lines) < 4:
        if fetched_file.suffix.lower() == ".ttml":
            xml_text = fetched_file.read_text(encoding="utf-8-sig", errors="replace")
            midi_ttml_path.parent.mkdir(parents=True, exist_ok=True)
            midi_ttml_path.write_text(xml_text, encoding="utf-8")
            return {"updated": True, "source": "fetched_ttml"}
        converted_lines = [
            {
                "start_ms": ln["start_ms"],
                "end_ms": ln["end_ms"],
                "text": ln["text"],
                "agent": ln.get("agent"),
                "tokens": [{"start_ms": ln["start_ms"], "end_ms": ln["end_ms"], "text": ln["text"]}],
            }
            for ln in fetched_lines
        ]
        lrc_as_ttml = generate_ttml_from_midi_lyrics(
            converted_lines,
            max(midi_dur_ms, fetched_lines[-1]["end_ms"]),
            lang=lang,
        )
        if lrc_as_ttml:
            midi_ttml_path.parent.mkdir(parents=True, exist_ok=True)
            midi_ttml_path.write_text(lrc_as_ttml, encoding="utf-8")
            return {"updated": True, "source": "fetched_lrc"}
        return {"updated": False, "source": "none"}

    # Case 2: Fetched word-synced TTML + embedded MIDI lyrics.
    if fetched_level == "word" and fetched_file.suffix.lower() == ".ttml":
        raw_xml = fetched_file.read_text(encoding="utf-8-sig", errors="replace")
        uncensored_xml, _ = uncensor_ttml_xml_with_midi(raw_xml, midi_lines)

        anchors, conf = _match_lyric_anchors(midi_lines, fetched_lines)
        timing_reliable = False
        constant_shift_ms = 0
        if len(anchors) >= 6 and conf >= 0.55:
            m_arr = np.asarray([a[0] for a in anchors], dtype=np.float64)
            f_arr = np.asarray([a[1] for a in anchors], dtype=np.float64)
            slope, _intercept = np.polyfit(f_arr, m_arr, 1)
            deltas = m_arr - f_arr
            med_delta = float(np.median(deltas))
            mad = float(np.median(np.abs(deltas - med_delta)))
            if 0.96 <= slope <= 1.04 and mad <= 450.0 and abs(med_delta) <= 5000.0:
                timing_reliable = True
                constant_shift_ms = int(round(med_delta))

        if timing_reliable:
            final_xml = _shift_ttml_xml(uncensored_xml, constant_shift_ms)
            _write_both(final_xml)
            return {"updated": True, "source": "fetched_ttml_synced"}

        reflowed = build_reflowed_ttml_from_midi(
            fetched_lines,
            midi_lines,
            duration_ms=midi_dur_ms,
            lang=lang,
            apply_warp=False,
        )
        if reflowed:
            _write_both(reflowed)
            return {"updated": True, "source": "midi_reflowed_from_ttml"}

        fetched_file.write_text(uncensored_xml, encoding="utf-8")
        return {"updated": False, "source": "midi_kar"}

    # Case 3: Fetched line-synced LRC (or line TTML) + embedded MIDI lyrics -> single-sweeper reflow.
    reflowed = build_reflowed_ttml_from_midi(
        fetched_lines,
        midi_lines,
        duration_ms=midi_dur_ms,
        lang=lang,
        apply_warp=False,
    )
    if reflowed:
        _write_both(reflowed)
        return {"updated": True, "source": "midi_reflowed_from_lrc"}

    return {"updated": False, "source": "midi_kar"}