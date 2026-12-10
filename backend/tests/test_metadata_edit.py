import shutil
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
from mutagen.id3 import ID3, TIT2, TPE1, TALB, TXXX

from app.routes import songs
from app.services.catalog import record as catalog_record
from app.services.core.paths import configure_environment, run_ffmpeg
from app.services.media.tagging import get_basic_tag, read_tags, write_tags

configure_environment()

# Minimal valid MPEG1 Layer3 128kbps 44.1kHz stereo frames so mutagen.mp3.MP3 recognizes test files.
_SILENT_MP3_FRAME = (b"\xff\xfb\x90\x00" + b"\x00" * 413) * 4


def make_song(root: Path, artist: str, album: str, title: str) -> Path:
    directory = root / artist / album / title
    (directory / "stems").mkdir(parents=True)
    for path, tag_title in [
        (directory / "master.mp3", title),
        (directory / "stems" / f"{title} (Vocals).mp3", f"{title} (Vocals)"),
    ]:
        path.write_bytes(_SILENT_MP3_FRAME)
        tags = ID3()
        tags.add(TIT2(encoding=3, text=[tag_title]))
        tags.add(TPE1(encoding=3, text=[artist]))
        tags.add(TALB(encoding=3, text=[album]))
        tags.save(path)
    return directory


class MetadataEditTests(unittest.TestCase):
    def test_reads_and_edits_musical_key_tags(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "key.mp3"
            path.write_bytes(_SILENT_MP3_FRAME)
            tags = ID3()
            tags.add(TXXX(encoding=3, desc="INITIALKEY", text=["F"]))
            tags.save(path)

            self.assertEqual(read_tags(path)["musical_key"], "F")
            write_tags(path, {"musical_key": "F#"})
            updated = ID3(path)
            self.assertEqual(updated.get("TKEY").text[0], "F#")
            self.assertFalse(updated.getall("TXXX"))
            self.assertEqual(read_tags(path)["musical_key"], "F#")

    def test_move_reuses_album_and_removes_only_empty_old_parents(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            old = make_song(root, "Artist", "Album", "Song")
            other = make_song(root, "New", "Album", "Existing")
            target = songs._apply_metadata(
                ("Artist", "Album", "Song"),
                old,
                root,
                0,
                ("New", "Album", "New_Song"),
                {"genre": "Pop", "replaygain_track_gain": -3.2},
                ("New", "Album", "New:Song"),
            )
            self.assertTrue(other.exists())
            self.assertFalse((root / "Artist").exists())
            self.assertEqual(get_basic_tag(target / "master.mp3", "title"), "New:Song")
            self.assertEqual(
                get_basic_tag(target / "stems" / "Song (Vocals).mp3", "title"),
                "New:Song (Vocals)",
            )
            self.assertEqual(read_tags(target / "master.mp3")["genre"], "Pop")
            self.assertEqual(read_tags(target / "master.mp3")["replaygain_track_gain"], -3.2)

    def test_does_not_remove_nonempty_old_parent_or_overwrite_destination(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            old = make_song(root, "Artist", "Album", "Song")
            sibling = make_song(root, "Artist", "Album", "Sibling")
            destination = make_song(root, "Other", "Album", "Song")
            with self.assertRaises(HTTPException) as error:
                songs._apply_metadata(
                    ("Artist", "Album", "Song"), old, root, 0, ("Other", "Album", "Song"), {}
                )
            self.assertEqual(error.exception.status_code, 409)
            self.assertTrue(old.exists())
            self.assertTrue(destination.exists())
            songs._apply_metadata(
                ("Artist", "Album", "Song"), old, root, 0, ("Other", "Album", "Moved"), {}
            )
            self.assertTrue(sibling.exists())
            self.assertTrue((root / "Artist" / "Album").exists())

    def test_tag_failure_restores_every_file_and_does_not_move(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            old = make_song(root, "Artist", "Album", "Song")
            before = {path: path.read_bytes() for path in old.rglob("*.mp3")}
            original = songs.write_tags
            calls = 0

            def failing_write(path, updates):
                nonlocal calls
                calls += 1
                original(path, updates)
                if calls == 2:
                    raise OSError("disk error")

            with patch.object(songs, "write_tags", side_effect=failing_write):
                with self.assertRaisesRegex(OSError, "disk error"):
                    songs._apply_metadata(
                        ("Artist", "Album", "Song"),
                        old,
                        root,
                        0,
                        ("New", "Album", "Song"),
                        {"genre": "Pop"},
                    )
            self.assertEqual({path: path.read_bytes() for path in before}, before)
            self.assertFalse((root / "New").exists())


@unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg is required")
class MetadataEndpointTests(unittest.IsolatedAsyncioTestCase):
    async def test_flac_musical_key_round_trip(self):
        with tempfile.TemporaryDirectory() as temp:
            audio = Path(temp) / "key.flac"
            run_ffmpeg(
                [
                    "-v",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=duration=0.1",
                    "-c:a",
                    "flac",
                    "-y",
                    str(audio),
                ]
            )

            write_tags(audio, {"musical_key": "C#m"})

            self.assertEqual(read_tags(audio)["musical_key"], "C#m")

    async def test_saved_metadata_is_returned_and_read_from_the_moved_song(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            old = root / "Artist" / "Album" / "Song"
            old.mkdir(parents=True)
            audio = old / "master.mp3"
            run_ffmpeg(
                ["-v", "error", "-f", "lavfi", "-i", "sine=duration=0.1", "-y", str(audio)]
            )
            write_tags(audio, {"artist": "Artist", "album": "Album", "title": "Song"})

            def read_song(artist, album, title, base_url):
                path = root / artist / album / title
                rec = catalog_record.build_song_record(path, root, 0, artist, album, title)
                record_dict = rec[0] if isinstance(rec, tuple) else rec
                return catalog_record.absolutize(record_dict, base_url)

            with (
                patch.object(songs, "_locate", return_value=(old, root, 0)),
                patch.object(
                    songs.queue_manager, "update_processed_song_metadata", new=AsyncMock()
                ),
                patch.object(songs.playlists, "rename_song"),
                patch.object(songs.library, "invalidate"),
                patch.object(songs.library, "get_song", side_effect=read_song),
            ):
                result = await songs.update_song_metadata(
                    SimpleNamespace(base_url="http://localhost/"),
                    "Artist",
                    "Album",
                    "Song",
                    songs.SongMetadataRequest(
                        artist="New Artist",
                        album="New Album",
                        title="New:Title",
                        genre="Pop",
                        musical_key="F",
                        replaygain_track_gain=-4.5,
                    ),
                )
            self.assertEqual(result["title"], "New_Title")
            self.assertEqual(result["display_title"], "New:Title")
            self.assertEqual(result["genre"], "Pop")
            self.assertEqual(result["musical_key"], "F")
            self.assertEqual(result["replaygain_track_gain"], -4.5)
            self.assertFalse(old.exists())
            self.assertFalse((root / "Artist").exists())
            self.assertTrue((root / "New Artist" / "New Album" / "New_Title" / "master.mp3").exists())
