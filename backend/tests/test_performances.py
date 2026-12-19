"""Tests for SQLite singer_performances migration, history persistence, and clean tessitura gating."""
from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.services.catalog.db import core as db_core
from app.services.catalog.db import performances as perf_db
from app.services.config import profiles as profile_service


@pytest.fixture()
def isolated_db(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_file = tmp_path / "kanta_test.db"
    profiles_file = tmp_path / "profiles.json"

    # Close any existing connection on this thread and reset schema state cleanly.
    db_core.close_thread_conn()
    monkeypatch.setattr(db_core, "DB_PATH", db_file)
    monkeypatch.setattr(db_core, "_schema_initialized", False)
    monkeypatch.setattr(profile_service, "PROFILES_FILE", profiles_file)

    yield db_file, profiles_file

    db_core.close_all_conns()


def _high_conf_bins(midis=(52, 55, 57, 60, 62), ms=2500, acc=90.0, stab=88.0, conf=0.88):
    return [
        {
            "midi": m,
            "ms": ms,
            "acc": acc,
            "stab": stab,
            "confidence": conf,
            "high_confidence": True,
            "recovered": False,
            "harmony": False,
        }
        for m in midis
    ]


def test_additive_migration_preserves_existing_songs_table(isolated_db):
    db_file, _ = isolated_db
    # Seed a pre-Phase-3 SQLite database with an existing songs row.
    raw = sqlite3.connect(str(db_file))
    raw.executescript(
        """
        CREATE TABLE catalog_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO catalog_meta(key, value) VALUES ('schema_version', '7');
        CREATE TABLE songs (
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
        INSERT INTO songs (
            path, root_index, root_path, artist, album, title,
            artist_ci, album_ci, title_ci,
            display_title, display_artist, display_album,
            title_norm, artist_norm, album_norm,
            signature, record_json
        ) VALUES (
            '/music/a', 0, '/music', 'A', 'B', 'Song',
            'a', 'b', 'song', 'Song', 'A', 'B', 'song', 'a', 'b', 'sig1', '{}'
        );
        """
    )
    raw.commit()
    raw.close()

    conn = db_core.get_conn()
    # Existing row preserved untouched.
    row = conn.execute("SELECT title FROM songs WHERE path = '/music/a'").fetchone()
    assert row is not None and row["title"] == "Song"
    # New table created and schema version bumped to 8.
    tables = {r["name"] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
    assert "singer_performances" in tables
    assert int(db_core.get_meta("schema_version") or 0) == db_core.SCHEMA_VERSION


def test_performance_history_bests_and_clean_tessitura_gating(isolated_db):
    client = TestClient(app)

    # Tier 4 bins are strictly stripped.
    assert perf_db.sanitize_semitone_bins(_high_conf_bins(), reference_tier=4) == []

    # Low-confidence, recovered, and harmony bins are stripped on Tier 2/3.
    noisy_bins = [
        {"midi": 60, "ms": 4000, "acc": 95, "stab": 92, "confidence": 0.62, "high_confidence": True},
        {"midi": 62, "ms": 4000, "acc": 95, "stab": 92, "confidence": 0.88, "recovered": True},
        {"midi": 64, "ms": 4000, "acc": 95, "stab": 92, "confidence": 0.88, "harmony": True},
        {"midi": 65, "ms": 4000, "acc": 95, "stab": 92, "confidence": 0.88, "high_confidence": False},
        {"midi": 55, "ms": 4000, "acc": 92, "stab": 90, "confidence": 0.85, "high_confidence": True},
    ]
    cleaned = perf_db.sanitize_semitone_bins(noisy_bins, reference_tier=2)
    assert [b["midi"] for b in cleaned] == [55]

    # Save 3 noisy Tier-2 performances -> must NEVER compute learned_tessitura.
    for _ in range(3):
        resp = client.post(
            "/api/performances",
            json={
                "singer_id": "noisy-singer",
                "song_key": "Artist::Album::WideChorus",
                "score": 84,
                "pitch_accuracy": 85,
                "tone_stability": 82,
                "timing_phrasing": 80,
                "dynamics_range": 86,
                "key_shift": 0,
                "difficulty": "casual",
                "reference_tier": 2,
                "scorable_ms": 60000,
                "semitone_bins": [
                    {"midi": m, "ms": 3000, "acc": 90, "stab": 88, "confidence": 0.55, "high_confidence": False}
                    for m in (50, 52, 54, 57, 59)
                ],
            },
        )
        assert resp.status_code == 200
        assert resp.json()["learned_tessitura"] is None

    # Save a manual profile and verify 3 high-confidence performances learn tessitura without mutating profiles.json.
    _, profiles_file = isolated_db
    manual_profile = {
        "id": "singer-1",
        "name": "Alex",
        "accentColor": "#4a8f8c",
        "voiceType": "Baritone",
        "minHz": 98.0,
        "maxHz": 392.0,
        "minNote": "G2",
        "maxNote": "G4",
        "tessituraMinHz": 130.81,
        "tessituraMaxHz": 329.63,
    }
    profile_service.upsert_profile(manual_profile)

    scores = [78, 86, 82]
    last_data = None
    for idx, sc in enumerate(scores):
        resp = client.post(
            "/api/performances",
            json={
                "singer_id": "singer-1",
                "song_key": "Artist::Album::Track1",
                "display_title": "Track 1",
                "display_artist": "Artist",
                "score": sc,
                "pitch_accuracy": sc + 2,
                "tone_stability": sc,
                "timing_phrasing": sc - 2,
                "dynamics_range": 80,
                "key_shift": -1,
                "difficulty": "standard",
                "reference_tier": 1 if idx == 0 else 2,
                "scorable_ms": 45000,
                "semitone_bins": _high_conf_bins(),
            },
        )
        assert resp.status_code == 200
        last_data = resp.json()
        if idx == 0:
            assert last_data["is_new_best"] is True
            assert last_data["best_score"] == 78
        elif idx == 1:
            assert last_data["is_new_best"] is True
            assert last_data["best_score"] == 86
        else:
            assert last_data["is_new_best"] is False
            assert last_data["best_score"] == 86

    assert last_data is not None
    learned = last_data["learned_tessitura"]
    assert learned is not None
    assert learned["performance_count"] == 3
    assert 0.0 < learned["blend_weight"] <= 0.45
    assert learned["min_hz"] < learned["max_hz"]

    hist = client.get("/api/performances/singer/singer-1").json()
    assert len(hist["history"]) == 3
    assert hist["bests"]["Artist::Album::Track1"]["best_score"] == 86
    assert hist["bests"]["Artist::Album::Track1"]["play_count"] == 3

    bests = client.get("/api/performances/singer/singer-1/bests").json()
    assert bests["bests"]["Artist::Album::Track1"]["best_score"] == 86
    assert bests["learned_tessitura"] is not None

    # GET /api/profiles enriches learned tessitura dynamically while keeping profiles.json manual limits intact.
    api_profiles = client.get("/api/profiles").json()
    alex = next(p for p in api_profiles if p["id"] == "singer-1")
    assert alex["minHz"] == 98.0
    assert alex["maxHz"] == 392.0
    assert alex["tessituraMinHz"] == 130.81
    assert alex["tessituraMaxHz"] == 329.63
    assert alex["learnedTessituraMinHz"] == learned["min_hz"]
    assert alex["learnedTessituraMaxHz"] == learned["max_hz"]
    assert alex["learnedTessituraWeight"] == learned["blend_weight"]

    stored_raw = json.loads(profiles_file.read_text(encoding="utf-8"))
    assert "learnedTessituraMinHz" not in stored_raw[0]
    assert stored_raw[0]["tessituraMinHz"] == 130.81
