"""The live gate: who counts, and who can be told to stop.

The bug these exist for: Safari never aborts an open `multipart/x-mixed-replace`
request, and Chrome keeps reading one into a detached <img>, so a browser
"Stop" does not necessarily disconnect anything. The page therefore releases
its stream by token, and the gate has to honour that without disturbing other
viewers.
"""

from __future__ import annotations

import asyncio
import contextlib
import json

import httpx

from camera_viewer.app import LiveGate, create_app
from camera_viewer.config import Config

JPEG = b"\xff\xd8\xff\xe0not really a jpeg\xff\xd9"


class FakeTiny:
    """Both upstream ports, answered without a camera or a network.

    Stateful because the resolution switch is: a POST has to be visible to the
    next GET, and the test needs to see what tiny was actually asked for.
    """

    def __init__(
        self, mode: str = "hd", reject: bool = False, broken: bool = False, answer: bool = True
    ) -> None:
        self.mode = mode
        self.answer = answer
        self.reject = reject
        self.broken = broken
        self.switch_calls: list[str] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/snapshot":
            return httpx.Response(200, content=JPEG, headers={"content-type": "image/jpeg"})
        if path == "/resolution":
            if not self.answer and request.method == "GET":
                return httpx.Response(500, text="boom")
            if request.method == "POST":
                mode = str(json.loads(request.content or b"{}").get("mode", ""))
                self.switch_calls.append(mode)
                if self.reject:
                    return httpx.Response(400, json={"detail": f"unknown mode '{mode}'"})
                if self.broken:
                    return httpx.Response(503, json={"detail": "ustreamer did not come back"})
                self.mode = mode
                return httpx.Response(
                    200,
                    json={
                        "mode": self.mode,
                        "width": 3840 if self.mode == "4k" else 1920,
                        "height": 2160 if self.mode == "4k" else 1080,
                        "persisted": True,
                        "changed": True,
                        "restarted": True,
                    },
                )
            return httpx.Response(
                200,
                json={
                    "mode": self.mode,
                    "width": 3840 if self.mode == "4k" else 1920,
                    "height": 2160 if self.mode == "4k" else 1080,
                    "persisted": True,
                },
            )
        if path == "/state":
            return httpx.Response(
                200,
                json={
                    "source": {
                        "online": True,
                        "resolution": {"width": 1920, "height": 1080},
                        "desired_fps": 15,
                        "captured_fps": 15,
                    }
                },
            )
        return httpx.Response(200, json={"camera_present": True})


@contextlib.asynccontextmanager
async def _client(app):
    """A client against the app, with its lifespan actually run.

    `ASGITransport` does not fire startup events, and `TinyClient` is opened in
    the lifespan - so without this every route answers "used before open()".
    """
    transport = httpx.ASGITransport(app=app)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=transport, base_url="http://viewer") as client:
            yield client

def _app(tmp_path, fake: FakeTiny | None = None):
    return create_app(
        config=Config(data_dir=tmp_path),
        transport=httpx.MockTransport(fake or FakeTiny()),
    )


def test_a_viewer_is_counted_and_released():
    gate = LiveGate()

    async def scenario() -> None:
        stop = await gate.enter("tab-1")
        assert gate.count == 1
        assert stop.is_set() is False
        await gate.leave("tab-1")
        assert gate.count == 0

    asyncio.run(scenario())


def test_stopping_one_token_ends_only_that_stream():
    gate = LiveGate()

    async def scenario() -> None:
        first = await gate.enter("tab-1")
        second = await gate.enter("tab-2")
        assert gate.count == 2

        async def consume(stop: asyncio.Event, token: str) -> None:
            # The stream body: watch for the ask, then release in its `finally`.
            await stop.wait()
            await gate.leave(token)

        consumer = asyncio.create_task(consume(first, "tab-1"))
        assert await gate.stop("tab-1") is True
        assert first.is_set() is True
        # Two tabs must not close each other's stream.
        assert second.is_set() is False
        # Returns only once the release has happened, and only that one.
        assert gate.count == 1

        await consumer
        await gate.leave("tab-2")
        assert gate.count == 0

    asyncio.run(scenario())


def test_stop_waits_for_the_stream_to_finish():
    """Setting `stop` only makes the body notice on its next chunk.

    The page takes a still immediately after asking for the stop, so a close
    that returned before the count was released would race the capture into a
    409 - the bug this whole file exists for, arriving through a new door.
    """
    gate = LiveGate()

    async def scenario() -> None:
        await gate.enter("tab")
        waiter = asyncio.create_task(gate.stop("tab"))
        await asyncio.sleep(0.05)
        # Not released yet, so the close must still be waiting.
        assert waiter.done() is False
        assert gate.count == 1

        await gate.leave("tab")
        assert await waiter is True
        assert gate.count == 0

    asyncio.run(scenario())


def test_stop_gives_up_on_a_stream_that_will_not_die():
    """A wedged stream must not turn Stop into a hang."""
    gate = LiveGate()

    async def scenario() -> None:
        await gate.enter("tab")
        started = asyncio.get_running_loop().time()
        assert await gate.stop("tab", timeout=0.05) is True
        assert asyncio.get_running_loop().time() - started < 1.0
        # It asked; it could not confirm. The count says so rather than lying.
        assert gate.count == 1

    asyncio.run(scenario())


def test_stopping_an_unknown_token_is_not_an_error():
    gate = LiveGate()

    async def scenario() -> None:
        assert await gate.stop("never-opened") is False
        assert gate.count == 0

    asyncio.run(scenario())


def test_extra_leaves_do_not_drive_the_count_negative():
    gate = LiveGate()

    async def scenario() -> None:
        await gate.leave("stale")
        assert gate.count == 0

    asyncio.run(scenario())


def test_close_endpoint_reports_what_it_did(tmp_path):
    app = _app(tmp_path)

    async def scenario() -> None:
        async with _client(app) as client:
            # Nothing open: an honest false, not a 404 the page has to guess at.
            empty = await client.post("/api/live/close?t=abc")
            assert empty.status_code == 200
            assert empty.json() == {"stopped": False, "live_viewers": 0}

            gate: LiveGate = app.state.gate
            stop = await gate.enter("abc")

            # Stand in for the stream body: the real one watches `stop`, breaks
            # on the next chunk, and releases the gate in its `finally`.
            async def consume() -> None:
                await stop.wait()
                await gate.leave("abc")

            consumer = asyncio.create_task(consume())
            closed = await client.post("/api/live/close?t=abc")
            # The count is already down by the time the answer arrives: that is
            # what lets the page capture immediately after a Stop.
            assert closed.json() == {"stopped": True, "live_viewers": 0}
            assert stop.is_set() is True
            await consumer

            # Without a token there is nothing to stop, and no way to guess.
            assert (await client.post("/api/live/close")).json()["stopped"] is False

    asyncio.run(scenario())


def test_close_all_ends_every_stream():
    """A capture needs the device, and the gate is shared by every device."""
    gate = LiveGate()

    async def scenario() -> None:
        first = await gate.enter("phone")
        second = await gate.enter("desktop")

        async def consume(stop: asyncio.Event, token: str) -> None:
            await stop.wait()
            await gate.leave(token)

        tasks = [
            asyncio.create_task(consume(first, "phone")),
            asyncio.create_task(consume(second, "desktop")),
        ]
        assert await gate.close_all() == 2
        assert gate.count == 0
        await asyncio.gather(*tasks)

    asyncio.run(scenario())


def test_a_still_takes_the_camera_from_another_device(tmp_path):
    """The bug: live view on by default, so *somebody* always holds the gate.

    The reader pressing Take still must not be refused because their own phone,
    or a tab they forgot, is watching - and the answer has to say what it did.
    """
    app = _app(tmp_path)

    async def scenario() -> None:
        gate: LiveGate = app.state.gate
        stop = await gate.enter("the-phone-in-a-pocket")

        async def consume() -> None:
            await stop.wait()
            await gate.leave("the-phone-in-a-pocket")

        consumer = asyncio.create_task(consume())
        async with _client(app) as client:
            res = await client.post("/api/snapshot")
            assert res.status_code == 200
            assert res.headers["x-closed-viewers"] == "1"
            assert int(res.headers["x-frame-id"]) > 0
        assert gate.count == 0
        await consumer

    asyncio.run(scenario())


def test_a_resolution_switch_takes_the_camera_from_another_device(tmp_path):
    """The switch restarts ustreamer, so every stream has to go - and be counted."""
    fake = FakeTiny()
    app = _app(tmp_path, fake)

    async def scenario() -> None:
        gate: LiveGate = app.state.gate
        stop = await gate.enter("a-forgotten-tab")

        async def consume() -> None:
            await stop.wait()
            await gate.leave("a-forgotten-tab")

        consumer = asyncio.create_task(consume())
        async with _client(app) as client:
            res = await client.post("/api/resolution", json={"mode": "4k"})
            assert res.status_code == 200
            body = res.json()
            assert body["mode"] == "4k"
            assert body["width"] == 3840
            assert body["persisted"] is True
            assert body["closed_viewers"] == 1
        assert gate.count == 0
        assert fake.switch_calls == ["4k"]
        await consumer

    asyncio.run(scenario())


def test_a_switch_to_the_current_mode_still_closes_nothing_extra(tmp_path):
    """Nobody watching, nothing to close: the answer says zero, not a guess."""
    fake = FakeTiny()
    app = _app(tmp_path, fake)

    async def scenario() -> None:
        async with _client(app) as client:
            res = await client.post("/api/resolution", json={"mode": "hd"})
            assert res.status_code == 200
            assert res.json()["closed_viewers"] == 0
            assert res.json()["height"] == 1080

    asyncio.run(scenario())


def test_an_unknown_mode_is_refused_before_any_stream_dies(tmp_path):
    """Validate first: a typo must not cost another device its picture."""
    fake = FakeTiny()
    app = _app(tmp_path, fake)

    async def scenario() -> None:
        gate: LiveGate = app.state.gate
        stop = await gate.enter("a-forgotten-tab")
        async with _client(app) as client:
            res = await client.post("/api/resolution", json={"mode": "8k"})
            assert res.status_code == 400
            assert "hd" in res.json()["detail"]
        # The stream was never asked to stop, so the tab behind it still works.
        assert stop.is_set() is False
        assert gate.count == 1
        assert fake.switch_calls == []
        await gate.leave("a-forgotten-tab")

    asyncio.run(scenario())


def test_a_refusal_from_tiny_is_a_400_not_a_crash(tmp_path):
    app = _app(tmp_path, FakeTiny(reject=True))

    async def scenario() -> None:
        async with _client(app) as client:
            res = await client.post("/api/resolution", json={"mode": "4k"})
            assert res.status_code == 400
            assert "unknown mode" in res.json()["detail"]

    asyncio.run(scenario())


def test_a_failed_switch_is_a_503(tmp_path):
    """ustreamer not coming back is an outage, and the page needs the reason."""
    app = _app(tmp_path, FakeTiny(broken=True))

    async def scenario() -> None:
        async with _client(app) as client:
            res = await client.post("/api/resolution", json={"mode": "4k"})
            assert res.status_code == 503
            assert "did not come back" in res.json()["detail"]

    asyncio.run(scenario())


def test_a_missing_resolution_is_not_an_unreachable_camera(tmp_path):
    """The toggle is one button; a side query failing must not dim the whole page."""
    app = _app(tmp_path, FakeTiny(answer=False))

    async def scenario() -> None:
        async with _client(app) as client:
            body = (await client.get("/api/camera")).json()
            assert body["reachable"] is True
            assert body["problems"] == []
            assert body["resolution"] is None

    asyncio.run(scenario())


def test_the_camera_read_carries_the_resolution_mode(tmp_path):
    app = _app(tmp_path, FakeTiny(mode="4k"))

    async def scenario() -> None:
        async with _client(app) as client:
            body = (await client.get("/api/camera")).json()
            assert body["resolution"]["mode"] == "4k"
            assert body["resolution"]["width"] == 3840

    asyncio.run(scenario())
