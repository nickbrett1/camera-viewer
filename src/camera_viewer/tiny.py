"""The client for the tiny box: ustreamer on :8080, brio-health on :8081.

Two ports, two contracts, one object, because everything the app knows about
the camera comes from exactly here. A `transport` can be supplied so tests can
run the whole proxy against a fake tiny with no camera and no network.
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from typing import Any

import httpx

# What ustreamer declares on /stream. Used only when the header is absent, so a
# boundary change on the tiny side cannot be silently mislabelled here.
DEFAULT_MJPEG_TYPE = "multipart/x-mixed-replace; boundary=--frame"


class TinyUnavailable(RuntimeError):
    """The tiny box did not answer, or answered with an error status."""


class TinyRejected(RuntimeError):
    """tiny refused the request on its merits: an unknown value, not an outage.

    Kept apart from TinyUnavailable because the two are different answers to
    the reader: a 400 is "you asked for something that is not a resolution",
    a 503 is "the box is not listening right now".
    """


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

    async def resolution(self) -> dict[str, Any]:
        """What resolution the camera is running at, and what it will boot at.

        tiny reports `mode` as "hd", "4k" or "custom" - the last when ustreamer
        is at a size neither of the two known ones names, which is the honest
        answer for a stale `--resolution` that nobody chose here.
        """
        try:
            resp = await self._http().get(f"{self._health}/resolution")
            resp.raise_for_status()
            return resp.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise TinyUnavailable(f"resolution failed: {exc}") from exc

    async def set_resolution(self, mode: str) -> dict[str, Any]:
        """Switch the camera between "hd" and "4k".

        This stops and starts ustreamer, so it takes a second or two and any
        open stream is cut. tiny persists the choice, so the answer to "did it
        stick" is `persisted` rather than an assumption.
        """
        try:
            resp = await self._http().post(f"{self._health}/resolution", json={"mode": mode})
        except httpx.HTTPError as exc:
            raise TinyUnavailable(f"resolution switch failed: {exc}") from exc
        if resp.status_code >= 400:
            # tiny says *what* went wrong - "ustreamer did not come back at
            # 3840x2160" is the whole point of the answer, and a bare status
            # line would throw it away.
            detail = "tiny rejected that resolution"
            try:
                body = resp.json()
                if isinstance(body.get("detail"), str):
                    detail = body["detail"]
            except ValueError:
                pass
            if resp.status_code < 500:
                raise TinyRejected(detail)
            raise TinyUnavailable(detail)
        try:
            return resp.json()
        except ValueError as exc:
            raise TinyUnavailable(f"resolution switch returned no JSON: {exc}") from exc

    @asynccontextmanager
    async def open_stream(self) -> AsyncIterator[tuple[str, Callable[[], AsyncIterator[bytes]]]]:
        """Proxy ustreamer's MJPEG stream, yielding (content_type, chunks).

        Bytes are passed through untouched - no decode, no re-encode - so the
        proxy costs a memcpy per chunk and not a codec. The content type is
        carried out with the body because a multipart response whose declared
        boundary disagrees with the body is a stream the browser shows as
        broken, and only ustreamer knows its own boundary.
        """
        try:
            async with self._http().stream("GET", f"{self._base}/stream") as resp:
                resp.raise_for_status()
                content_type = resp.headers.get("content-type", DEFAULT_MJPEG_TYPE)

                async def chunks() -> AsyncIterator[bytes]:
                    async for chunk in resp.aiter_bytes():
                        if chunk:
                            yield chunk

                yield content_type, chunks
        except httpx.HTTPError as exc:
            raise TinyUnavailable(f"stream failed: {exc}") from exc
