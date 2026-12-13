"""The live gate: who counts, and who can be told to stop.

The bug these exist for: Safari never aborts an open `multipart/x-mixed-replace`
request, and Chrome keeps reading one into a detached <img>, so a browser
"Stop" does not necessarily disconnect anything. The page therefore releases
its stream by token, and the gate has to honour that without disturbing other
viewers.
"""

from __future__ import annotations

import asyncio

import httpx

from camera_viewer.app import LiveGate, create_app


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

        assert await gate.stop("tab-1") is True
        assert first.is_set() is True
        # Two tabs must not close each other's stream.
        assert second.is_set() is False

        await gate.leave("tab-1")
        assert gate.count == 1
        await gate.leave("tab-2")
        assert gate.count == 0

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


def test_close_endpoint_reports_what_it_did():
    app = create_app()

    async def scenario() -> None:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://viewer") as client:
            # Nothing open: an honest false, not a 404 the page has to guess at.
            empty = await client.post("/api/live/close?t=abc")
            assert empty.status_code == 200
            assert empty.json() == {"stopped": False, "live_viewers": 0}

            gate: LiveGate = app.state.gate
            stop = await gate.enter("abc")
            closed = await client.post("/api/live/close?t=abc")
            assert closed.json() == {"stopped": True, "live_viewers": 1}
            assert stop.is_set() is True

            # Without a token there is nothing to stop, and no way to guess.
            assert (await client.post("/api/live/close")).json()["stopped"] is False

    asyncio.run(scenario())
