import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import Request

from app.routes import song_analysis, tasks as task_routes
from app.services.analysis.batch import analysis as batch_analysis, registry as batch_registry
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
                "list_songs",
                return_value=[
                    {"path": str(self.song), "title": "Song", "musical_key": "C", "bpm": 100},
                ],
            ),
            patch.object(batch_analysis, "analyze_and_save_track_metadata") as analyze,
        ):
            batch_analysis.run_library_reanalysis(
                "missing-audio-fields",
                vocal_range=False,
                musical_key=True,
                bpm=True,
                replaygain=False,
                missing_only=True,
            )

        analyze.assert_not_called()
        self.assertEqual(tasks_db["missing-audio-fields"]["status"], "completed")
        self.assertEqual(tasks_db["missing-audio-fields"]["result"]["skipped"], 1)


if __name__ == "__main__":
    unittest.main()
