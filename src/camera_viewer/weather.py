"""The temperature *outside* the window, from Open-Meteo.

The health JSON already says how hot the box on the sill is running
(`cpu_temp_c`), and that is a diagnostic, not the weather. A reader looking at
the camera from another city wants to know what it is like *there*, so this is
the ambient temperature at the camera's location.

Open-Meteo needs no API key and no account, which is why it was already the
pick for the dataset's weather join (see the dataset-capture note). Its grid is
a few kilometres wide, so the answer is a city-level one and the exact point
within the city does not matter to a tenth of a degree.

Nothing here raises. A weather service that does not answer must not turn the
camera's status line into an error: `current()` returns the last known value
marked `stale`, or `None`, and the page simply omits the temperature.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Callable
from typing import Any

import httpx

OPEN_METEO_URL = "https://api.open-meteo.com/v1/forecast"
# Ten minutes: the current temperature is an hourly observation upstream, so a
# shorter cache buys nothing, and the page polls every few seconds.
DEFAULT_TTL_S = 600.0


class WeatherClient:
    """Fetches the current temperature, cached, and never raises.

    `transport` and `clock` are seams so the tests need no network and no
    sleeping: the suite asserts that a second read inside the TTL does not
    reach Open-Meteo, which is the whole point of the cache.
    """

    def __init__(
        self,
        latitude: float | None,
        longitude: float | None,
        *,
        timeout_s: float = 4.0,
        ttl_s: float = DEFAULT_TTL_S,
        transport: httpx.AsyncBaseTransport | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._latitude = latitude
        self._longitude = longitude
        self._timeout = httpx.Timeout(timeout_s)
        self._ttl_s = ttl_s
        self._transport = transport
        self._clock = clock
        self._client: httpx.AsyncClient | None = None
        self._cached: dict[str, Any] | None = None
        self._fetched_at: float | None = None
        # One fetch at a time: the page polls every few seconds and can have
        # several tabs open, and a cold cache must not send a burst upstream.
        self._lock = asyncio.Lock()

    @property
    def enabled(self) -> bool:
        return self._latitude is not None and self._longitude is not None

    async def open(self) -> None:
        self._client = httpx.AsyncClient(timeout=self._timeout, transport=self._transport)

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    def _http(self) -> httpx.AsyncClient:
        if self._client is None:
            raise RuntimeError("WeatherClient used before open()")
        return self._client

    def _fresh(self) -> bool:
        return (
            self._cached is not None
            and self._fetched_at is not None
            and (self._clock() - self._fetched_at) < self._ttl_s
        )

    async def current(self) -> dict[str, Any] | None:
        """`{temperature_c, observed_at, source, stale}` or None.

        Never raises. A failed refresh after a successful one keeps the last
        answer and says `stale: true`, because yesterday's reading labelled as
        current is worse than no reading and a reading labelled stale is not.
        """
        if not self.enabled:
            return None
        if self._fresh():
            return dict(self._cached or {})
        async with self._lock:
            # Another poller may have refreshed while this one waited.
            if self._fresh():
                return dict(self._cached or {})
            fetched = await self._fetch()
            if fetched is not None:
                self._cached = fetched
                self._fetched_at = self._clock()
                return dict(fetched)
            if self._cached is not None:
                return {**self._cached, "stale": True}
            return None

    async def _fetch(self) -> dict[str, Any] | None:
        if self._client is None:
            return None
        try:
            resp = await self._http().get(
                OPEN_METEO_URL,
                params={
                    "latitude": self._latitude,
                    "longitude": self._longitude,
                    "current": "temperature_2m",
                    "temperature_unit": "celsius",
                    "timezone": "auto",
                },
            )
            resp.raise_for_status()
            payload = resp.json()
        except (httpx.HTTPError, ValueError):
            return None
        current = payload.get("current") if isinstance(payload, dict) else None
        if not isinstance(current, dict):
            return None
        try:
            temperature = float(current.get("temperature_2m"))
        except (TypeError, ValueError):
            return None
        if temperature != temperature:  # NaN
            return None
        observed_at = current.get("time")
        return {
            "temperature_c": round(temperature, 1),
            "observed_at": observed_at if isinstance(observed_at, str) else None,
            "source": "open-meteo",
            "stale": False,
        }
