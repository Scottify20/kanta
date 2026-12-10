import io
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException, Request, UploadFile
from httpx import ASGITransport, AsyncClient

from app import main
from app.routes import media, queue
from app.services.core.paths import output_root_for_input, processing_dir, upload_dir
from app.services.separation import pipeline as separator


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


class OutputWorkPathTests(unittest.IsolatedAsyncioTestCase):
    async def test_unavailable_output_fails_explicitly(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "missing"
            with patch.object(queue, "get_output_dir", return_value=root):
                with self.assertRaises(HTTPException) as raised:
                    await queue.add_to_queue(
                        _fake_request(),
                        file=UploadFile(filename="song.mp3", file=io.BytesIO(b"audio")),
                        priority=2,
                        lyrics=None,
                        force_reprocess=False,
                        midi_mode="auto",
                        target_artist=None,
                        target_album=None,
                        target_title=None,
                    )
            self.assertEqual(raised.exception.status_code, 503)
            self.assertFalse(root.exists())

    def test_pipeline_uses_original_root_and_cleans_temp_on_failure(self):
        with tempfile.TemporaryDirectory() as temp:
            first = Path(temp) / "first"
            second = Path(temp) / "second"
            first.mkdir()
            second.mkdir()
            uploaded = upload_dir(first) / "song.mp3"
            legacy = Path(temp) / "old-upload.mp3"
            self.assertEqual(output_root_for_input(uploaded, second), first)
            self.assertEqual(output_root_for_input(legacy, second), second)
            for pipe_fn, internal in [
                (separator.run_basic_pipeline, "_run_basic_pipeline"),
                (separator.run_karaoke_pipeline, "_run_karaoke_pipeline"),
            ]:
                with self.subTest(pipeline=pipe_fn.__name__):
                    def fail(_input, root, work, task):
                        self.assertEqual(root, first)
                        self.assertEqual(work.parent, processing_dir(first))
                        (work / "intermediate.wav").write_bytes(b"temp")
                        raise RuntimeError("test failure")

                    with (
                        patch.object(separator, "get_output_dir", return_value=second),
                        patch.object(separator, internal, side_effect=fail),
                    ):
                        with self.assertRaisesRegex(RuntimeError, "test failure"):
                            pipe_fn(uploaded, "task")
                    self.assertEqual(list(processing_dir(first).iterdir()), [])
                    self.assertFalse(processing_dir(second).exists())

    def test_pipeline_cleans_temp_on_success(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            input_path = upload_dir(root) / "song.mp3"
            for pipe_fn, internal in [
                (separator.run_basic_pipeline, "_run_basic_pipeline"),
                (separator.run_karaoke_pipeline, "_run_karaoke_pipeline"),
            ]:
                def complete(_input, output, work, task):
                    (work / "intermediate.wav").write_bytes(b"temp")
                    return output / "Artist" / "Album" / "Song"

                with (
                    patch.object(separator, "get_output_dir", return_value=root),
                    patch.object(separator, internal, side_effect=complete),
                ):
                    self.assertEqual(pipe_fn(input_path, "task"), root / "Artist" / "Album" / "Song")
                self.assertEqual(list(processing_dir(root).iterdir()), [])

    def test_private_work_files_are_not_public_media(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            work = root / ".kanta" / "uploads"
            work.mkdir(parents=True)
            (work / "song.mp3").write_bytes(b"audio")
            self.assertIsNone(media._public_media_path(root, ".kanta/uploads/song.mp3"))
            self.assertIsNone(media._public_media_path(root, ".kanta/library.sqlite3"))
            self.assertIsNotNone(media._public_media_path(root, "Artist/Album/Song.mp3"))

    async def test_media_endpoints_do_not_serve_work_files_and_preserve_cors(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            work = root / ".kanta" / "uploads"
            work.mkdir(parents=True)
            (work / "song.mp3").write_bytes(b"audio")
            private_paths = [".kanta/uploads/song.mp3"]
            if os.name != "nt":
                (root / "alias").symlink_to(work, target_is_directory=True)
                private_paths.append("alias/song.mp3")
            (root / "public.mp3").write_bytes(b"public")
            with (
                patch.object(media, "get_output_dir", return_value=root),
                patch.object(media, "get_output_dirs", return_value=[root]),
            ):
                async with AsyncClient(
                    transport=ASGITransport(app=main.app), base_url="http://test"
                ) as client:
                    for prefix in ("/media", "/media-roots/0"):
                        for path in private_paths:
                            self.assertEqual((await client.get(f"{prefix}/{path}")).status_code, 404)
                        resp = await client.get(f"{prefix}/public.mp3")
                        self.assertEqual(resp.status_code, 200)
                        self.assertEqual(resp.content, b"public")
                        self.assertEqual(resp.headers.get("access-control-allow-origin"), "*")
                        self.assertEqual(
                            resp.headers.get("cross-origin-resource-policy"), "cross-origin"
                        )
