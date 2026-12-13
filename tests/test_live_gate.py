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
