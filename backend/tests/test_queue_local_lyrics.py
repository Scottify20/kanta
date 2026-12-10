import io
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException, Request, UploadFile

from app.routes import queue
from app.services.lyrics import service as lyrics
from app.services.separation.pipeline import _merge_input_lyrics
from app.services.separation.queue_manager import QueueManager

TTML = (
    b'<tt><body><div>'
    b'<p begin="00:00:01.000" end="00:00:03.000">Hello world</p>'
    b'<p begin="00:00:04.000" end="00:00:06.000">Second line</p>'
    b'</div></body></tt>'
)
LRC = b"[00:01.00]Hello world\n[00:04.00]Second line"
METADATA = {
    "raw_title": "Song",
    "raw_artist": "Artist",
    "raw_album": "Album",
    "title": "Song",
    "artist": "Artist",
    "album": "Album",
}


def _fake_request() -> Request:
    return Request(
        {
            "type": "http",
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": "/api/queue/add",
            "raw_path": b"/api/queue/add",
            "query_string": b"",
            "headers": [],
            "server": ("127.0.0.1", 8004),
            "client": ("127.0.0.1", 12345),
            "root_path": "",
        }
    )


class QueueLocalLyricsTests(unittest.IsolatedAsyncioTestCase):
    async def test_upload_without_lyrics_creates_work_directory(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            with (
                patch.object(queue, "get_output_dir", return_value=root),
                patch.object(queue, "find_song_directory", return_value=None),
                patch.object(queue, "extract_raw_metadata", return_value=METADATA),
                patch.object(queue, "read_duration", return_value=10),
                patch.object(queue.queue_manager, "add_item", new=AsyncMock(return_value=None)),
            ):
                result = await queue.add_to_queue(
                    _fake_request(),
                    file=UploadFile(filename="Song.mp3", file=io.BytesIO(b"audio")),
                    priority=2,
                    lyrics=None,
                    force_reprocess=False,
                    midi_mode="auto",
                    target_artist=None,
                    target_album=None,
                    target_title=None,
                )
            audio = Path(result["item"]["file_path"])
            self.assertEqual(audio.parent, root / ".kanta" / "uploads")
            self.assertEqual(audio.read_bytes(), b"audio")

    async def test_uploaded_lyrics_are_preserved_and_cleaned_up(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            add = AsyncMock(return_value=None)
            with (
                patch.object(queue, "get_output_dir", return_value=root),
                patch.object(queue, "find_song_directory", return_value=None),
                patch.object(queue, "extract_raw_metadata", return_value=METADATA),
                patch.object(queue, "read_duration", return_value=10),
                patch.object(queue.queue_manager, "add_item", new=add),
            ):
                result = await queue.add_to_queue(
                    _fake_request(),
                    file=UploadFile(filename="Song.mp3", file=io.BytesIO(b"audio")),
                    priority=2,
                    lyrics=UploadFile(filename="Song.ttml", file=io.BytesIO(TTML)),
                    force_reprocess=False,
                    midi_mode="auto",
                    target_artist=None,
                    target_album=None,
                    target_title=None,
                )
            item = add.await_args.args[0]
            audio = Path(result["item"]["file_path"])
            self.assertEqual(audio.parent, root / ".kanta" / "uploads")
            self.assertEqual(audio.with_suffix(".ttml").read_bytes(), TTML)
            output = root / "song"
            _merge_input_lyrics(audio, output, "Song")
            # Line-level TTML is normalized to Song.lrc by consolidate_best_lyrics; word-level stays Song.ttml.
            self.assertTrue((output / "lyrics" / "Song.lrc").is_file())
            self.assertEqual(lyrics.saved_lyrics_level(output / "lyrics"), "line")
            QueueManager._delete_input(item)
            self.assertFalse(audio.exists())
            self.assertFalse(audio.with_suffix(".ttml").exists())

    async def test_uploaded_lrc_is_preserved_and_cleaned_up(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            add = AsyncMock(return_value=None)
            with (
                patch.object(queue, "get_output_dir", return_value=root),
                patch.object(queue, "find_song_directory", return_value=None),
                patch.object(queue, "extract_raw_metadata", return_value=METADATA),
                patch.object(queue, "read_duration", return_value=10),
                patch.object(queue.queue_manager, "add_item", new=add),
            ):
                result = await queue.add_to_queue(
                    _fake_request(),
                    file=UploadFile(filename="Song.mp3", file=io.BytesIO(b"audio")),
                    priority=2,
                    lyrics=UploadFile(filename="Song.LRC", file=io.BytesIO(LRC)),
                    force_reprocess=False,
                    midi_mode="auto",
                    target_artist=None,
                    target_album=None,
                    target_title=None,
                )
            item = add.await_args.args[0]
            audio = Path(result["item"]["file_path"])
            self.assertEqual(audio.with_suffix(".lrc").read_bytes().splitlines(), LRC.splitlines())
            output = root / "song"
            _merge_input_lyrics(audio, output, "Song")
            self.assertEqual((output / "lyrics" / "Song.lrc").read_bytes().splitlines(), LRC.splitlines())
            self.assertEqual(lyrics.saved_lyrics_level(output / "lyrics"), "line")
            QueueManager._delete_input(item)
            self.assertFalse(audio.exists())
            self.assertFalse(audio.with_suffix(".lrc").exists())

    async def test_rejects_mismatched_or_invalid_lyrics(self):
        for name, content in [
            ("Other.ttml", TTML),
            ("Song.ttml", b"invalid"),
            ("Other.lrc", LRC),
            ("Song.lrc", b"invalid"),
        ]:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as temp:
                with patch.object(queue, "get_output_dir", return_value=Path(temp)):
                    with self.assertRaises(HTTPException):
                        await queue.add_to_queue(
                            _fake_request(),
                            file=UploadFile(filename="Song.mp3", file=io.BytesIO(b"audio")),
                            priority=2,
                            lyrics=UploadFile(filename=name, file=io.BytesIO(content)),
                            force_reprocess=False,
                            midi_mode="auto",
                            target_artist=None,
                            target_album=None,
                            target_title=None,
                        )
                self.assertEqual(list(Path(temp).iterdir()), [])

    def test_line_ttml_can_be_improved_by_word_level_fetch(self):
        word_ttml = (
            '<tt><body><div>'
            '<p begin="1s"><span begin="1s">Hello</span> <span begin="1.5s">world</span></p>'
            '<p begin="5s"><span begin="5s">Second</span> <span begin="5.5s">line</span></p>'
            '<p begin="10s"><span begin="10s">Third</span> <span begin="10.5s">line</span></p>'
            '<p begin="15s"><span begin="15s">Fourth</span> <span begin="15.5s">line</span></p>'
            '</div></body></tt>'
        )
        with tempfile.TemporaryDirectory() as temp:
            song_dir = Path(temp)
            lyrics_dir = song_dir / "lyrics"
            lyrics_dir.mkdir()
            (lyrics_dir / "Song.ttml").write_bytes(TTML)
            provider = SimpleNamespace(id="test", label="Test", word_level=True)
            with (
                patch.object(lyrics, "enabled_providers", return_value=[provider]),
                patch.object(lyrics, "provider_keys", return_value={}),
                patch.object(lyrics, "run_provider", return_value={"ttml": word_ttml}),
            ):
                lyrics.fetch_and_save_lyrics(song_dir, "Artist", "Album", "Song", "Song", 10)
            self.assertEqual(lyrics.saved_lyrics_level(lyrics_dir), "word")
            self.assertTrue((lyrics_dir / "Song.ttml").exists())

    def test_duet_detection_uses_selected_timed_singer_agents(self):
        declarations = (
            '<metadata xmlns:ttm="http://www.w3.org/ns/ttml#metadata">'
            '<ttm:agent xml:id="alice" type="person"/>'
            '<ttm:agent xml:id="bob" type="person"/>'
            '<ttm:agent xml:id="all" type="group"/></metadata>'
        )
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            path = directory / "song.ttml"
            for agent, expected in [("alice", False), ("bob", True), ("all", True)]:
                path.write_text(
                    '<tt xmlns:ttm="http://www.w3.org/ns/ttml#metadata">'
                    + declarations
                    + '<body><div><p begin="1s" ttm:agent="'
                    + agent
                    + '"><span begin="1s">Hi</span> <span begin="1.5s">there</span></p>'
                    + '<p begin="4s" ttm:agent="'
                    + agent
                    + '"><span begin="4s">Line</span> <span begin="4.5s">two</span></p>'
                    + '</div></body></tt>',
                    encoding="utf-8",
                )
                self.assertEqual(lyrics.saved_lyrics_is_duet(directory), expected)
            path.write_text(
                '<tt><body><p begin="1s" agent="v2">Hi</p><p begin="4s" agent="v2">There</p></body></tt>',
                encoding="utf-8",
            )
            self.assertTrue(lyrics.saved_lyrics_is_duet(directory))
            path.write_text(
                '<tt><body><p begin="1s">Hi</p><p begin="4s">There</p></body></tt>',
                encoding="utf-8",
            )
            self.assertFalse(lyrics.saved_lyrics_is_duet(directory))
            path.unlink()
            (directory / "song.lrc").write_text("[00:01.00]Hi\n[00:04.00]There", encoding="utf-8")
            self.assertFalse(lyrics.saved_lyrics_is_duet(directory))

    def test_duet_detection_matches_playback_file_selection(self):
        duet_line = '<tt><body><p begin="1s" agent="v2">Hi</p><p begin="4s" agent="v2">Two</p></body></tt>'
        solo_word = (
            '<tt><body>'
            '<p begin="1s"><span begin="1s">Hi</span> <span begin="1.5s">there</span></p>'
            '<p begin="4s"><span begin="4s">Line</span> <span begin="4.5s">two</span></p>'
            '</body></tt>'
        )
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            self.assertFalse(lyrics.saved_lyrics_is_duet(directory))
            (directory / "a.ttml").write_text(duet_line, encoding="utf-8")
            (directory / "z.lrc").write_text("[00:01.00]Hi\n[00:04.00]Two", encoding="utf-8")
            self.assertTrue(lyrics.saved_lyrics_is_duet(directory))
            (directory / "z.ttml").write_text(solo_word, encoding="utf-8")
            self.assertFalse(lyrics.saved_lyrics_is_duet(directory))
            (directory / "z.ttml").write_text("invalid", encoding="utf-8")
            self.assertTrue(lyrics.saved_lyrics_is_duet(directory))
