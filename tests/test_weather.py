"""The outside temperature: parsed, cached, and honest when it cannot be read.

The page polls /api/camera every few seconds from every open tab, so the one
behaviour worth pinning is that Open-Meteo is asked once per TTL, not once per
poll - and that a weather outage never becomes a camera problem.
"""

from __future__ import annotations

import asyncio
import contextlib

import httpx

from camera_viewer.app import create_app
from camera_viewer.config import Config
from camera_viewer.weather import OPEN_METEO_URL, WeatherClient

METEO_BODY = {
    "current": {"time": "2026-12-25T08:00", "temperature_2m": 3.4},
    "current_units": {"temperature_2m": "°C"},
}


class FakeWeather:
    """Canned Open-Meteo, counting requests so the cache can be asserted."""

    def __init__(self, body: dict | None = None, status: int = 200) -> None:
        self.body = body if body is not None else METEO_BODY
        self.status = status
        self.calls: list[httpx.URL] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.calls.append(request.url)
        if self.status >= 400:
            return httpx.Response(self.status, text="upstream is sad")
        return httpx.Response(200, json=self.body)


class Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


@contextlib.asynccontextmanager
async def _open(client: WeatherClient):
    await client.open()
    try:
        yield client
    finally:
        await client.close()


def test_the_current_temperature_is_read_in_celsius():
    fake = FakeWeather()
    weather = WeatherClient(40.7712, -73.9896, transport=httpx.MockTransport(fake))

    async def scenario() -> None:
        async with _open(weather) as w:
            reading = await w.current()
        assert reading["temperature_c"] == 3.4
        assert reading["observed_at"] == "2026-12-25T08:00"
        assert reading["source"] == "open-meteo"
        assert reading["stale"] is False
        # Celsius is asked for explicitly rather than assumed: the API's
        # default could change and the page's "°C" would then be a lie.
        assert fake.calls[0].params["temperature_unit"] == "celsius"
        assert fake.calls[0].params["current"] == "temperature_2m"
        assert str(fake.calls[0]).startswith(OPEN_METEO_URL)

    asyncio.run(scenario())


def test_the_answer_is_cached_for_the_ttl():
    fake = FakeWeather()
    clock = Clock()
    weather = WeatherClient(40.7712, -73.9896, ttl_s=600, transport=httpx.MockTransport(fake), clock=clock)

    async def scenario() -> None:
        async with _open(weather) as w:
            await w.current()
            clock.now += 599
            await w.current()
            assert len(fake.calls) == 1
            clock.now += 2
            await w.current()
            assert len(fake.calls) == 2

    asyncio.run(scenario())


def test_a_failure_before_any_answer_is_none_not_an_error():
    weather = WeatherClient(40.7712, -73.9896, transport=httpx.MockTransport(FakeWeather(status=503)))

    async def scenario() -> None:
        async with _open(weather) as w:
            assert await w.current() is None

    asyncio.run(scenario())


def test_a_failure_after_an_answer_keeps_the_last_reading_marked_stale():
    fake = FakeWeather()
    clock = Clock()
    weather = WeatherClient(40.7712, -73.9896, ttl_s=600, transport=httpx.MockTransport(fake), clock=clock)

    async def scenario() -> None:
        async with _open(weather) as w:
            first = await w.current()
            assert first["stale"] is False
            fake.status = 500
            clock.now += 601
            second = await w.current()
        # Yesterday's reading labelled as current would be a lie; labelled
        # stale it is better than no reading at all.
        assert second["temperature_c"] == 3.4
        assert second["stale"] is True

    asyncio.run(scenario())


def test_a_malformed_payload_is_none():
    bodies = [
        {"current": {}},
        {"current": {"temperature_2m": "warm"}},
        {"current": {"temperature_2m": None}},
        {"nothing": "here"},
        [],
    ]
    for body in bodies:
        weather = WeatherClient(40.7712, -73.9896, transport=httpx.MockTransport(FakeWeather(body=body)))

        async def scenario(weather=weather, body=body) -> None:
            async with _open(weather) as w:
                assert await w.current() is None, f"{body!r} should not produce a reading"

        asyncio.run(scenario())


def test_no_coordinates_means_no_reading_and_no_request():
    fake = FakeWeather()
    weather = WeatherClient(None, None, transport=httpx.MockTransport(fake))

    async def scenario() -> None:
        async with _open(weather) as w:
            assert await w.current() is None
        assert fake.calls == []

    asyncio.run(scenario())


class FakeTiny:
    def __call__(self, request: httpx.Request) -> httpx.Response:
        if request.url.path == "/state":
            return httpx.Response(200, json={"source": {"online": True, "resolution": {"width": 1920, "height": 1080}}})
        return httpx.Response(200, json={"camera_present": True})


@contextlib.asynccontextmanager
async def _client(app):
    transport = httpx.ASGITransport(app=app)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=transport, base_url="http://viewer") as client:
            yield client


def test_the_camera_read_carries_the_outside_temperature(tmp_path):
    app = create_app(
        config=Config(data_dir=tmp_path),
        transport=httpx.MockTransport(FakeTiny()),
        weather_transport=httpx.MockTransport(FakeWeather()),
    )

    async def scenario() -> None:
        async with _client(app) as client:
            body = (await client.get("/api/camera")).json()
        assert body["reachable"] is True
        assert body["problems"] == []
        assert body["weather"]["temperature_c"] == 3.4
        assert body["weather"]["stale"] is False

    asyncio.run(scenario())


def test_a_weather_outage_is_not_a_camera_problem(tmp_path):
    app = create_app(
        config=Config(data_dir=tmp_path),
        transport=httpx.MockTransport(FakeTiny()),
        weather_transport=httpx.MockTransport(FakeWeather(status=503)),
    )

    async def scenario() -> None:
        async with _client(app) as client:
            body = (await client.get("/api/camera")).json()
        assert body["reachable"] is True
        assert body["problems"] == []
        assert body["weather"] is None

    asyncio.run(scenario())
