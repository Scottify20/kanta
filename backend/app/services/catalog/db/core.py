"""SQLite WAL/mmap connection, schema migrations, search text folding, and MIDI parse cache."""
from __future__ import annotations

import json
import logging
import math
from pathlib import Path
import re
import sqlite3
import threading
import time
import unicodedata
from typing import Any, Iterable, Optional, Sequence

from app.services.core.paths import DATA_DIR
from app.services.config.settings import get_artist_delimiters, get_protected_names

logger = logging.getLogger("uvicorn")

DB_PATH = DATA_DIR / "kanta.db"
SCHEMA_VERSION = 8
DELIMITERS_LOGIC_VERSION = 4
MIDI_PARSE_CACHE_VERSION = 4

_write_lock = threading.RLock()
_conns_lock = threading.Lock()
_open_conns: set[sqlite3.Connection] = set()
_tls = threading.local()
_schema_initialized = False
_fts5_available: Optional[bool] = None
_catalog_revision = 1
_CODE_QUERY_RE = re.compile(r"^\d{4,7}$")

_APOSTROPHE_RE = re.compile(r"['\u2018\u2019\u02bc\u02bb`´]+")
_INWORD_BANG_RE = re.compile(r"(?<=[a-z])!(?=[a-z])")
_INWORD_AT_RE = re.compile(r"(?<=[a-z])@(?=[a-z])")
_INWORD_DOLLAR_RE = re.compile(r"(?<=[a-z0-9])\$(?=[a-z])|(?<=[a-z])\$(?=[a-z0-9])|(?<!\w)\$(?=[a-z]{2,})")
_ACRONYM_DOT_RE = re.compile(r"(?<=\w)\.(?=\w)")
_HYPHEN_JOIN_RE = re.compile(r"[^\W_]+(?:[-/&+][^\W_]+)+", re.UNICODE)
_APOS_SPLIT_RE = re.compile(r"([^\W_]{2,})['\u2018\u2019\u02bc\u02bb`´]+([^\W_]{2,})", re.UNICODE)
_NON_ALNUM_RE = re.compile(r"[\W_]+", re.UNICODE)
_WORD_TOKEN_RE = re.compile(r"[^\W_]+", re.UNICODE)
_RNB_RE = re.compile(r"\br\s*&\s*b\b")
_AMP_PLUS_RE = re.compile(r"\s*[&+]\s*")
_IDENTICAL_AMP_RE = re.compile(r"(?<!\w)([^\W_]{2,})&\1(?!\w)", re.IGNORECASE | re.UNICODE)

PROTECTED_METADATA_NAMES: tuple[str, ...] = (
    "Ben&Ben",
    "Ben & Ben",
    "AC/DC",
    "Earth, Wind & Fire",
    "Crosby, Stills, Nash & Young",
    "Crosby, Stills & Nash",
    "Emerson, Lake & Palmer",
    "Peter, Paul and Mary",
    "Daryl Hall & John Oates",
    "Hall & Oates",
    "Simon & Garfunkel",
    "Florence + the Machine",
    "Tyler, The Creator",
    "Brooks & Dunn",
    "Dan + Shay",
    "Tegan and Sara",
    "Tegan & Sara",
    "Coheed and Cambria",
    "Coheed & Cambria",
    "Belle & Sebastian",
    "Angus & Julia Stone",
    "Of Mice & Men",
    "Mumford & Sons",
    "Of Monsters and Men",
    "KC & the Sunshine Band",
    "Kool & the Gang",
    "Hootie & the Blowfish",
    "Sly & the Family Stone",
    "Tom Petty and the Heartbreakers",
    "Huey Lewis and the News",
    "Bob Marley & the Wailers",
    "Nick Cave & the Bad Seeds",
    "Siouxsie and the Banshees",
    "Ike & Tina Turner",
    "Sonny & Cher",
    "Captain & Tennille",
    "Ashford & Simpson",
    "Peaches & Herb",
    "Womack & Womack",
    "Macklemore & Ryan Lewis",
    "Above & Beyond",
    "Chase & Status",
    "Tears for Fears",
    "Sugar & Spice",
    "Side A",
    "Freestyle",
    "R&B",
    "Rock & Roll",
    "Rhythm & Blues",
    "Drum & Bass",
    "R&B/Soul",
    "Hip-Hop/Rap",
)

_PROTECTED_RE = re.compile(
    "|".join(
        rf"(?<!\w){re.escape(name)}(?!\w)"
        for name in sorted(PROTECTED_METADATA_NAMES, key=len, reverse=True)
    ),
    re.IGNORECASE,
)
_protected_re_lock = threading.Lock()
_protected_re_cache: tuple[tuple[str, ...], re.Pattern[str]] = ((), _PROTECTED_RE)

_FEAT_WRAPPED_RE = re.compile(
    r"[\(\[\{]\s*(?:(?:feat\.?|ft\.?|featuring|with)\s+)([^)\]\}]*?)\s*[\)\]\}]",
    re.IGNORECASE,
)


def _get_protected_regex(extra_protected: Optional[Iterable[str]] = None) -> re.Pattern[str]:
    global _protected_re_cache
    raw_extras = get_protected_names() if extra_protected is None else extra_protected
    cleaned = tuple(
        dict.fromkeys(str(n).strip() for n in raw_extras if isinstance(n, str) and str(n).strip())
    )
    if not cleaned:
        return _PROTECTED_RE
    with _protected_re_lock:
        if _protected_re_cache[0] == cleaned:
            return _protected_re_cache[1]
        all_names = sorted(set((*PROTECTED_METADATA_NAMES, *cleaned)), key=len, reverse=True)
        compiled = re.compile(
            "|".join(rf"(?<!\w){re.escape(name)}(?!\w)" for name in all_names),
            re.IGNORECASE,
        )
        _protected_re_cache = (cleaned, compiled)
        return compiled


def get_catalog_revision() -> int:
    return _catalog_revision


def bump_catalog_revision() -> int:
    global _catalog_revision
    with _write_lock:
        _catalog_revision += 1
        return _catalog_revision


def strip_diacritics(value: str) -> str:
    decomposed = unicodedata.normalize("NFKD", value or "")
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch))


def norm_text(value: str) -> str:
    s = strip_diacritics(value or "").replace("\u2019", "'").replace("`", "'")
    return re.sub(r"\s+", " ", s.casefold()).strip()


def search_fold_text(value: str) -> str:
    """
    Punctuation-insensitive search normalization:
    - Strips accents and folds stylized artist symbols (P!nk -> pink, Ke$ha -> kesha, A$AP -> asap)
    - Collapses contractions and Tagalog/English apostrophes (didn't -> didnt, 'Di -> di, Sa'yo -> sayo)
    - Collapses dotted acronyms (R.E.M. -> rem, Mr. -> mr)
    - Normalizes & / + to 'and' (R&B -> rnb)
    """
    s = strip_diacritics(unicodedata.normalize("NFKC", value or "")).casefold()
    if not s:
        return ""
    s = _INWORD_BANG_RE.sub("i", s)
    s = _INWORD_AT_RE.sub("a", s)
    s = _INWORD_DOLLAR_RE.sub("s", s)
    s = _APOSTROPHE_RE.sub("", s)
    s = _ACRONYM_DOT_RE.sub("", s)
    s = _RNB_RE.sub("rnb", s)
    s = _AMP_PLUS_RE.sub(" and ", s)
    s = _NON_ALNUM_RE.sub(" ", s)
    return re.sub(r"\s+", " ", s).strip()


def compact_search_text(value: str) -> str:
    """Whitespace-free folded string for compound queries (acdc, cupofjoe, benben, neyo)."""
    return search_fold_text(value).replace(" ", "")


def build_fts_text(value: str, *, include_joined: bool = False) -> str:
    """
    Build an FTS5-indexed string containing the folded base tokens plus compact/split
    aliases for hyphenated, slashed, ampersand, or Tagalog-apostrophe forms.
    """
    raw = strip_diacritics(unicodedata.normalize("NFKC", value or "")).casefold()
    if not raw:
        return ""

    base = search_fold_text(raw)
    if not base:
        return ""

    base_tokens = set(_WORD_TOKEN_RE.findall(base))
    extras: list[str] = []

    def _add_extra(tok: str) -> None:
        if len(tok) >= 2 and tok not in base_tokens:
            base_tokens.add(tok)
            extras.append(tok)

    for m in _HYPHEN_JOIN_RE.finditer(raw):
        joined = _NON_ALNUM_RE.sub("", _APOSTROPHE_RE.sub("", m.group(0)))
        _add_extra(joined)
        if "&" in m.group(0):
            _add_extra(joined.replace("&", ""))

    for m in _APOS_SPLIT_RE.finditer(raw):
        _add_extra(m.group(1))
        _add_extra(m.group(2))

    if "pt" in base_tokens:
        _add_extra("part")

    if include_joined:
        compact = base.replace(" ", "")
        if 4 <= len(compact) <= 28:
            _add_extra(compact)
        if " and " in base:
            _add_extra(base.replace(" and ", "").replace(" ", ""))

    return f"{base} {' '.join(extras)}" if extras else base


def meta_value_key(value: str) -> str:
    s = strip_diacritics(unicodedata.normalize("NFKC", value or ""))
    s = s.replace("\u2019", "'").replace("`", "'")
    return re.sub(r"\s+", " ", s.casefold()).strip()


def prefix_upper_bound(prefix: str) -> Optional[str]:
    """Exclusive upper bound for guaranteed B-tree index prefix range scans (`col >= p AND col < upper`)."""
    if not prefix:
        return None
    return prefix[:-1] + chr(ord(prefix[-1]) + 1)


def canonical_artist_key(value: str) -> str:
    """Merge accented/unaccented spellings ('Michael Bublé' == 'Michael Buble') and leading 'The '."""
    base = meta_value_key(value)
    if base.startswith("the ") and len(base) > 4:
        return base[4:].strip()
    return base


def prefer_artist_display_name(current: str, candidate: str) -> str:
    if not current:
        return candidate
    if not candidate:
        return current
    cur_acc = strip_diacritics(current) != current
    cand_acc = strip_diacritics(candidate) != candidate
    if cand_acc != cur_acc:
        return candidate if cand_acc else current
    cur_the = bool(re.match(r"^the\s+", current.strip(), re.IGNORECASE))
    cand_the = bool(re.match(r"^the\s+", candidate.strip(), re.IGNORECASE))
    if cand_the != cur_the:
        return candidate if cand_the else current
    return candidate if len(candidate) > len(current) else current


def hz_to_midi_opt(hz: Any) -> Optional[float]:
    if not isinstance(hz, (int, float)) or not math.isfinite(hz) or hz <= 0:
        return None
    return round(69.0 + 12.0 * math.log2(float(hz) / 440.0), 3)


def split_metadata_values(
    raw: Optional[str],
    delimiters: Iterable[str],
    *,
    mode: str = "artist",
    extra_protected: Optional[Iterable[str]] = None,
) -> list[str]:
    """Split combined artist/genre tags matching frontend `splitMetadataValues()` with protected-name guards."""
    text = (raw or "").strip()
    if not text:
        return []

    saved: list[str] = []

    def _protect(m: re.Match[str]) -> str:
        idx = len(saved)
        saved.append(m.group(0))
        return f"\uE000{idx}\uE000"

    protected_re = _get_protected_regex(extra_protected)
    masked = protected_re.sub(_protect, text)
    masked = _IDENTICAL_AMP_RE.sub(_protect, masked)
    masked = _FEAT_WRAPPED_RE.sub(r" , \1 ", masked)

    cleaned_delims = [d.strip() for d in delimiters if isinstance(d, str) and d.strip()]
    if not cleaned_delims:
        return [text]

    delim_set = set(cleaned_delims)
    if any(d.lower().rstrip(".") in ("feat", "ft") for d in delim_set) and not any(
        d.lower() == "featuring" for d in delim_set
    ):
        delim_set.add("featuring")

    parts: list[str] = []
    for d in sorted(delim_set, key=len, reverse=True):
        if re.match(r"^[A-Za-z]", d):
            if d.endswith("."):
                stem = re.escape(d[:-1])
                parts.append(rf"(?:^|\s){stem}(?:\.(?=\s|$)|(?=\s))")
            else:
                esc = re.escape(d)
                parts.append(rf"(?:^|\s){esc}(?:\.(?=\s|$)|(?=\s|[.,;)]))")
        else:
            esc = re.escape(d)
            parts.append(rf"\s*{esc}\s*")
    pattern = re.compile("|".join(parts), re.IGNORECASE)

    key_fn = canonical_artist_key if mode == "artist" else meta_value_key
    out: list[str] = []
    seen: set[str] = set()
    for token in pattern.split(masked):
        restored = re.sub(
            r"\uE000(\d+)\uE000",
            lambda m: saved[int(m.group(1))] if int(m.group(1)) < len(saved) else "",
            token,
        )
        val = re.sub(r"^[\s(\[{,;/+&]+|[\s)\]},;/+&]+$", "", restored)
        val = re.sub(r"\s+", " ", val).strip()
        if not val:
            continue
        k = key_fn(val)
        if not k or k in seen:
            continue
        seen.add(k)
        out.append(val)
    return out or [text]


def compute_album_group_key(
    display_artist: str,
    album_artist: Optional[str],
    display_album: str,
    artist_delims: Iterable[str],
    extra_protected: Optional[Iterable[str]] = None,
) -> str:
    """Canonical album grouping key merging 'feat.' / '&' artist variants and accent/case differences."""
    alb_norm = norm_text(display_album)
    owner_raw = (album_artist or "").strip()
    if not owner_raw:
        split_artists = split_metadata_values(
            display_artist,
            artist_delims,
            mode="artist",
            extra_protected=extra_protected,
        )
        owner_raw = split_artists[0] if split_artists else display_artist
    owner_key = canonical_artist_key(owner_raw) or "unknown artist"
    return f"{owner_key}\u0000{alb_norm or 'unknown album'}"


def is_fts5_available() -> bool:
    if _fts5_available is None:
        get_conn()
    return bool(_fts5_available)


def get_conn() -> sqlite3.Connection:
    global _schema_initialized
    conn: Optional[sqlite3.Connection] = getattr(_tls, "conn", None)
    if conn is not None:
        return conn

    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_PATH), timeout=15.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=15000")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA cache_size=-8000")
    conn.execute("PRAGMA mmap_size=67108864")
    conn.execute("PRAGMA temp_store=MEMORY")
    conn.execute("PRAGMA foreign_keys=ON")

    if not _schema_initialized:
        with _write_lock:
            if not _schema_initialized:
                _init_schema(conn)
                _schema_initialized = True

    with _conns_lock:
        _open_conns.add(conn)
    _tls.conn = conn
    return conn


def shrink_thread_conn() -> None:
    """Release temporary SQLite page caches on the current thread's connection."""
    conn: Optional[sqlite3.Connection] = getattr(_tls, "conn", None)
    if conn is None:
        return
    try:
        conn.execute("PRAGMA shrink_memory")
    except sqlite3.Error:
        pass


def close_thread_conn() -> None:
    """Close and untracked the current thread's SQLite connection (important for short-lived threads)."""
    conn: Optional[sqlite3.Connection] = getattr(_tls, "conn", None)
    if conn is None:
        return
    _tls.conn = None
    with _conns_lock:
        _open_conns.discard(conn)
    try:
        conn.close()
    except sqlite3.Error:
        pass


def close_all_conns() -> None:
    """Close every tracked SQLite connection cleanly during backend shutdown."""
    _tls.conn = None
    with _conns_lock:
        conns = list(_open_conns)
        _open_conns.clear()
    for conn in conns:
        try:
            conn.close()
        except sqlite3.Error:
            pass


def checkpoint_wal(mode: str = "PASSIVE") -> None:
    """Safely checkpoint SQLite WAL frames on shutdown so kanta.db-wal stays compact."""
    safe_mode = mode.upper() if mode.upper() in ("PASSIVE", "FULL", "RESTART", "TRUNCATE") else "PASSIVE"
    if not DB_PATH.is_file():
        return
    with _write_lock:
        try:
            conn = get_conn()
            conn.execute(f"PRAGMA wal_checkpoint({safe_mode})")
        except sqlite3.Error as exc:
            logger.debug("[LibraryDB] WAL checkpoint skipped: %s", exc)


def _backfill_album_group_keys(conn: sqlite3.Connection) -> None:
    artist_delims = get_artist_delimiters()
    protected_names = get_protected_names()
    rows = conn.execute(
        "SELECT path, display_artist, display_album, album_artist, record_json FROM songs"
    ).fetchall()
    if not rows:
        return
    updates: list[tuple[Optional[str], str, str]] = []
    for row in rows:
        alb_artist = row["album_artist"]
        if alb_artist is None:
            try:
                rec = json.loads(row["record_json"])
                raw_aa = rec.get("album_artist") if isinstance(rec, dict) else None
                alb_artist = str(raw_aa).strip() if raw_aa else None
            except (ValueError, TypeError):
                alb_artist = None
        gkey = compute_album_group_key(
            str(row["display_artist"] or ""),
            alb_artist,
            str(row["display_album"] or ""),
            artist_delims,
            extra_protected=protected_names,
        )
        updates.append((alb_artist, gkey, row["path"]))
    conn.executemany(
        "UPDATE songs SET album_artist = ?, album_group_key = ? WHERE path = ?",
        updates,
    )


def _rebuild_songs_fts(conn: sqlite3.Connection) -> None:
    if not _fts5_available:
        return
    rows = conn.execute(
        "SELECT path, display_title, display_artist, display_album FROM songs"
    ).fetchall()
    conn.execute("DELETE FROM songs_fts")
    if rows:
        conn.executemany(
            "INSERT INTO songs_fts(path, title_norm, artist_norm, album_norm) VALUES (?, ?, ?, ?)",
            [
                (
                    r["path"],
                    build_fts_text(str(r["display_title"] or ""), include_joined=True),
                    build_fts_text(str(r["display_artist"] or ""), include_joined=True),
                    build_fts_text(str(r["display_album"] or "")),
                )
                for r in rows
            ],
        )


def _init_schema(conn: sqlite3.Connection) -> None:
    global _fts5_available
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA journal_size_limit=67108864")
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS catalog_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS songs (
            path TEXT PRIMARY KEY,
            root_index INTEGER NOT NULL,
            root_path TEXT NOT NULL,
            artist TEXT NOT NULL,
            album TEXT NOT NULL,
            title TEXT NOT NULL,
            artist_ci TEXT NOT NULL,
            album_ci TEXT NOT NULL,
            title_ci TEXT NOT NULL,
            display_title TEXT NOT NULL,
            display_artist TEXT NOT NULL,
            display_album TEXT NOT NULL,
            title_norm TEXT NOT NULL,
            artist_norm TEXT NOT NULL,
            album_norm TEXT NOT NULL,
            genre TEXT,
            year INTEGER,
            track_number INTEGER,
            disc_number INTEGER,
            duration_seconds REAL NOT NULL DEFAULT 0,
            date_added REAL NOT NULL DEFAULT 0,
            lyrics_level TEXT NOT NULL DEFAULT 'none',
            is_duet INTEGER NOT NULL DEFAULT 0,
            has_audio_stems INTEGER NOT NULL DEFAULT 0,
            has_complete_stems INTEGER NOT NULL DEFAULT 0,
            has_midi_karaoke INTEGER NOT NULL DEFAULT 0,
            is_midi_only INTEGER NOT NULL DEFAULT 0,
            has_melody_guide INTEGER NOT NULL DEFAULT 0,
            has_vocal_profile INTEGER NOT NULL DEFAULT 0,
            vocal_min_hz REAL,
            vocal_max_hz REAL,
            vocal_min_midi REAL,
            vocal_max_midi REAL,
            vocal_tess_min_midi REAL,
            vocal_tess_max_midi REAL,
            vocal_voice_type TEXT,
            musical_key TEXT,
            bpm REAL,
            replaygain_track_gain REAL,
            cover_url TEXT,
            audio_format TEXT NOT NULL DEFAULT 'other',
            dir_bytes INTEGER NOT NULL DEFAULT 0,
            signature TEXT NOT NULL,
            record_json TEXT NOT NULL,
            karaoke_code TEXT,
            karaoke_source TEXT,
            language TEXT,
            album_artist TEXT,
            album_group_key TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_songs_root_path ON songs(root_path);
        CREATE INDEX IF NOT EXISTS idx_songs_key_ci ON songs(artist_ci, album_ci, title_ci);
        CREATE INDEX IF NOT EXISTS idx_songs_title_norm ON songs(title_norm);
        CREATE INDEX IF NOT EXISTS idx_songs_artist_norm ON songs(artist_norm);
        CREATE INDEX IF NOT EXISTS idx_songs_album_norm ON songs(album_norm);
        CREATE INDEX IF NOT EXISTS idx_songs_artist_album ON songs(artist, album);
        CREATE INDEX IF NOT EXISTS idx_songs_date_added ON songs(date_added DESC);
        CREATE INDEX IF NOT EXISTS idx_songs_year ON songs(year DESC);
        CREATE INDEX IF NOT EXISTS idx_songs_duration ON songs(duration_seconds);
        CREATE INDEX IF NOT EXISTS idx_songs_vocal_max_midi ON songs(vocal_max_midi);
        CREATE INDEX IF NOT EXISTS idx_songs_filters ON songs(
            lyrics_level, is_duet, has_audio_stems, has_midi_karaoke, is_midi_only, has_melody_guide
        );

        CREATE TABLE IF NOT EXISTS song_artists (
            song_path TEXT NOT NULL REFERENCES songs(path) ON DELETE CASCADE,
            artist_key TEXT NOT NULL,
            display_artist TEXT NOT NULL,
            PRIMARY KEY (song_path, artist_key)
        );
        CREATE INDEX IF NOT EXISTS idx_song_artists_key ON song_artists(artist_key);

        CREATE TABLE IF NOT EXISTS song_genres (
            song_path TEXT NOT NULL REFERENCES songs(path) ON DELETE CASCADE,
            genre_key TEXT NOT NULL,
            display_genre TEXT NOT NULL,
            PRIMARY KEY (song_path, genre_key)
        );
        CREATE INDEX IF NOT EXISTS idx_song_genres_key ON song_genres(genre_key);

        CREATE TABLE IF NOT EXISTS midi_parse_cache (
            digest BLOB PRIMARY KEY,
            cache_version INTEGER NOT NULL,
            summary_json TEXT NOT NULL,
            updated_at REAL NOT NULL
        );

        CREATE TABLE IF NOT EXISTS singer_performances (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            singer_id TEXT NOT NULL,
            song_key TEXT NOT NULL,
            display_title TEXT,
            display_artist TEXT,
            played_at REAL NOT NULL,
            score INTEGER NOT NULL,
            pitch_accuracy REAL NOT NULL,
            tone_stability REAL NOT NULL,
            timing_phrasing REAL NOT NULL,
            dynamics_range REAL NOT NULL,
            key_shift INTEGER NOT NULL DEFAULT 0,
            difficulty TEXT NOT NULL DEFAULT 'casual',
            reference_tier INTEGER NOT NULL DEFAULT 2,
            scorable_ms INTEGER NOT NULL DEFAULT 0,
            semitone_bins_json TEXT NOT NULL DEFAULT '[]'
        );
        CREATE INDEX IF NOT EXISTS idx_singer_perf_singer_played
            ON singer_performances(singer_id, played_at DESC);
        CREATE INDEX IF NOT EXISTS idx_singer_perf_singer_song_score
            ON singer_performances(singer_id, song_key, score DESC);
        """
    )

    prev_ver_row = conn.execute(
        "SELECT value FROM catalog_meta WHERE key = 'schema_version'"
    ).fetchone()
    prev_ver = int(prev_ver_row[0]) if prev_ver_row and str(prev_ver_row[0]).isdigit() else 0

    existing_cols = {row["name"] for row in conn.execute("PRAGMA table_info(songs)").fetchall()}
    for col in ("karaoke_code", "karaoke_source", "language", "album_artist", "album_group_key"):
        if col not in existing_cols:
            conn.execute(f"ALTER TABLE songs ADD COLUMN {col} TEXT")

    conn.execute("CREATE INDEX IF NOT EXISTS idx_songs_karaoke_code ON songs(karaoke_code)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_songs_language ON songs(language)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_songs_album_group_key ON songs(album_group_key)")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_songs_root_title ON songs(root_path, title_norm, artist_norm)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_songs_root_added ON songs(root_path, date_added DESC, title_norm)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_songs_root_album_group ON songs(root_path, album_group_key, album_norm, is_midi_only)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_song_artists_key_path ON song_artists(artist_key, song_path, display_artist)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_song_genres_key_path ON song_genres(genre_key, song_path, display_genre)"
    )

    if prev_ver < 5:
        _backfill_album_group_keys(conn)

    try:
        conn.execute(
            """
            CREATE VIRTUAL TABLE IF NOT EXISTS songs_fts USING fts5(
                path UNINDEXED,
                title_norm,
                artist_norm,
                album_norm,
                tokenize='unicode61'
            )
            """
        )
        _fts5_available = True
    except sqlite3.OperationalError as exc:
        logger.warning("[LibraryDB] SQLite FTS5 unavailable (%s); falling back to LIKE search.", exc)
        _fts5_available = False

    if prev_ver < 6 and _fts5_available:
        _rebuild_songs_fts(conn)

    conn.execute(
        "INSERT OR REPLACE INTO catalog_meta(key, value) VALUES ('schema_version', ?)",
        (str(SCHEMA_VERSION),),
    )
    conn.execute("PRAGMA optimize")
    conn.commit()


def get_meta(key: str) -> Optional[str]:
    row = get_conn().execute("SELECT value FROM catalog_meta WHERE key = ?", (key,)).fetchone()
    return str(row[0]) if row else None


def set_meta(key: str, value: str) -> None:
    with _write_lock:
        conn = get_conn()
        conn.execute("INSERT OR REPLACE INTO catalog_meta(key, value) VALUES (?, ?)", (key, value))
        conn.commit()


def get_midi_parse_cache_batch(digests: Sequence[bytes]) -> dict[bytes, dict[str, Any]]:
    """Fetch cached parsed MIDI/KAR summaries by 16-byte blake2b digest in chunks."""
    if not digests:
        return {}
    conn = get_conn()
    unique = list(dict.fromkeys(digests))
    out: dict[bytes, dict[str, Any]] = {}
    for i in range(0, len(unique), 500):
        chunk = unique[i : i + 500]
        placeholders = ",".join("?" for _ in chunk)
        rows = conn.execute(
            f"""
            SELECT digest, summary_json FROM midi_parse_cache
            WHERE cache_version = ? AND digest IN ({placeholders})
            """,
            [MIDI_PARSE_CACHE_VERSION, *chunk],
        ).fetchall()
        for row in rows:
            try:
                parsed = json.loads(row["summary_json"])
                if isinstance(parsed, dict):
                    out[bytes(row["digest"])] = parsed
            except (ValueError, TypeError):
                continue
    return out


def upsert_midi_parse_cache_batch(items: Sequence[tuple[bytes, dict[str, Any]]]) -> None:
    """Persist parsed MIDI/KAR summaries in one WAL transaction."""
    if not items:
        return
    now = round(time.time(), 3)
    rows = [
        (digest, MIDI_PARSE_CACHE_VERSION, json.dumps(summary, ensure_ascii=False), now)
        for digest, summary in items
    ]
    with _write_lock:
        conn = get_conn()
        with conn:
            conn.executemany(
                """
                INSERT OR REPLACE INTO midi_parse_cache (digest, cache_version, summary_json, updated_at)
                VALUES (?, ?, ?, ?)
                """,
                rows,
            )


def root_filter_sql(available_roots: Optional[list[str]]) -> tuple[str, list[Any]]:
    if not available_roots:
        return "1=0", []
    placeholders = ",".join("?" for _ in available_roots)
    return f"s.root_path IN ({placeholders})", list(available_roots)


def resolve_preferred_artist_names(
    conn: sqlite3.Connection,
    artist_keys: Sequence[str],
) -> dict[str, str]:
    """Pick the richest display spelling (accented / 'The ...') across all rows sharing an artist_key."""
    if not artist_keys:
        return {}
    unique = list(dict.fromkeys(artist_keys))
    best: dict[str, str] = {}
    for i in range(0, len(unique), 500):
        chunk = unique[i : i + 500]
        placeholders = ",".join("?" for _ in chunk)
        rows = conn.execute(
            f"SELECT DISTINCT artist_key, display_artist FROM song_artists WHERE artist_key IN ({placeholders})",
            chunk,
        ).fetchall()
        for r in rows:
            ak = str(r["artist_key"])
            da = str(r["display_artist"])
            best[ak] = prefer_artist_display_name(best.get(ak, ""), da)
    return best