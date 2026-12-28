"""
Still pictures for result cards.

Made on first request and kept on local disk. They are not written to S3: a new
object in the segments bucket could start the ingest pipeline.
"""
import hashlib
import logging
import os
import subprocess
import tempfile
import threading
from pathlib import Path
from typing import Callable, List, Optional

logger = logging.getLogger(__name__)

THUMBNAIL_WIDTH = 480
# Clips often open on a black or blurred frame, so look a little way in first.
SEEK_SECONDS = (1.0, 0.0)
FFMPEG_TIMEOUT_SEC = 15
MAX_CACHED_FILES = 3000
CACHE_DIR = Path(tempfile.gettempdir()) / "vss-thumbnails"

# One ffmpeg per worker process keeps a page of new cards from using up the pod.
_ffmpeg_slot = threading.Semaphore(1)


class ThumbnailError(RuntimeError):
    """No picture could be read from the clip."""


def ffmpeg_command(url: str, seek_sec: float, out_path: str) -> List[str]:
    return [
        "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
        "-threads", "1",
        "-ss", f"{seek_sec:g}",
        # Fixed demuxer: an uploaded playlist must not make ffmpeg fetch other URLs.
        "-f", "mov",
        "-i", url,
        "-frames:v", "1",
        "-an",
        "-vf", f"scale='min({THUMBNAIL_WIDTH},iw)':-2",
        "-q:v", "5",
        "-f", "mjpeg",
        out_path,
    ]


def cache_path(bucket: str, key: str, etag: Optional[str], cache_dir: Path = CACHE_DIR) -> Path:
    digest = hashlib.sha256(f"{bucket}/{key}|{etag or ''}".encode()).hexdigest()
    return cache_dir / f"{digest}.jpg"


def _render(url: str, target: Path) -> None:
    fd, tmp = tempfile.mkstemp(suffix=".part", dir=target.parent)
    os.close(fd)
    try:
        for seek in SEEK_SECONDS:
            try:
                proc = subprocess.run(
                    ffmpeg_command(url, seek, tmp),
                    capture_output=True,
                    timeout=FFMPEG_TIMEOUT_SEC,
                    check=False,
                )
            except subprocess.TimeoutExpired:
                # The exception text holds the signed URL, so it is not chained or logged.
                raise ThumbnailError("ffmpeg timed out") from None
            except OSError as exc:
                raise ThumbnailError(f"ffmpeg not runnable: {exc.strerror}") from None
            if proc.returncode == 0 and os.path.getsize(tmp) > 0:
                os.replace(tmp, target)
                return
        raise ThumbnailError("no frame decoded")
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def _prune(cache_dir: Path) -> None:
    aged = []
    for path in cache_dir.glob("*.jpg"):
        try:
            aged.append((path.stat().st_mtime, path))
        except OSError:
            continue
    if len(aged) <= MAX_CACHED_FILES:
        return
    aged.sort(key=lambda item: item[0])
    for _, path in aged[: len(aged) - MAX_CACHED_FILES * 9 // 10]:
        path.unlink(missing_ok=True)


def get_thumbnail(
    bucket: str,
    key: str,
    etag: Optional[str],
    url_factory: Callable[[], str],
    cache_dir: Path = CACHE_DIR,
) -> bytes:
    """JPEG bytes for a clip. Blocking: call from a worker thread."""
    target = cache_path(bucket, key, etag, cache_dir)
    try:
        return target.read_bytes()
    except FileNotFoundError:
        pass

    with _ffmpeg_slot:
        # Another request may have made it while this one waited.
        try:
            return target.read_bytes()
        except FileNotFoundError:
            pass
        cache_dir.mkdir(parents=True, exist_ok=True)
        _render(url_factory(), target)
        data = target.read_bytes()
        _prune(cache_dir)
        return data
