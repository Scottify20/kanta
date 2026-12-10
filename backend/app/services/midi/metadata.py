"""Path helpers, dirty .kar/.mid metadata normalization, videoke code/marker parsing, Artist/Title orientation & lyric shingles."""
from __future__ import annotations

from difflib import SequenceMatcher
import json
from pathlib import Path
import re
import unicodedata
from typing import Any, Mapping, Optional, Sequence

from app.services.midi.melody_guide import melody_dir
from app.services.media.tagging import AUDIO_SUFFIXES

MIDI_SUFFIXES = {".mid", ".midi", ".kar", ".rmi"}
MIDI_DIR_NAME = "midi"
MIDI_MELODY_JSON_NAME = "melody_midi.json"
MIDI_LYRICS_TTML_NAME = "lyrics.ttml"
MAX_MIDI_BYTES = 10 * 1024 * 1024  # 10 MB

_STRIP_BRACKET_RE = re.compile(r"[\(\[\{][^)\]\}]*[\)\]\}]")
_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")
_LEADING_KARAOKE_CODE_RE = re.compile(r"^\s*(\d{5,7})(?:\s+-\s+|\s*[-_.]\s*|\s+)(.+?)\s*$")
_PURE_KARAOKE_CODE_RE = re.compile(r"^\s*(\d{5,7})\s*$")
_MARKER_CODE_RE = re.compile(r"^\s*(\d{5,7})(?:\s*[-_]\s*[A-G][#b]?m?)?\s*$", re.IGNORECASE)
_LEADING_TRACKNUM_RE = re.compile(
    r"^\s*(?:[A-Za-z]{1,4}\d{3,6}(?:[-_]\d{1,3})?|\d{1,3}[\s._-]+|\d{4}[\s._]+|\d{4}\s*-\s*(?=.+\s+-\s+))"
)
_CONTRACTION_UNDERSCORE_RE = re.compile(
    r"(?<=[A-Za-z])_(?=(?:s|t|m|d|re|ve|ll)\b)",
    re.IGNORECASE,
)
_DOUBLE_MIDI_EXT_RE = re.compile(r"(?:\.(?:kar|mid|midi|rmi))+$", re.IGNORECASE)
_DECORATIVE_PREFIX_RE = re.compile(r"^[\s>*#~=_!|\\/:-]+")
_DECORATIVE_SUFFIX_RE = re.compile(r"[\s<*#~=_|\\/:-]+$")
_TRAILING_KEY_RE = re.compile(
    r"(?:\s*-\s*[A-G][#b]?(?:maj|min|mj|m|dim|aug)?\d?\b\s*-?\s*)+$",
    re.IGNORECASE,
)
_NOISE_TAG_INNER_RE = re.compile(
    r"^(?:"
    r"\d{1,4}|"
    r"v\d+(?:\.\d+)?|"
    r"kar(?:aoke)?|mid(?:i)?|gm|gs|xg|xg2|mb|wl|st\d*|lyrx|lyrics?|no\s+lyrics?|"
    r"demo|live|acoustic|reggae|instrumental|short\s+ver(?:sion)?|"
    r"piano\s+ver\.?|ver(?:sion)?\s*\d*|edit|remix|"
    r"kar\s+by\b.*|seq\b.*|turma\s+do\s+cante!?|"
    r"[a-g][#b]?(?:maj|min|mj|m|dim|aug)?\d?|"
    r"the|a|an"
    r")$",
    re.IGNORECASE,
)
_INLINE_NOISE_BRACKET_RE = re.compile(
    r"\s*[\(\[\{]\s*([^)\]\}\}]{1,40})\s*[\)\]\}]\s*"
)
_TRAILING_VERSION_WORDS_RE = re.compile(
    r"\b(?:short\s+version|piano\s+ver\.?|karaoke\s+ver(?:sion)?|no\s+lyrics)\b",
    re.IGNORECASE,
)
_VERSION_HINT_RE = re.compile(
    r"(?:\b(?:piano\s+ver|acoustic|live|remix|short\s+ver|radio\s+edit|instrumental|unplugged|duet\s+ver)\b)",
    re.IGNORECASE,
)
_THEME_FROM_RE = re.compile(r"^\s*theme\s+from\s+", re.IGNORECASE)
_AS_SUNG_BY_RE = re.compile(
    r"^(.+?)\s+(?:as\s+)?(?:sung|performed|made\s+famous|recorded)\s+by\s+(.+?)\.?\s*$",
    re.IGNORECASE,
)
_TITLE_QUOTED_ARTIST_RE = re.compile(r'^(.+?)\s+["\']([^"\']{2,64})["\']\s*$')
_LEADING_PAREN_ARTIST_RE = re.compile(r"^\s*\(([^()]{2,45})\)\s*(.+?)\s*$")
_TRAILING_PAREN_ARTIST_RE = re.compile(r"^(.+?)\s*\(\s*([^()]{2,55}?)\s*\)?\s*$")
_VIDEOKE_AT_TAG_RE = re.compile(
    r"@t([^@]+?)(?:@s([^@]+?))?(?:@m|@l|@@|@x|$)",
    re.IGNORECASE,
)
_TRACK_AT_DOLLAR_RE = re.compile(r"^@(.+?)\$\d+(.+?)\s*$")
_YX_SOURCE_RE = re.compile(r"YXMidiSrc[-:\s]+(.+?)\s*$", re.IGNORECASE)
_SECTION_MARKER_RE = re.compile(
    r"^(?:[A-Z]\d?|v\d+|intro\s*\d*|verse\s*\d*|refrain|cho(?:rus)?\s*\d*|ch\d+|"
    r"bridge|interlude|intrumental|instrumental|tag|ending|extro|outro|end|f\.?o\.?|"
    r"solo|adlib|add|coda|untitled)$",
    re.IGNORECASE,
)
_PLACEHOLDER_RE = re.compile(
    r"^<?\s*(?:song\s+)?(?:title|artist|author|singer|unknown(?:\s+artist)?|untitled|none|n/a)\s*>?$",
    re.IGNORECASE,
)
_GARBAGE_HEADER_RE = re.compile(
    r"(?:"
    r"^[a-z]:[\\/]|"
    r"\.(?:kar|mid|midi|rmi)\s*$|"
    r"\b(?:words?\s*[&+/]\s*music|lyrics?\s*[&+/]\s*music|music\s*[&+/]\s*lyrics?|"
    r"music\s*:|lyrics?\s*:|words?\s*:|written\s+by|composed\s+by|"
    r"kar(?:aoke)?\s*(?:by|:|-)|seq(?:uenc\w*)?\s*(?:by|:|-|\s+unknown)|"
    r"lyrics?\s+added\s+by|karaoke\s+(?:krew|and\s+remix)|remix\s+by|"
    r"from\s+the\s+album|versi[oó]n\s+en\s+espa[nñ]ol|"
    r"prod\.|production|copyright|all\s+rights\s+reserved|http://|https://|www\.|"
    r"vanbasco|midifile|midi\s+by|arranged\s+by|transcribed\s+by|created\s+by|"
    r"converted\s+by|synchronized\s+by|synced\s+by|file\s+by)\b|"
    r"@[\w.-]+\.[a-z]{2,}"
    r")",
    re.IGNORECASE,
)
_FEAT_SPLIT_RE = re.compile(r"\b(?:feat\.?|ft\.?|featuring|with)\b.*$", re.IGNORECASE)
_ARTIST_CUE_RE = re.compile(
    r"(?:\b(?:feat\.?|ft\.?|featuring|dj|mc|dr\.|mr\.|mrs\.|band|orchestra|quartet|quintet|"
    r"trio|brothers|sisters|boys|girls|experience|project|ensemble|choir|singers)\b|\s&\s)",
    re.IGNORECASE,
)
_TITLE_CONTRACTION_RE = re.compile(
    r"\b(?:i'm|i'll|i've|i'd|you're|you'll|you've|we're|they're|it's|that's|what's|"
    r"don't|can't|won't|ain't|didn't|doesn't|isn't|aren't|haven't|couldn't|wouldn't|shouldn't)\b",
    re.IGNORECASE,
)
_TITLE_WORD_CUES = {
    "i", "me", "my", "mine", "you", "your", "yours", "we", "us", "our",
    "love", "heart", "tonight", "forever", "never", "always", "without",
    "want", "need", "know", "feel", "come", "take", "give", "let", "make",
    "say", "tell", "hold", "stay", "leave", "remember", "dream", "kiss", "cry",
}

_KEEP_UPPER_WORDS = {
    "ABBA", "ACDC", "DJ", "TV", "USA", "UK", "OPM", "VIP", "II", "III", "IV",
    "R&B", "OK", "NYC", "LA", "REM", "ELO", "UB40", "BTS", "EXO", "INXS", "U2",
    "SZA", "INVU", "P.S.",
}
_LOWER_TITLE_WORDS = {
    "a", "an", "and", "as", "at", "by", "for", "in", "of", "on", "or", "the", "to", "vs",
}


def is_midi_filename(filename: Optional[str]) -> bool:
    return bool(filename) and Path(filename).suffix.lower() in MIDI_SUFFIXES


def midi_dir(song_dir: Path) -> Path:
    return song_dir / MIDI_DIR_NAME


def midi_melody_path(song_dir: Path) -> Path:
    return melody_dir(song_dir) / MIDI_MELODY_JSON_NAME


def midi_lyrics_path(song_dir: Path) -> Path:
    return midi_dir(song_dir) / MIDI_LYRICS_TTML_NAME


def find_song_midi_file(song_dir: Path) -> Optional[Path]:
    mdir = midi_dir(song_dir)
    if not mdir.is_dir():
        return None
    for f in sorted(mdir.iterdir(), key=lambda p: p.name.casefold()):
        if f.is_file() and f.suffix.lower() in MIDI_SUFFIXES:
            return f
    return None


def song_has_audio(song_dir: Path) -> bool:
    if not song_dir.is_dir():
        return False
    for entry in song_dir.iterdir():
        if entry.is_file() and entry.suffix.lower() in AUDIO_SUFFIXES:
            return True
    stems_dir = song_dir / "stems"
    if stems_dir.is_dir():
        for entry in stems_dir.iterdir():
            if entry.is_file() and entry.suffix.lower() in AUDIO_SUFFIXES:
                return True
    return False


def read_sidecar(song_dir: Path) -> dict[str, Any]:
    path = song_dir / ".kanta.json"
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
        return loaded if isinstance(loaded, dict) else {}
    except (FileNotFoundError, OSError, ValueError):
        return {}


def format_ttml_time(ms: int) -> str:
    sec = max(0.0, ms / 1000.0)
    mins = int(sec // 60)
    rem = sec - mins * 60
    if mins > 0:
        return f"{mins:02d}:{rem:06.3f}"
    return f"{rem:.3f}s"


def parse_ttml_clock(value: str) -> Optional[float]:
    raw = (value or "").strip()
    if not raw:
        return None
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
    parts = raw.split(":")
    try:
        if len(parts) == 3:
            return int(parts[0]) * 3600.0 + int(parts[1]) * 60.0 + float(parts[2])
        if len(parts) == 2:
            return int(parts[0]) * 60.0 + float(parts[1])
        return float(raw)
    except ValueError:
        return None


def norm_words(text: str) -> str:
    s = (text or "").replace("\x00", " ").replace("`", "'").replace("\u2019", "'")
    s = _CONTRACTION_UNDERSCORE_RE.sub("'", s)
    s = unicodedata.normalize("NFKD", s)
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    s = s.lower().replace("'", "").replace("&", " and ")
    s = _STRIP_BRACKET_RE.sub(" ", s)
    return _NON_ALNUM_RE.sub(" ", s).strip()


def norm_match_key(text: str) -> str:
    s = _THEME_FROM_RE.sub("", norm_words(text))
    if s.startswith("the "):
        s = s[4:].strip()
    return s


def artist_match_variants(artist: str) -> tuple[set[str], set[str]]:
    exact: set[str] = set()
    primary: set[str] = set()
    raw = (artist or "").strip()
    if not raw or raw.casefold() == "unknown artist":
        return exact, primary
    base = norm_match_key(raw)
    if base:
        exact.add(base)
    if "," in raw:
        parts = [p.strip() for p in raw.split(",", 1)]
        if len(parts) == 2 and parts[0] and parts[1]:
            flipped = norm_match_key(f"{parts[1]} {parts[0]}")
            if flipped:
                exact.add(flipped)
    stripped = _FEAT_SPLIT_RE.sub("", raw).strip()
    if stripped and stripped != raw:
        p_norm = norm_match_key(stripped)
        if p_norm and p_norm not in exact:
            primary.add(p_norm)
    return exact, primary


def is_garbage_or_placeholder(text: str) -> bool:
    s = (text or "").replace("\x00", "").strip()
    if not s:
        return True
    s_unwrapped = _DECORATIVE_SUFFIX_RE.sub("", _DECORATIVE_PREFIX_RE.sub("", s)).strip()
    if not s_unwrapped:
        return True
    if _PLACEHOLDER_RE.match(s_unwrapped):
        return True
    if _GARBAGE_HEADER_RE.search(s_unwrapped):
        return True
    if len(re.findall(r"[A-Za-z0-9]", s_unwrapped)) < 2:
        return True
    return False


def _strip_noise_brackets(text: str) -> str:
    def _repl(match: re.Match[str]) -> str:
        inner = match.group(1).strip()
        if not inner or _NOISE_TAG_INNER_RE.match(inner):
            return " "
        return match.group(0)

    return _INLINE_NOISE_BRACKET_RE.sub(_repl, text)


def _expand_videoke_linebreaks(text: str) -> str:
    """Convert videoke screen line-breaks ('/' or '@' between phrases) into single spaces."""
    s = (text or "").replace("@", " ")
    if "/" in s and s.strip().upper() != "AC/DC":
        parts = s.split("/")
        if len(parts) >= 2 and all(len(p.strip()) >= 3 for p in parts):
            s = " ".join(p.strip() for p in parts)
    return re.sub(r"\s+", " ", s).strip()


def clean_midi_display_name(raw: str) -> str:
    """Clean dirty .kar/.mid display strings: strip bookends, quotes, <angle>, null bytes, noise tags & ALL CAPS."""
    s = (raw or "").replace("\x00", " ").replace("\\'", "'").replace('\\"', '"').replace("`", "'")
    s = _CONTRACTION_UNDERSCORE_RE.sub("'", s)
    s = s.replace("_", " ").strip()
    if not s:
        return ""

    prev = None
    while prev != s:
        prev = s
        s = _DECORATIVE_PREFIX_RE.sub("", s)
        s = _DECORATIVE_SUFFIX_RE.sub("", s)
        s = s.strip()
        if len(s) >= 2 and (
            (s[0] == "<" and s[-1] == ">")
            or (s[0] == '"' and s[-1] == '"')
            or (s[0] == "'" and s[-1] == "'")
        ):
            s = s[1:-1].strip()

    s = _strip_noise_brackets(s)
    s = _TRAILING_KEY_RE.sub("", s)
    s = _TRAILING_VERSION_WORDS_RE.sub("", s)
    s = re.sub(r"\s+", " ", s).strip(" -_=|/")
    if not s or _PLACEHOLDER_RE.match(s):
        return ""

    alpha_chars = [ch for ch in s if ch.isalpha()]
    if len(alpha_chars) >= 4 and (
        all(ch.isupper() for ch in alpha_chars) or all(ch.islower() for ch in alpha_chars)
    ):
        words = s.split(" ")
        out: list[str] = []
        for idx, word in enumerate(words):
            upper = word.upper()
            if upper in _KEEP_UPPER_WORDS:
                out.append(upper)
            elif idx > 0 and idx < len(words) - 1 and word.lower() in _LOWER_TITLE_WORDS:
                out.append(word.lower())
            else:
                low = word.lower()
                out.append(
                    re.sub(
                        r"([a-zA-Z])",
                        lambda m: m.group(1).upper(),
                        low,
                        count=1,
                    )
                )
        s = " ".join(out)
    return s


def extract_karaoke_code_from_filename(filename: str) -> tuple[str, str]:
    """
    Extract a leading 5-7 digit videoke catalog code from a MIDI filename.
    Returns (karaoke_code, remaining_stem) with extensions stripped.
    """
    stem = _DOUBLE_MIDI_EXT_RE.sub("", Path(filename).name)
    stem = stem.replace("\x00", " ").replace("`", "'").strip()
    m = _LEADING_KARAOKE_CODE_RE.match(stem)
    if m:
        return m.group(1), m.group(2).strip()
    m_pure = _PURE_KARAOKE_CODE_RE.match(stem)
    if m_pure:
        return m_pure.group(1), ""
    return "", stem


def _is_similar_name(a: str, b: str) -> bool:
    na, nb = norm_match_key(a), norm_match_key(b)
    if not na or not nb:
        return False
    if na == nb or na in nb or nb in na:
        return True
    return SequenceMatcher(None, na, nb).ratio() >= 0.78


def parse_videoke_metadata(
    markers: Sequence[tuple[int, str]],
    track_names: Mapping[int, str],
    *,
    filename: str = "",
    fn_artist: str = "",
    fn_title: str = "",
) -> dict[str, str]:
    """
    Extract structured videoke metadata from SMF MARKER(06), TRACK_NAME(03), and filename:
      - `@t<Title>@s<Artist>...` (SM Karaoke / Platinum / videoke markers)
      - `@<Title>$3<Artist>` (lyric track name)
      - `TITLE (Artist)` at tick 0 (Kumyoung / videoke markers, guarded against subtitles)
      - `YXMidiSrc-<source>` and Kumyoung control tracks for `karaoke_source`
      - 5-7 digit `karaoke_code` from filename or marker (e.g. `62029-D`)
    """
    code, _ = extract_karaoke_code_from_filename(filename) if filename else ("", "")
    source = ""
    title = ""
    artist = ""
    structured = False

    # 1. Detect source platform and marker-level catalog code.
    tn_values = [v.strip() for v in track_names.values() if v and v.strip()]
    tn_lower = {v.lower() for v in tn_values}
    for _tick, raw in markers:
        s = (raw or "").replace("\x00", "").strip()
        if not s:
            continue
        m_src = _YX_SOURCE_RE.search(s)
        if m_src and not source:
            source = m_src.group(1).strip()
        if not code:
            m_code = _MARKER_CODE_RE.match(s)
            if m_code:
                code = m_code.group(1)

    if not source:
        if (
            "effect control" in tn_lower
            and "port control" in tn_lower
        ) or len(tn_lower & {"$gs", "$bs", "$rs", "$fs", "$sw"}) >= 2:
            source = "Kumyoung"

    # 2. Highest priority: explicit `@t<Title>@s<Artist>` marker.
    for _tick, raw in markers:
        s = (raw or "").replace("\x00", "").strip()
        if not s or "@t" not in s.lower():
            continue
        m = _VIDEOKE_AT_TAG_RE.search(s)
        if not m:
            continue
        t_cand = clean_midi_display_name(_expand_videoke_linebreaks(m.group(1)))
        a_raw = (m.group(2) or "").strip()
        a_cand = "" if a_raw.casefold() in ("none", "n/a", "unknown") else clean_midi_display_name(a_raw)
        if t_cand:
            title = t_cand
            artist = a_cand
            structured = True
            if not source:
                source = "SM Karaoke"
            break

    # 3. Second priority: lyric track name `@<Title>$3<Artist>`.
    if not title:
        for name in tn_values:
            m = _TRACK_AT_DOLLAR_RE.match(name)
            if not m:
                continue
            t_cand = clean_midi_display_name(_expand_videoke_linebreaks(m.group(1)))
            a_cand = clean_midi_display_name(m.group(2))
            if t_cand:
                title = t_cand
                artist = a_cand
                structured = True
                if not source:
                    source = "SM Karaoke"
                break

    # 4. Third priority: tick-0 marker `TITLE (Artist)` (validated so subtitles like `(WE ARE STANDING)` aren't split).
    if not title:
        for tick, raw in markers:
            if tick > 0:
                continue
            s = (raw or "").replace("\x00", "").strip()
            if not s or _SECTION_MARKER_RE.match(s) or _MARKER_CODE_RE.match(s):
                continue
            m_paren = _TRAILING_PAREN_ARTIST_RE.match(s)
            if not m_paren:
                continue
            t_part = clean_midi_display_name(m_paren.group(1))
            a_part = clean_midi_display_name(m_paren.group(2))
            if not t_part or not a_part or _NOISE_TAG_INNER_RE.match(a_part):
                continue
            # If the filename gave an artist, only adopt the parenthesized part as artist when it matches
            # (fixes typos like `Dierks Bently` -> `Dierks Bentley` without breaking `Holy Ground (We Are Standing)`).
            if fn_artist and not _is_similar_name(a_part, fn_artist):
                continue
            if fn_title and _is_similar_name(a_part, fn_title) and not _is_similar_name(a_part, fn_artist):
                continue
            title = t_part
            artist = a_part
            structured = True
            break

    return {
        "karaoke_code": code,
        "karaoke_source": source,
        "title": title,
        "artist": artist,
        "structured": "1" if structured else "",
    }


def _clean_kar_raw_line(raw: str) -> str:
    """Pre-clean a single @T line while keeping internal separators (' - ', quotes, 'as sung by') intact."""
    s = (raw or "").replace("\x00", " ").replace("\\'", "'").replace('\\"', '"').replace("`", "'")
    s = _CONTRACTION_UNDERSCORE_RE.sub("'", s).strip()
    prev = None
    while prev != s:
        prev = s
        s = _DECORATIVE_PREFIX_RE.sub("", s)
        s = _DECORATIVE_SUFFIX_RE.sub("", s)
        s = s.strip()
        if len(s) >= 2 and s[0] == "<" and s[-1] == ">":
            s = s[1:-1].strip()
    return re.sub(r"\s+", " ", s).strip()


def build_normalized_lyric_blob(lyric_lines: list[dict[str, Any]]) -> str:
    """Build a space-padded normalized lyric string for fast title-in-lyrics orientation checks."""
    if not lyric_lines:
        return ""
    parts = [norm_words(str(ln.get("text") or "")) for ln in lyric_lines]
    joined = " ".join(p for p in parts if p)
    return f" {joined} " if joined else ""


def _title_in_lyrics_score(candidate: str, lyric_blob: str) -> float:
    if not lyric_blob or not candidate:
        return 0.0
    nc = norm_words(candidate)
    if len(nc) < 4:
        return 0.0
    words = nc.split()
    if f" {nc} " in lyric_blob:
        return 5.5 if len(words) >= 2 else 2.6
    if len(words) >= 3:
        for win in (3, 2):
            if len(words) >= win:
                for i in range(len(words) - win + 1):
                    sub = " ".join(words[i : i + win])
                    if len(sub) >= 7 and f" {sub} " in lyric_blob:
                        return 3.0
    return 0.0


def _structural_artist_bias(text: str, raw_hint: str = "") -> float:
    """Positive => looks more like an Artist; Negative => looks more like a Song Title."""
    score = 0.0
    if not text:
        return score
    if _PURE_KARAOKE_CODE_RE.match(text):
        return -6.0
    if _ARTIST_CUE_RE.search(text):
        score += 3.2
    if raw_hint and _VERSION_HINT_RE.search(raw_hint):
        score -= 3.5
    if _TITLE_CONTRACTION_RE.search(text):
        score -= 2.8
    if any(ch in text for ch in ("?", "!")):
        score -= 2.2

    words = norm_words(text).split()
    if not words:
        return score
    if words[0] == "the" and 2 <= len(words) <= 3:
        score += 0.9
    title_hits = sum(1 for w in words if w in _TITLE_WORD_CUES)
    if title_hits >= 2:
        score -= 2.4
    elif title_hits == 1 and len(words) >= 3:
        score -= 1.2
    if len(words) >= 5:
        score -= 1.6
    return score


def orient_artist_title_pair(
    cand_artist: str,
    cand_title: str,
    *,
    raw_artist_hint: str = "",
    raw_title_hint: str = "",
    lyric_blob: str = "",
    parent_hint: str = "",
    known_artists: Optional[Mapping[str, int]] = None,
    prior_bias: float = 0.0,
) -> tuple[str, str]:
    """
    Decide whether (cand_artist, cand_title) is in the right order or inverted (Title - Artist).
    `prior_bias > 0` favors keeping `(cand_artist, cand_title)`.
    """
    a = (cand_artist or "").strip()
    t = (cand_title or "").strip()
    if not a or not t or a.casefold() == "unknown artist":
        return a, t
    na = norm_match_key(a)
    nt = norm_match_key(t)
    if not na or not nt or na == nt:
        return a, t

    keep_score = prior_bias

    if lyric_blob:
        a_in_lyr = _title_in_lyrics_score(a, lyric_blob)
        t_in_lyr = _title_in_lyrics_score(t, lyric_blob)
        keep_score += t_in_lyr - a_in_lyr

    if known_artists:
        a_cnt = known_artists.get(na, 0)
        t_cnt = known_artists.get(nt, 0)
        if a_cnt != t_cnt:
            if a_cnt >= max(2, t_cnt * 2):
                keep_score += min(6.0, 2.0 + (a_cnt - t_cnt) * 0.4)
            elif t_cnt >= max(2, a_cnt * 2):
                keep_score -= min(6.0, 2.0 + (t_cnt - a_cnt) * 0.4)
            elif a_cnt > t_cnt:
                keep_score += 1.5
            else:
                keep_score -= 1.5

    if parent_hint and not is_garbage_or_placeholder(parent_hint):
        np_hint = norm_match_key(parent_hint)
        if np_hint:
            if np_hint == na and np_hint != nt:
                keep_score += 3.5
            elif np_hint == nt and np_hint != na:
                keep_score -= 3.5

    keep_score += _structural_artist_bias(a, raw_artist_hint) - _structural_artist_bias(t, raw_title_hint)

    if keep_score < -0.5:
        return t, a
    return a, t


def parse_kar_header_lines(
    kar_titles: list[str],
    *,
    lyric_blob: str = "",
    parent_hint: str = "",
    known_artists: Optional[Mapping[str, int]] = None,
) -> tuple[str, str, list[tuple[str, str]]]:
    """Parse dirty @T header lines into properly oriented (kar_artist, kar_title, extra_pair_candidates)."""
    usable = [_clean_kar_raw_line(line) for line in kar_titles if not is_garbage_or_placeholder(line)]
    if not usable:
        return "", "", []

    pairs: list[tuple[str, str]] = []
    first = usable[0]

    m_sung = _AS_SUNG_BY_RE.match(first)
    if m_sung:
        t = clean_midi_display_name(m_sung.group(1))
        a = clean_midi_display_name(m_sung.group(2))
        if t and a:
            pairs.append((a, t))
            return a, t, pairs

    m_quoted = _TITLE_QUOTED_ARTIST_RE.match(first)
    if m_quoted:
        t_raw, a_raw = m_quoted.group(1), m_quoted.group(2)
        t_clean = clean_midi_display_name(t_raw)
        a_clean = clean_midi_display_name(a_raw)
        if t_clean and a_clean:
            a, t = orient_artist_title_pair(
                a_clean,
                t_clean,
                raw_artist_hint=a_raw,
                raw_title_hint=t_raw,
                lyric_blob=lyric_blob,
                parent_hint=parent_hint,
                known_artists=known_artists,
                prior_bias=1.2,
            )
            pairs.append((a, t))
            pairs.append((t, a))
            return a, t, pairs

    if " - " in first:
        left_raw, right_raw = first.split(" - ", 1)
        left = clean_midi_display_name(left_raw)
        right = clean_midi_display_name(right_raw)
        if left and right:
            a, t = orient_artist_title_pair(
                left,
                right,
                raw_artist_hint=left_raw,
                raw_title_hint=right_raw,
                lyric_blob=lyric_blob,
                parent_hint=parent_hint,
                known_artists=known_artists,
                prior_bias=0.8,
            )
            pairs.append((a, t))
            pairs.append((t, a))
            return a, t, pairs

    t_raw = first
    a_raw = usable[1] if len(usable) >= 2 else ""
    t_clean = clean_midi_display_name(t_raw)
    a_clean = clean_midi_display_name(a_raw) if a_raw else ""
    if t_clean and a_clean:
        a, t = orient_artist_title_pair(
            a_clean,
            t_clean,
            raw_artist_hint=a_raw,
            raw_title_hint=t_raw,
            lyric_blob=lyric_blob,
            parent_hint=parent_hint,
            known_artists=known_artists,
            prior_bias=1.0,
        )
        pairs.append((a, t))
        pairs.append((t, a))
        return a, t, pairs
    if t_clean:
        pairs.append(("", t_clean))
    return "", t_clean, pairs


def extract_filename_pair_candidates(
    filename: str,
    parent_hint: str = "",
    *,
    lyric_blob: str = "",
    known_artists: Optional[Mapping[str, int]] = None,
) -> list[tuple[str, str]]:
    """
    Extract all plausible (artist, title) candidates from messy .mid/.kar filenames,
    placing the best-oriented (Artist, Title) pair FIRST.
    Handles videoke `026443 - Title - Artist.mid` without stripping numeric titles like `1121`.
    """
    karaoke_code, stem = extract_karaoke_code_from_filename(filename)
    stem = _CONTRACTION_UNDERSCORE_RE.sub("'", stem)
    if not karaoke_code:
        stem = _LEADING_TRACKNUM_RE.sub("", stem)
    stem = stem.strip(" =")
    stem = _TRAILING_KEY_RE.sub("", stem).strip(" -=")

    pairs: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()

    def _add(a_raw: str, t_raw: str, *, allow_swap: bool = True, prior_bias: float = 0.4) -> None:
        a_clean = clean_midi_display_name(a_raw)
        t_clean = clean_midi_display_name(t_raw)
        if not t_clean:
            return
        if allow_swap and a_clean:
            a_best, t_best = orient_artist_title_pair(
                a_clean,
                t_clean,
                raw_artist_hint=a_raw,
                raw_title_hint=t_raw,
                lyric_blob=lyric_blob,
                parent_hint=parent_hint,
                known_artists=known_artists,
                prior_bias=prior_bias,
            )
            ordered = ((a_best, t_best), (t_best, a_best))
        else:
            ordered = ((a_clean, t_clean),)
        for pair in ordered:
            key = (pair[0].casefold(), pair[1].casefold())
            if pair[1] and key not in seen:
                seen.add(key)
                pairs.append(pair)

    if not stem:
        return pairs

    # 0. Videoke catalog convention: `NNNNNN - Title - Artist` -> RHS is strongly Artist.
    if karaoke_code and " - " in stem:
        title_raw, artist_raw = stem.rsplit(" - ", 1)
        if title_raw.strip() and artist_raw.strip():
            _add(artist_raw, title_raw, allow_swap=True, prior_bias=5.0)
            return pairs

    # 1. 'TITLE[KAR][Gm]=ARTIST' format -> RHS is strongly Artist
    if "=" in stem:
        left, right = stem.rsplit("=", 1)
        if left.strip() and right.strip():
            _add(right, left, allow_swap=True, prior_bias=2.0)
            return pairs
        stem = left.strip() or right.strip()

    # 2. Leading '(Artist)Title' format -> parenthesized prefix is strongly Artist
    m_lead = _LEADING_PAREN_ARTIST_RE.match(stem)
    if m_lead and not _NOISE_TAG_INNER_RE.match(m_lead.group(1).strip()):
        _add(m_lead.group(1), m_lead.group(2), allow_swap=True, prior_bias=2.0)

    # 3. Dash separators: ' - ', ' -- ', '--', or tight '-'
    sep_split: Optional[tuple[str, str]] = None
    if " - " in stem:
        parts = stem.split(" - ", 1)
        sep_split = (parts[0], parts[1])
    elif "--" in stem:
        parts = stem.split("--", 1)
        sep_split = (parts[0], parts[1])
    elif "-" in stem:
        parts = stem.split("-", 1)
        if len(parts[0].strip()) >= 2 and len(parts[1].strip()) >= 2:
            sep_split = (parts[0], parts[1])

    if sep_split is not None:
        _add(sep_split[0], sep_split[1], allow_swap=True, prior_bias=0.35)

    # 4. Trailing 'Title (Artist)' -> parenthesized suffix is strongly Artist
    cleaned_for_paren = _strip_noise_brackets(stem)
    cleaned_for_paren = _TRAILING_KEY_RE.sub("", cleaned_for_paren).strip(" -")
    m_trail = _TRAILING_PAREN_ARTIST_RE.match(cleaned_for_paren)
    if m_trail:
        inner = m_trail.group(2).strip()
        if inner and not _NOISE_TAG_INNER_RE.match(inner) and len(m_trail.group(1).strip()) >= 2:
            _add(inner, m_trail.group(1), allow_swap=True, prior_bias=2.0)

    # 5. Fallback: full cleaned stem (+ optional parent directory as artist hint)
    full_clean = clean_midi_display_name(stem)
    parent_clean = clean_midi_display_name(parent_hint) if parent_hint else ""
    if full_clean:
        if parent_clean and not is_garbage_or_placeholder(parent_clean):
            _add(parent_clean, full_clean, allow_swap=False)
        _add("", full_clean, allow_swap=False)

    return pairs


def infer_names_from_filename(
    filename: str,
    *,
    parent_hint: str = "",
    lyric_blob: str = "",
    known_artists: Optional[Mapping[str, int]] = None,
) -> tuple[str, str]:
    candidates = extract_filename_pair_candidates(
        filename,
        parent_hint,
        lyric_blob=lyric_blob,
        known_artists=known_artists,
    )
    for artist, title in candidates:
        if artist and title:
            return artist, title
    if candidates:
        return candidates[0]
    return "", clean_midi_display_name(_DOUBLE_MIDI_EXT_RE.sub("", Path(filename).name))


def strip_double_midi_ext(filename: str) -> str:
    return _DOUBLE_MIDI_EXT_RE.sub("", Path(filename).name)


def extract_parsed_pair_candidates(parsed: dict[str, Any]) -> list[tuple[str, str]]:
    """Return ordered (artist, title) candidates extracted from a parsed MIDI/KAR dict."""
    out: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for pair in parsed.get("pair_candidates") or ():
        if not isinstance(pair, (list, tuple)) or len(pair) != 2:
            continue
        a, t = str(pair[0] or ""), str(pair[1] or "")
        key = (a.casefold(), t.casefold())
        if t and key not in seen:
            seen.add(key)
            out.append((a, t))
    ra, rt = str(parsed.get("raw_artist") or ""), str(parsed.get("raw_title") or "")
    if ra.casefold() == "unknown artist":
        ra = ""
    if rt and (ra.casefold(), rt.casefold()) not in seen:
        out.append((ra, rt))
        if ra:
            out.append((rt, ra))
    return out


def extract_lyric_shingles(lines: list[dict[str, Any]], n: int = 4) -> set[str]:
    """Build normalized n-word overlapping lyric shingles for fast filename-independent matching."""
    if not lines:
        return set()
    words: list[str] = []
    for line in lines:
        txt = norm_words(str(line.get("text") or ""))
        if txt:
            words.extend(txt.split())
    if len(words) < n:
        return set()

    shingles: set[str] = set()
    for i in range(len(words) - n + 1):
        gram = words[i : i + n]
        if len(set(gram)) < 3:
            continue
        if sum(len(w) for w in gram) < 11:
            continue
        shingles.add(" ".join(gram))
    return shingles