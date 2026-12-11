"""The client for the tiny box: ustreamer on :8080, brio-health on :8081.

Two ports, two contracts, one object, because everything the app knows about
the camera comes from exactly here. A `transport` can be supplied so tests can
run the whole proxy against a fake tiny with no camera and no network.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any

import httpx


class TinyUnavailable(RuntimeError):
    """The tiny box did not answer, or answered with an error status."""


class TinyClient:
    """Talks to tiny. Must be opened before use and closed at shutdown."""

    def __init__(
        self,
        base_url: str,
        health_url: str,
        timeout_s: float,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._base = base_url.rstrip("/")
        self._health = health_url.rstrip("/")
        # No read timeout: /stream is an open connection that never "finishes",
        # and a read timeout would kill a perfectly healthy live view.
        self._timeout = httpx.Timeout(timeout_s, read=None)
        self._transport = transport
        self._client: httpx.AsyncClient | None = None

    async def open(self) -> None:
        self._client = httpx.AsyncClient(timeout=self._timeout, transport=self._transport)

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    def _http(self) -> httpx.AsyncClient:
        if self._client is None:
            raise RuntimeError("TinyClient used before open()")
        return self._client

    async def snapshot(self) -> bytes:
        """One JPEG frame from ustreamer."""
        try:
            resp = await self._http().get(f"{self._base}/snapshot")
            resp.raise_for_status()
        except httpx.HTTPError as exc:
            raise TinyUnavailable(f"snapshot failed: {exc}") from exc
        return resp.content

    async def state(self) -> dict[str, Any]:
        """ustreamer's own /state: source format, resolution, client count."""
        try:
            resp = await self._http().get(f"{self._base}/state")
            resp.raise_for_status()
            return resp.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise TinyUnavailable(f"state failed: {exc}") from exc

    async def health(self) -> dict[str, Any]:
        """brio-health's JSON: cpu temp, disk, NIC, camera presence."""
        try:
            resp = await self._http().get(f"{self._health}/")
            resp.raise_for_status()
            return resp.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise TinyUnavailable(f"health failed: {exc}") from exc

    async def viewtest(self) -> dict[str, Any]:
        """Ask tiny to take the one-shot full-resolution still.

        tiny stops ustreamer, runs its single v4l2-ctl capture, restarts
        ustreamer and returns metadata. The caller then fetches the JPEG from
        `viewtest_image()`; the two-step shape keeps a 4K frame out of a JSON
        body and out of this process's memory twice.
        """
        try:
            resp = await self._http().post(f"{self._health}/viewtest")
            resp.raise_for_status()
            return resp.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise TinyUnavailable(f"viewtest failed: {exc}") from exc

    async def viewtest_image(self) -> bytes:
        """The JPEG produced by the last view test."""
        try:
            resp = await self._http().get(f"{self._health}/viewtest/latest.jpg")
            resp.raise_for_status()
        except httpx.HTTPError as exc:
            raise TinyUnavailable(f"viewtest image failed: {exc}") from exc
        return resp.content

    async def stream(self) -> AsyncIterator[bytes]:
        """Proxy ustreamer's MJPEG stream as an iterator of raw byte chunks.

        Bytes are passed through untouched - no decode, no re-encode - so the
        proxy costs a memcpy per chunk and not a codec.
        """
        try:
            async with self._http().stream("GET", f"{self._base}/stream") as resp:
                resp.raise_for_status()
                async for chunk in resp.aiter_bytes():
                    if chunk:
                        yield chunk
        except httpx.HTTPError as exc:
            raise TinyUnavailable(f"stream failed: {exc}") from exc
