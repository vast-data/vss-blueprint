"""Tests for result card thumbnails."""
import shutil
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from src.utils import thumbnails


class ThumbnailTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.cache = Path(self.tmp.name) / "cache"

    def _fake_run(self, failures=0):
        calls = []

        def run(cmd, **_kwargs):
            calls.append(cmd)
            if len(calls) <= failures:
                return subprocess.CompletedProcess(cmd, 0, b"", b"")
            Path(cmd[-1]).write_bytes(b"jpeg")
            return subprocess.CompletedProcess(cmd, 0, b"", b"")

        return run, calls

    def _get(self, etag="e1"):
        return thumbnails.get_thumbnail("b", "k.mp4", etag, lambda: "http://x", self.cache)

    def test_second_request_uses_the_cached_file(self):
        run, calls = self._fake_run()
        with mock.patch.object(thumbnails.subprocess, "run", run):
            self.assertEqual(self._get(), b"jpeg")
            self.assertEqual(self._get(), b"jpeg")
            self.assertEqual(len(calls), 1)
            self._get(etag="e2")
        self.assertEqual(len(calls), 2)

    def test_short_clip_falls_back_to_first_frame(self):
        run, calls = self._fake_run(failures=1)
        with mock.patch.object(thumbnails.subprocess, "run", run):
            self.assertEqual(self._get(), b"jpeg")
        self.assertEqual([c[c.index("-ss") + 1] for c in calls], ["1", "0"])

    def test_failure_leaves_no_files_and_hides_the_url(self):
        def run(cmd, **_kwargs):
            raise subprocess.TimeoutExpired(cmd, 1)

        with mock.patch.object(thumbnails.subprocess, "run", run):
            with self.assertRaises(thumbnails.ThumbnailError) as ctx:
                self._get()
        self.assertNotIn("http://x", str(ctx.exception))
        self.assertEqual(list(self.cache.iterdir()), [])

    def test_parallel_requests_render_once(self):
        run, calls = self._fake_run()
        with mock.patch.object(thumbnails.subprocess, "run", run):
            threads = [threading.Thread(target=self._get) for _ in range(8)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
        self.assertEqual(len(calls), 1)

    def test_prune_removes_old_files(self):
        self.cache.mkdir()
        for i in range(12):
            (self.cache / f"{i}.jpg").write_bytes(b"x")
        with mock.patch.object(thumbnails, "MAX_CACHED_FILES", 10):
            thumbnails._prune(self.cache)
        self.assertEqual(len(list(self.cache.glob("*.jpg"))), 9)

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg not installed")
    def test_real_clip(self):
        for seconds in ("3", "0.5"):
            clip = Path(self.tmp.name) / f"clip-{seconds}.mp4"
            subprocess.run(
                ["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
                 f"testsrc=size=1280x720:rate=10:duration={seconds}",
                 "-pix_fmt", "yuv420p", str(clip)],
                check=True,
            )
            data = thumbnails.get_thumbnail("b", clip.name, None, lambda: str(clip), self.cache)
            self.assertEqual(data[:2], b"\xff\xd8")


if __name__ == "__main__":
    unittest.main()
