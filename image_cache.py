"""Cover art: fetched from the Roon Core once, then served from disk.

Every device shares the same copies, and covers still show while the Core is
away. A cache problem never breaks a request; the image is just fetched again.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import tempfile
from pathlib import Path
from typing import Optional

import httpx

log = logging.getLogger(__name__)

MAX_BYTES = 500 * 1024 * 1024
PRUNE_EVERY = 200  # writes between size checks


class ImageError(Exception):
    def __init__(self, status: int) -> None:
        super().__init__(f"Core returned {status}")
        self.status = status


def media_type(data: bytes) -> Optional[str]:
    if data.startswith(b"\xff\xd8"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG"):
        return "image/png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


class ImageCache:
    def __init__(self, directory: Path, max_bytes: int = MAX_BYTES) -> None:
        self.directory = directory
        self.max_bytes = max_bytes
        self._client: Optional[httpx.AsyncClient] = None
        self._fetching: dict[str, asyncio.Task] = {}
        self._writes = 0

    async def start(self) -> None:
        # One client for all images: building one is slow because it loads the
        # system's certificates, and sharing it reuses connections to the Core.
        # The Core is on the local network, so proxy settings are ignored.
        self._client = httpx.AsyncClient(timeout=10.0, trust_env=False)
        await asyncio.to_thread(self._prune)

    async def stop(self) -> None:
        if self._client:
            await self._client.aclose()

    def _path(self, key: str, width: int, height: int) -> Path:
        name = hashlib.sha256(f"{key}|{width}|{height}".encode()).hexdigest()
        return self.directory / name[:2] / name

    async def get(self, key: str, width: int, height: int, url: Optional[str]) -> Optional[bytes]:
        """Return the image, or None if it isn't stored and there is no `url`."""
        path = self._path(key, width, height)
        data = await asyncio.to_thread(self._read, path)
        if data or not url:
            return data
        # Requests for the same image share one fetch. It is shielded so that
        # one browser going away doesn't cancel it for the others.
        task = self._fetching.get(path.name)
        if not task:
            task = asyncio.create_task(self._fetch(url, path))
            self._fetching[path.name] = task
            task.add_done_callback(lambda t: self._fetched(path.name, t))
        return await asyncio.shield(task)

    def _fetched(self, name: str, task: asyncio.Task) -> None:
        self._fetching.pop(name, None)
        if not task.cancelled():
            task.exception()  # mark as seen, in case every requester has gone

    async def _fetch(self, url: str, path: Path) -> bytes:
        r = await self._client.get(url)
        if r.status_code != 200:
            raise ImageError(r.status_code)
        if not media_type(r.content):
            raise ImageError(502)
        await asyncio.to_thread(self._write, path, r.content)
        self._writes += 1
        if self._writes % PRUNE_EVERY == 0:
            await asyncio.to_thread(self._prune)
        return r.content

    # ---- disk (run in worker threads) ------------------------------------

    def _read(self, path: Path) -> Optional[bytes]:
        try:
            data = path.read_bytes()
        except OSError:
            return None
        if not media_type(data):
            return None
        try:
            os.utime(path)  # so the least recently used go first when pruning
        except OSError:
            pass
        return data

    def _write(self, path: Path, data: bytes) -> None:
        tmp = None
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=path.parent, suffix=".tmp", delete=False) as f:
                tmp = f.name
                f.write(data)
            os.replace(tmp, path)
        except OSError as e:
            log.warning("Could not store an image: %s", e)
            if tmp:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass

    def _prune(self) -> None:
        files = []
        try:
            for p in self.directory.glob("??/*"):
                try:
                    st = p.stat()
                except OSError:
                    continue
                files.append((st.st_mtime, st.st_size, p))
        except OSError:
            return
        total = sum(size for _, size, _ in files)
        if total <= self.max_bytes:
            return
        # Go a little under the limit so this doesn't run on every check.
        for _, size, p in sorted(files, key=lambda f: f[0]):
            if total <= self.max_bytes * 0.9:
                break
            try:
                p.unlink()
                total -= size
            except OSError:
                pass
