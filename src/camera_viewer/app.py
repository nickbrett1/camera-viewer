"""The camera-viewer application: routes, the live gate, and the page.

One process, one port. It proxies tiny rather than letting the browser talk to
it directly, for three reasons the design note spells out: no second origin and
therefore no CORS, a single place for authentication later, and somewhere to
keep the last-known frame for the idle page.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

from .config import Config
from .store import FrameStore
from .tiny import TinyClient, TinyUnavailable

WEB_DIST = Path("web/dist")


class LiveGate:
    """Counts open live viewers, so the view test can refuse to steal the device.

    A Counter, not a boolean: two browser tabs must not close each other's
    stream out from under a third. The count is the only thing standing between
    "take a 4K still" and ustreamer holding /dev/video0 (EBUSY mid-capture).
    """

    def __init__(self) -> None:
        self._count = 0
        self._lock = asyncio.Lock()

    async def enter(self) -> None:
        async with self._lock:
            self._count += 1

    async def leave(self) -> None:
        async with self._lock:
            self._count = max(0, self._count - 1)

    @property
    def count(self) -> int:
        return self._count


def create_app(
    config: Config | None = None,
    transport: Any = None,
) -> FastAPI:
    """Build the app. `transport` is the seam the fake-tiny tests use."""
    cfg = config or Config.from_env()
    store = FrameStore(cfg.data_dir)
    tiny = TinyClient(
        base_url=cfg.tiny_base_url,
        health_url=cfg.tiny_health_url,
        timeout_s=cfg.tiny_timeout_s,
        transport=transport,
    )
    gate = LiveGate()

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        store.init()
        await tiny.open()
        try:
            yield
        finally:
            await tiny.close()

    app = FastAPI(title="camera-viewer", lifespan=lifespan)
    app.state.config = cfg
    app.state.store = store
    app.state.tiny = tiny
    app.state.gate = gate

    @app.get("/healthz")
    async def healthz() -> dict[str, str]:
        """Liveness only. Deliberately does not call tiny.

        A healthcheck that reaches the camera marks this container unhealthy
        whenever the camera is unplugged, and Docker then restarts a viewer that
        is working perfectly - it just has nothing to show.
        """
        return {"status": "ok"}

    @app.get("/api/camera")
    async def camera() -> JSONResponse:
        """What the camera is doing right now, as the page's status line needs it.

        Never raises: an unreachable tiny is a state the page renders, not a
        500 the page has to guess about.
        """
        state: dict[str, Any] = {}
        health: dict[str, Any] = {}
        problems: list[str] = []

        try:
            state = await tiny.state()
        except TinyUnavailable as exc:
            problems.append(f"ustreamer: {exc}")

        try:
            health = await tiny.health()
        except TinyUnavailable as exc:
            problems.append(f"health: {exc}")

        return JSONResponse(
            {
                "reachable": not problems,
                "problems": problems,
                "live_viewers": gate.count,
                "ustreamer": state,
                "tiny": health,
            }
        )

    @app.get("/api/frame/meta")
    async def frame_meta() -> JSONResponse:
        """Metadata for the last stored frame, for the idle page's status line."""
        frame = store.latest()
        if frame is None:
            return JSONResponse({"has_frame": False, "frame": None})
        return JSONResponse({"has_frame": True, "frame": frame.as_dict()})

    @app.post("/api/snapshot")
    async def snapshot() -> Response:
        """Take one still, store it, and return it."""
        if gate.count:
            raise HTTPException(
                status_code=409,
                detail="a live view is open; stop it before taking a still",
            )
        try:
            jpeg = await tiny.snapshot()
        except TinyUnavailable as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

        frame = store.save(jpeg, kind="view")
        return Response(
            content=jpeg,
            media_type="image/jpeg",
            headers={"X-Frame-Id": str(frame.id)},
        )

    @app.get("/api/frames")
    async def frames(limit: int = 20) -> JSONResponse:
        """The newest stored frames, newest first."""
        return JSONResponse({"frames": [f.as_dict() for f in store.recent(limit)]})

    @app.get("/api/frames/{rel_path:path}")
    async def frame_file(rel_path: str) -> FileResponse:
        """Serve one stored JPEG. Path is contained to the frames tree."""
        path = store.frame_file(rel_path)
        if path is None:
            raise HTTPException(status_code=404, detail="no such frame")
        return FileResponse(path, media_type="image/jpeg")

    @app.get("/api/live")
    async def live(request: Request) -> StreamingResponse:
        """Proxy ustreamer's MJPEG stream, counting viewers for the view test."""
        await gate.enter()

        async def body() -> AsyncIterator[bytes]:
            try:
                async with tiny.open_stream() as (_, chunks):
                    async for chunk in chunks():
                        if await request.is_disconnected():
                            break
                        yield chunk
            except TinyUnavailable as exc:
                # The headers are already sent by the time a mid-stream failure
                # happens, so the honest move is to end the body cleanly and let
                # the page's stall detector report it, rather than inject an
                # error into a multipart stream that is not ours to format.
                yield b""
                _ = exc
            finally:
                await gate.leave()

        try:
            async with tiny.open_stream() as (content_type, _):
                _ = content_type
        except TinyUnavailable as exc:
            await gate.leave()
            raise HTTPException(status_code=503, detail=str(exc)) from exc

        # The content type has to be read from tiny, which means opening the
        # upstream stream inside the generator; the probe above only proves it
        # opens, so a dead tiny becomes a 503 instead of a broken response.
        async def typed_body() -> AsyncIterator[bytes]:
            try:
                async with tiny.open_stream() as (content_type, chunks):
                    _ = content_type
                    async for chunk in chunks():
                        if await request.is_disconnected():
                            break
                        yield chunk
            except TinyUnavailable:
                yield b""
            finally:
                await gate.leave()

        return StreamingResponse(
            typed_body(),
            media_type="multipart/x-mixed-replace; boundary=--frame",
        )

    @app.post("/api/viewtest")
    async def viewtest() -> JSONResponse:
        """One-shot full-resolution capture: tiny stops ustreamer, shoots, restarts.

        Refuses while a live view is open. tiny would also refuse, but a 409
        from here is the one the page can explain without a round trip.
        """
        if gate.count:
            raise HTTPException(
                status_code=409,
                detail="a live view is open; stop it before running the view test",
            )
        try:
            meta = await tiny.viewtest()
            jpeg = await tiny.viewtest_image()
        except TinyUnavailable as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

        width = meta.get("width")
        height = meta.get("height")
        frame = store.save(
            jpeg,
            kind="viewtest",
            width=width if isinstance(width, int) else None,
            height=height if isinstance(height, int) else None,
        )
        return JSONResponse({"frame": frame.as_dict(), "tiny": meta})

    if WEB_DIST.is_dir():
        app.mount("/", StaticFiles(directory=str(WEB_DIST), html=True), name="web")
    else:
        @app.get("/")
        async def no_build() -> JSONResponse:
            """A missing bundle is a build step, not an empty request."""
            return JSONResponse(
                status_code=503,
                detail="web/dist is missing: run `cd web && npm ci && npm run build`",
            )

    return app
