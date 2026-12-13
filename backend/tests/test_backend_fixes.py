import os
import stat
import tempfile
import threading
import unittest
import zipfile
from pathlib import Path
from unittest.mock import MagicMock, patch

from mutagen.id3 import ID3, TALB, TIT2, TPE1

from app.services.analysis.batch.analysis import _KaraokeSplitterPool
from app.services.analysis.batch.metadata import _apply_single_metadata_change
from app.services.catalog import db as catalog_db, service as catalog
from app.services.catalog.db import core as catalog_db_core
from app.services.core import archive_extract, fsutil, power_guard
from app.services.lyrics.service import get_lyrics_offset_ms, save_lyrics_offset_ms
from app.services.media.tagging import get_basic_tag
from app.services.midi.language import detect_midi_specialty_genre

_SILENT_MP3_FRAME = (b"\xff\xfb\x90\x00" + b"\x00" * 413) * 4


def _make_mp3_song(root: Path, artist: str, album: str, title: str) -> Path:
    song_dir = root / artist / album / title
    (song_dir / "stems").mkdir(parents=True, exist_ok=True)
    for path, tag_title in [
        (song_dir / "master.mp3", title),
        (song_dir / "stems" / f"{title} (Vocals).mp3", f"{title} (Vocals)"),
        (song_dir / "stems" / f"{title} (Instrumental).mp3", f"{title} (Instrumental)"),
    ]:
        path.write_bytes(_SILENT_MP3_FRAME)
        tags = ID3()
        tags.add(TIT2(encoding=3, text=[tag_title]))
        tags.add(TPE1(encoding=3, text=[artist]))
        tags.add(TALB(encoding=3, text=[album]))
        tags.save(path)
    return song_dir


class BackendLeakAndBugFixTests(unittest.TestCase):
    def test_rescan_now_skips_unchanged_songs_and_closes_thread_conn(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "library"
            midi_root = Path(tmp) / "midi"
            db_path = Path(tmp) / "test_kanta.db"
            _make_mp3_song(root, "Artist A", "Album A", "Track One")

            orig_db_path = catalog_db_core.DB_PATH
            orig_schema_init = catalog_db_core._schema_initialized
            try:
                catalog_db_core.close_all_conns()
                catalog_db_core.DB_PATH = db_path
                catalog_db_core._schema_initialized = False

                with (
                    patch.object(catalog, "all_indexed_roots", return_value=[(0, root)]),
                    patch("app.services.catalog.record.get_output_dirs", return_value=[root]),
                    patch("app.services.catalog.record.get_midi_library_dir", return_value=midi_root),
                ):
                    count = catalog.rescan_now()
                    self.assertEqual(count, 1)

                    sig_index = catalog_db.load_signature_index_for_root(root.resolve())
                    self.assertEqual(len(sig_index), 1)

                    with patch.object(
                        catalog,
                        "_build_song_record",
                        side_effect=AssertionError("unchanged track must not rebuild record"),
                    ):
                        second_count = catalog.rescan_now()
                        self.assertEqual(second_count, 1)

                    # Short-lived rescan threads close their tracked connection cleanly.
                    before = len(catalog_db_core._open_conns)
                    catalog.schedule_refresh(force=True)
                    deadline = threading.Event()
                    while catalog.is_scanning():
                        deadline.wait(0.02)
                    self.assertLessEqual(len(catalog_db_core._open_conns), before)
            finally:
                catalog_db_core.close_all_conns()
                catalog_db_core.DB_PATH = orig_db_path
                catalog_db_core._schema_initialized = orig_schema_init

    def test_keep_system_awake_refcount_is_per_thread(self) -> None:
        calls: list[tuple[int, bool]] = []
        entered_a = threading.Event()
        entered_b = threading.Event()
        exited_b = threading.Event()

        def fake_set(keep_awake: bool) -> None:
            calls.append((threading.get_ident(), keep_awake))

        with patch.object(power_guard, "_set_windows_execution_state", side_effect=fake_set):
            def worker_a() -> None:
                with power_guard.keep_system_awake():
                    entered_a.set()
                    exited_b.wait(timeout=2.0)

            def worker_b() -> None:
                entered_a.wait(timeout=2.0)
                with power_guard.keep_system_awake():
                    entered_b.set()
                exited_b.set()

            ta = threading.Thread(target=worker_a)
            tb = threading.Thread(target=worker_b)
            ta.start()
            tb.start()
            ta.join(timeout=3.0)
            tb.join(timeout=3.0)

            self.assertEqual([c for c in calls if c[0] == ta.ident], [(ta.ident, True), (ta.ident, False)])
            self.assertEqual([c for c in calls if c[0] == tb.ident], [(tb.ident, True), (tb.ident, False)])

    def test_archive_extract_does_not_bypass_zip_limit(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            zpath = Path(tmp) / "bomb.zip"
            dest = Path(tmp) / "out"
            with zipfile.ZipFile(zpath, "w") as zf:
                zf.writestr("a.txt", b"hello")
                zf.writestr("b.txt", b"world")

            with patch.object(
                archive_extract,
                "_run_external_extractor",
                side_effect=AssertionError("external extractor must not bypass size/file limits"),
            ):
                with self.assertRaises(RuntimeError):
                    archive_extract.extract_archive_to_dir(zpath, dest, max_files=1)

    def test_bislish_midi_specialty_genre_returns_visayan(self) -> None:
        self.assertEqual(detect_midi_specialty_genre("", language="Bislish"), "Visayan")
        self.assertEqual(detect_midi_specialty_genre("", language="English / Bislish"), "Visayan")

    def test_batch_metadata_title_edit_preserves_stem_suffixes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            song_dir = _make_mp3_song(Path(tmp), "Artist", "Album", "Old Song")
            client = MagicMock()
            applied = _apply_single_metadata_change(song_dir, {"title": "New Song"}, client)
            self.assertTrue(applied)
            self.assertEqual(get_basic_tag(song_dir / "master.mp3", "title"), "New Song")
            self.assertEqual(
                get_basic_tag(song_dir / "stems" / "Old Song (Vocals).mp3", "title"),
                "New Song (Vocals)",
            )
            self.assertEqual(
                get_basic_tag(song_dir / "stems" / "Old Song (Instrumental).mp3", "title"),
                "New Song (Instrumental)",
            )

    def test_splitter_pool_release_destroys_when_separation_active(self) -> None:
        pool = _KaraokeSplitterPool(1, "test-model", "standard")
        pool._created = 1
        sep = object()
        try:
            with (
                patch("app.services.analysis.batch.analysis.separator_service.is_separation_active", return_value=True),
                patch("app.services.analysis.batch.analysis.separator_service._release_separator_memory") as rel_mock,
            ):
                pool.release(sep)
                self.assertEqual(pool._created, 0)
                self.assertTrue(pool._pool.empty())
                rel_mock.assert_called_once_with(sep)
        finally:
            pool.close_all()

    def test_ensure_marker_file_handles_missing_and_readonly_marker(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            marker = Path(tmp) / "lyrics" / ".custom"
            fsutil.ensure_marker_file(marker)
            self.assertTrue(marker.exists())
            os.chmod(marker, stat.S_IREAD)
            try:
                # Re-ensuring an already-present read-only marker must not fail.
                fsutil.ensure_marker_file(marker)
            finally:
                os.chmod(marker, stat.S_IWRITE | stat.S_IREAD)

    def test_save_lyrics_offset_and_write_text_atomic_overwrite_readonly_targets(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lyrics_dir = Path(tmp) / "lyrics"
            lyrics_dir.mkdir(parents=True, exist_ok=True)
            timing = lyrics_dir / "timing.json"
            timing.write_text('{"offset_ms": 0}\n', encoding="utf-8")
            os.chmod(timing, stat.S_IREAD)

            ttml = lyrics_dir / "song.ttml"
            ttml.write_text("<tt>old</tt>", encoding="utf-8")
            os.chmod(ttml, stat.S_IREAD)

            saved = save_lyrics_offset_ms(lyrics_dir, 250)
            self.assertEqual(saved, 250)
            self.assertEqual(get_lyrics_offset_ms(lyrics_dir), 250)

            fsutil.write_text_atomic(ttml, "<tt>new</tt>")
            self.assertEqual(ttml.read_text(encoding="utf-8"), "<tt>new</tt>")


if __name__ == "__main__":
    unittest.main()
