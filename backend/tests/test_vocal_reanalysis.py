import json
import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from fastapi import Request

from app.routes import song_analysis, tasks as task_routes
from app.services.analysis.batch import (
    analysis as batch_analysis,
    metadata as batch_metadata,
    registry as batch_registry,
)
from app.services.catalog import service as library_service
from app.services.catalog.db import queries as catalog_queries
from app.services.config.model_registry import KARAOKE_MDX_MODEL
from app.services.separation import runtime as sep_runtime
from app.tasks import pause_events, tasks_db


class VocalReanalysisTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.song = self.root / "Artist" / "Album" / "Song"
        self.stems = self.song / "stems"
        self.stems.mkdir(parents=True)
        self.vocal = self.stems / "Song (Vocals).mp3"
        self.vocal.write_bytes(b"vocal stem")
        self.task_ids = set()

    def tearDown(self):
        for task_id in self.task_ids:
            tasks_db.pop(task_id, None)
            pause_events.pop(task_id, None)
        batch_registry._active_by_kind.pop("analysis", None)
        self.tmp.cleanup()

    @staticmethod
    def request() -> Request:
        return Request(
            {
                "type": "http",
                "http_version": "1.1",
                "method": "POST",
                "scheme": "http",
                "path": "/",
                "raw_path": b"/",
                "query_string": b"",
                "headers": [],
                "server": ("testserver", 80),
                "client": ("testclient", 1),
                "root_path": "",
            }
        )

    def register_task(self, task_id: str) -> None:
        self.task_ids.add(task_id)
        tasks_db[task_id] = {
            "task_id": task_id,
            "status": "pending",
            "progress": 0,
            "cancel_requested": False,
        }
        pause_events[task_id] = threading.Event()

    async def test_batch_start_uses_existing_status_and_cancel_routes(self):
        started_ev = threading.Event()
        release_ev = threading.Event()
        captured: list[tuple] = []

        def fake_spawn(task_id, fn, *args, **kwargs):
            started_ev.set()
            captured.append((task_id, fn, args))

        with patch.object(song_analysis, "spawn_thread_task", side_effect=fake_spawn):
            started = await song_analysis.start_library_reanalysis(
                song_analysis.BatchSongAnalysisOptions()
            )
            task_id = started["task_id"]
            self.task_ids.add(task_id)
            self.assertTrue(started_ev.is_set())

            cancelled = task_routes.cancel_task(task_id)
            self.assertEqual(cancelled["status"], "cancelling")
            release_ev.set()

        status = task_routes.get_task_status(task_id)
        self.assertEqual(status["status"], "cancelling")
        self.assertTrue(status["cancel_requested"])

    async def test_single_track_analysis_returns_updated_manifest(self):
        vocal_range = {"min_hz": 100.0, "max_hz": 300.0}
        manifest = {"title": "Song", "vocal_min_hz": 100.0}
        with (
            patch.object(song_analysis, "_locate", return_value=(self.song, self.root, 0)) as locate,
            patch.object(song_analysis, "_run_single_song_vocals", return_value=vocal_range) as analyze,
            patch.object(song_analysis.library, "invalidate") as invalidate,
            patch.object(song_analysis.library, "get_song", return_value=manifest),
        ):
            result = await song_analysis.analyze_song_vocal_range(
                self.request(),
                "Artist",
                "Album",
                "Song",
                song_analysis.SongAnalysisOptions(),
            )

        locate.assert_called_once_with("Artist", "Album", "Song")
        analyze.assert_called_once()
        invalidate.assert_called_once_with(self.song)
        self.assertEqual(result["vocal_range"], vocal_range)
        self.assertEqual(result["song"], manifest)

    async def test_single_track_key_and_bpm_analysis_returns_updated_manifest(self):
        master = self.song / "master.mp3"
        master.write_bytes(b"master")
        analysis = {
            "musical_key": "D",
            "musical_key_mode": "Major",
            "camelot_key": "10B",
            "bpm": 120,
        }
        manifest = {"title": "Song", "musical_key": "D", "bpm": 120}
        options = song_analysis.SongAnalysisOptions(
            vocal_range=False, musical_key=True, bpm=True
        )
        with (
            patch.object(song_analysis, "_locate", return_value=(self.song, self.root, 0)),
            patch.object(
                song_analysis, "analyze_and_save_track_metadata", return_value=analysis
            ) as analyze,
            patch.object(song_analysis.library, "invalidate") as invalidate,
            patch.object(song_analysis.library, "get_song", return_value=manifest),
        ):
            result = await song_analysis.analyze_song_vocal_range(
                self.request(), "Artist", "Album", "Song", options
            )

        analyze.assert_called_once()
        invalidate.assert_called_once_with(self.song)
        self.assertEqual(result["analysis"], analysis)
        self.assertEqual(result["song"], manifest)

    def test_lead_vocal_stem_is_preferred_over_combined_vocal_stem(self):
        lead = self.stems / "Song (Lead Vocals).mp3"
        lead.write_bytes(b"lead vocal stem")

        primary, fallback, _backing = batch_analysis.find_vocal_stems(self.song)
        self.assertEqual(primary, lead)
        self.assertEqual(fallback, self.vocal)

    def test_batch_missing_only_skips_existing_key_and_bpm(self):
        (self.song / ".kanta.json").write_text(
            json.dumps({"musical_key": "C", "bpm": 100}),
            encoding="utf-8",
        )
        self.register_task("missing-audio-fields")
        with (
            patch.object(
                batch_analysis.library,
                "list_analysis_records",
                return_value=[
                    {"path": str(self.song), "title": "Song", "musical_key": "C", "bpm": 100},
                ],
            ) as list_records,
            patch.object(batch_analysis, "analyze_and_save_track_metadata") as analyze,
        ):
            batch_analysis.run_library_reanalysis(
                "missing-audio-fields",
                vocal_range=False,
                musical_key=True,
                bpm=True,
                replaygain=False,
                missing_only=True,
                source_scope="studio",
            )

        list_records.assert_called_once_with(source_scope="studio")
        analyze.assert_not_called()
        self.assertEqual(tasks_db["missing-audio-fields"]["status"], "completed")
        self.assertEqual(tasks_db["missing-audio-fields"]["result"]["skipped"], 1)

    def test_batch_cancels_immediately_during_scan(self):
        self.register_task("cancel-scan")
        tasks_db["cancel-scan"]["cancel_requested"] = True
        records = [
            {"path": str(self.song), "title": f"Song {i}", "is_midi_only": True}
            for i in range(600)
        ]
        with (
            patch.object(batch_analysis.library, "list_analysis_records", return_value=records),
            patch.object(batch_analysis, "_analyze_midi_only_vocal_range") as analyze_midi,
        ):
            batch_analysis.run_library_reanalysis(
                "cancel-scan",
                vocal_range=True,
                musical_key=False,
                bpm=False,
                replaygain=False,
                missing_only=False,
            )

        analyze_midi.assert_not_called()
        self.assertEqual(tasks_db["cancel-scan"]["status"], "cancelled")

    def test_transient_analysis_separator_defaults_to_fast_mdx(self):
        fake_sep = MagicMock()
        with (
            patch.object(sep_runtime, "create_separator", return_value=fake_sep) as create_sep,
            patch.object(sep_runtime, "get_separation_quality", return_value="balanced"),
            patch.object(sep_runtime, "log_loaded_model"),
        ):
            sep = sep_runtime.create_analysis_karaoke_separator(self.root)

        self.assertIs(sep, fake_sep)
        create_sep.assert_called_once()
        self.assertEqual(create_sep.call_args.args[1], "fast")
        fake_sep.load_model.assert_called_once_with(KARAOKE_MDX_MODEL)

    async def test_single_song_upgrade_reports_duplicate_queue_item(self):
        dup = SimpleNamespace(id="existing-queue-id")
        manifest = {"title": "Song"}
        with (
            patch.object(song_analysis, "_locate", return_value=(self.song, self.root, 0)),
            patch.object(song_analysis.library, "lookup", return_value={"title": "Song"}),
            patch.object(song_analysis.library, "get_song", return_value=manifest),
            patch.object(song_analysis.queue_manager, "add_karaoke_upgrade_item", return_value=dup),
        ):
            result = await song_analysis.analyze_song_vocal_range(
                self.request(),
                "Artist",
                "Album",
                "Song",
                song_analysis.SongAnalysisOptions(vocal_range=False, save_karaoke_stems=True),
            )

        self.assertTrue(result["upgrade_queued"])
        self.assertTrue(result["upgrade_already_queued"])
        self.assertEqual(result["upgrade_task_id"], "existing-queue-id")

    def test_compute_stats_sql_includes_studio_scoped_fields(self):
        conn = sqlite3.connect(":memory:")
        conn.row_factory = sqlite3.Row
        conn.executescript(
            """
            CREATE TABLE songs (
                path TEXT PRIMARY KEY,
                root_path TEXT,
                album_norm TEXT,
                album_group_key TEXT,
                is_duet INTEGER,
                duration_seconds REAL,
                dir_bytes INTEGER,
                lyrics_level TEXT,
                vocal_min_hz REAL,
                vocal_max_hz REAL,
                has_vocal_profile INTEGER,
                has_melody_guide INTEGER,
                has_midi_karaoke INTEGER,
                is_midi_only INTEGER,
                musical_key TEXT,
                bpm REAL,
                replaygain_track_gain REAL,
                has_complete_stems INTEGER,
                cover_url TEXT,
                audio_format TEXT,
                record_json TEXT
            );
            CREATE TABLE song_artists (song_path TEXT, artist_key TEXT);
            INSERT INTO songs VALUES
              ('s1', '/studio', 'alb', 'a:alb', 0, 180, 1000, 'word', 100, 300, 1, 0, 0, 0, 'Am', 120, -6.5, 1, '/c1', 'flac', '{"stems":[{"name":"Song (Lead Vocals).flac"}]}'),
              ('s2', '/studio', 'alb2', 'a:alb2', 0, 200, 2000, 'line', 110, 320, 0, 0, 0, 0, NULL, NULL, NULL, 1, NULL, 'mp3', '{"stems":[{"name":"Song (Vocals).mp3"}]}'),
              ('m1', '/midi', 'midi karaoke', 'm:mk', 0, 150, 100, 'word', 90, 280, 0, 1, 1, 1, NULL, 110, NULL, 0, NULL, 'midi', '{}');
            INSERT INTO song_artists VALUES ('s1', 'a'), ('s2', 'a'), ('m1', 'm');
            """
        )
        with patch.object(catalog_queries, "get_conn", return_value=conn):
            stats = catalog_queries.compute_stats_sql([(0, "/studio", True)], (1, "/midi", True))

        self.assertEqual(stats["total_songs"], 3)
        self.assertEqual(stats["studio_lyrics"], {"word": 1, "line": 1, "none": 0})
        self.assertEqual(stats["analysis"]["studio_musical_key"], 1)
        self.assertEqual(stats["analysis"]["studio_bpm"], 1)
        self.assertEqual(stats["analysis"]["studio_vocal_profile"], 1)
        self.assertEqual(stats["analysis"]["studio_karaoke_3stem"], 1)
        self.assertEqual(stats["health"]["studio_missing_covers"], 1)
        self.assertEqual(stats["health"]["missing_covers"], 2)
        conn.close()

    def _make_analysis_sqlite_conn(self) -> sqlite3.Connection:
        conn = sqlite3.connect(":memory:", check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.executescript(
            """
            CREATE TABLE songs (
                path TEXT PRIMARY KEY,
                root_path TEXT,
                artist TEXT,
                album TEXT,
                title TEXT,
                artist_ci TEXT,
                album_ci TEXT,
                title_ci TEXT,
                display_artist TEXT,
                display_album TEXT,
                display_title TEXT,
                lyrics_level TEXT,
                has_audio_stems INTEGER,
                has_complete_stems INTEGER,
                has_midi_karaoke INTEGER,
                is_midi_only INTEGER,
                has_vocal_profile INTEGER,
                vocal_min_hz REAL,
                vocal_max_hz REAL,
                musical_key TEXT,
                bpm REAL,
                replaygain_track_gain REAL,
                cover_url TEXT,
                genre TEXT,
                year INTEGER,
                track_number INTEGER,
                disc_number INTEGER,
                album_artist TEXT,
                language TEXT,
                duration_seconds REAL
            );
            """
        )
        conn.executemany(
            "INSERT INTO songs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            [
                (
                    str(self.song),
                    str(self.root),
                    "Artist",
                    "Album",
                    "Song",
                    "artist",
                    "album",
                    "song",
                    "Artist",
                    "Album",
                    "Song",
                    "word",
                    1,
                    1,
                    0,
                    0,
                    1,
                    100.0,
                    300.0,
                    "Am",
                    120.0,
                    -6.5,
                    "/cover.jpg",
                    "Pop",
                    2020,
                    3,
                    1,
                    "Artist",
                    "English",
                    180.0,
                ),
                (
                    str(self.root / "MIDI" / "Track"),
                    str(self.root),
                    "MidiArtist",
                    "MIDI Karaoke",
                    "Track",
                    "midiartist",
                    "midi karaoke",
                    "track",
                    "MidiArtist",
                    "MIDI Karaoke",
                    "Track",
                    "none",
                    0,
                    0,
                    1,
                    1,
                    0,
                    90.0,
                    280.0,
                    None,
                    110.0,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    150.0,
                ),
            ],
        )
        return conn

    async def test_list_analysis_records_and_batch_routes_end_to_end(self):
        conn = self._make_analysis_sqlite_conn()
        self.register_task("e2e-lyrics")
        self.register_task("e2e-metadata")
        try:
            with (
                patch.object(catalog_queries, "get_conn", return_value=conn),
                patch.object(library_service, "_ensure_roots_initialized", return_value=[str(self.root)]),
                patch.object(song_analysis.queue_manager, "add_karaoke_upgrade_item", return_value=None) as enqueue,
            ):
                studio_rows = library_service.list_analysis_records(source_scope="studio")
                midi_rows = library_service.list_analysis_records(source_scope="midi")
                all_rows = library_service.list_analysis_records(source_scope="all")

                self.assertEqual(len(studio_rows), 1)
                self.assertEqual(len(midi_rows), 1)
                self.assertEqual(len(all_rows), 2)
                self.assertEqual(studio_rows[0]["track_number"], 3)
                self.assertEqual(studio_rows[0]["disc_number"], 1)
                self.assertEqual(studio_rows[0]["musical_key"], "Am")
                self.assertEqual(studio_rows[0]["bpm"], 120.0)
                self.assertEqual(studio_rows[0]["replaygain_track_gain"], -6.5)

                reanalyze_res = await song_analysis.start_library_reanalysis(
                    song_analysis.BatchSongAnalysisOptions(
                        vocal_range=False,
                        save_karaoke_stems=True,
                        source_scope="studio",
                    )
                )
                self.task_ids.add(reanalyze_res["task_id"])
                self.assertEqual(reanalyze_res["status"], "completed")
                self.assertEqual(reanalyze_res["queued_upgrades"], 1)
                enqueue.assert_called_once()

                # Batch lyrics on studio scope skips the already word-synced studio track and ignores MIDI.
                batch_metadata._run_batch_lyrics("e2e-lyrics", "missing", False, None, "studio")
                self.assertEqual(tasks_db["e2e-lyrics"]["status"], "completed")
                self.assertEqual(tasks_db["e2e-lyrics"]["total"], 0)

                # Batch metadata on studio scope sees track_number & disc_number so missing_only skips without network.
                with patch.object(batch_metadata, "lookup_itunes_track") as lookup_mock:
                    batch_metadata._run_batch_metadata(
                        "e2e-metadata",
                        ["track_number", "disc_number", "genre", "year", "cover"],
                        "missing_only",
                        True,
                        None,
                        "studio",
                    )
                lookup_mock.assert_not_called()
                self.assertEqual(tasks_db["e2e-metadata"]["status"], "completed")
                self.assertEqual(tasks_db["e2e-metadata"]["skipped"], 1)
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()
