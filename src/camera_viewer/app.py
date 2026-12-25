"""The camera-viewer application: routes, the live gate, and the page.

One process, one port. It proxies tiny rather than letting the browser talk to
it directly, for three reasons the design note spells out: no second origin and
therefore no CORS, a single place for authentication later, and somewhere to
keep the last-known frame for the idle page.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack, asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

from .config import Config
from .store import FrameStore
from .tiny import TinyClient, TinyRejected, TinyUnavailable
from .weather import WeatherClient

WEB_DIST = Path("web/build")


class BuildAwareStaticFiles(StaticFiles):
    """Static files with cache headers that match the file's name.

    SvelteKit names built assets under `_app/immutable/` with a content hash,
    so those never change under the same URL and can be cached for ever.

    `index.html` has no hash in its name, and it is the file that decides which
    hashed assets a browser asks for. Served with no `Cache-Control` at all,
    browsers apply heuristic freshness to it - and the page then keeps running
    whatever bundle it cached, however many times the container is redeployed.
    That is not hypothetical: on 2026-12-25 a reader's tab was still on the
    Dec 13 build, two deploys later, while the server had been serving the new
    one all morning. `no-cache` means "store it, but always revalidate": the
    ETag makes that a 304 when nothing changed, and the HTML can never be
    stale.
    """

    async def get_response(self, path: str, scope: Any) -> Response:
        response = await super().get_response(path, scope)
        if path.startswith("_app/immutable/"):
            response.headers["cache-control"] = "public, max-age=31536000, immutable"
        else:
            response.headers.setdefault("cache-control", "no-cache")
        return response


class LiveGate:
    """Counts open live viewers, so the view test can refuse to steal the device.

    A Counter, not a boolean: two browser tabs must not close each other's
    stream out from under a third. The count is the only thing standing between
    "take a 4K still" and ustreamer holding /dev/video0 (EBUSY mid-capture).
    """

    def __init__(self) -> None:
        self._count = 0
        # token -> (the event that ends that stream, the event that says it
        # finished). The page sends its token with each stream and can then
        # say "stop that one" - the only release that works when the browser
        # refuses to abort an MJPEG request by itself (Safari never does;
        # Chrome does not once the element is detached).
        #
        # `done` exists because ending a stream is not instantaneous: setting
        # `stop` only makes the body notice on its *next* chunk, and the count
        # is released in that body's `finally`. A caller that has just asked
        # for a stop and immediately takes a still would otherwise race the
        # release and be refused by the very gate it had just lowered.
        self._streams: dict[str, tuple[asyncio.Event, asyncio.Event]] = {}
        self._lock = asyncio.Lock()

    async def enter(self, token: str = "") -> asyncio.Event:
        """Count a viewer and return the event that ends it."""
        stop = asyncio.Event()
        done = asyncio.Event()
        async with self._lock:
            self._count += 1
            if token:
                self._streams[token] = (stop, done)
        return stop

    async def leave(self, token: str = "") -> None:
        done: asyncio.Event | None = None
        async with self._lock:
            self._count = max(0, self._count - 1)
            if token:
                entry = self._streams.pop(token, None)
                done = entry[1] if entry is not None else None
        if done is not None:
            done.set()

    async def stop(self, token: str, timeout: float = 5.0) -> bool:
        """End one stream and wait for it to actually be gone.

        False when that token is not open. True means the count has been
        released too, so a capture issued immediately afterwards is accepted.
        The wait is bounded: a stream that will not die must not turn the
        page's Stop into a hang.
        """
        async with self._lock:
            entry = self._streams.get(token)
        if entry is None:
            return False
        stop, done = entry
        stop.set()
        try:
            await asyncio.wait_for(done.wait(), timeout=timeout)
        except TimeoutError:
            pass
        return True

    async def close_all(self, timeout: float = 5.0) -> int:
        """End every open stream and return how many there were.

        A capture needs the device to itself, and the gate is shared by every
        tab and device on the network - so "is a live view open" is almost
        always true now that the page opens watching. Refusing the capture
        would make the Full-res button unusable whenever the phone in a pocket
        still had a page open, with a message that blames the reader's own
        page. So a deliberate capture takes the camera and says what it closed.
        """
        async with self._lock:
            entries = list(self._streams.values())
        for stop, _ in entries:
            stop.set()
        if entries:
            await asyncio.gather(
                *(asyncio.wait_for(done.wait(), timeout=timeout) for _, done in entries),
                return_exceptions=True,
            )
        return len(entries)

    @property
    def count(self) -> int:
        return self._count


def create_app(
    config: Config | None = None,
    transport: Any = None,
    weather_transport: Any = None,
) -> FastAPI:
    """Build the app.

    `transport` and `weather_transport` are the seams the tests use: a fake
    tiny with no camera, and canned Open-Meteo answers with no network.
    """
    cfg = config or Config.from_env()
    store = FrameStore(cfg.data_dir)
    tiny = TinyClient(
        base_url=cfg.tiny_base_url,
        health_url=cfg.tiny_health_url,
        timeout_s=cfg.tiny_timeout_s,
        transport=transport,
    )
    weather = WeatherClient(
        cfg.weather_lat,
        cfg.weather_lon,
        timeout_s=cfg.weather_timeout_s,
        ttl_s=cfg.weather_ttl_s,
        transport=weather_transport,
    )
    gate = LiveGate()

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        store.init()
        await tiny.open()
        await weather.open()
        try:
            yield
        finally:
            await tiny.close()
            await weather.close()

    app = FastAPI(title="camera-viewer", lifespan=lifespan)
    app.state.config = cfg
    app.state.store = store
    app.state.tiny = tiny
    app.state.weather = weather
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

        # Not a `problem` when this fails: the switch is one button, and a
        # camera whose stream and status line are fine must not be called
        # unreachable because a side query did not answer. The page renders a
        # toggle with no mode selected instead.
        resolution: dict[str, Any] | None = None
        try:
            resolution = await tiny.resolution()
        except TinyUnavailable:
            resolution = None

        # The outside temperature at the camera. Not a `problem` and not part
        # of `reachable`: it comes from a third-party API, and a weather
        # service that is down has nothing to do with whether the camera works.
        # `current()` never raises and the answer is cached, so this costs one
        # quick read most of the time and no request at all for ten minutes
        # after a successful one.
        weather_now: dict[str, Any] | None = None
        try:
            weather_now = await weather.current()
        except Exception:  # noqa: BLE001 - weather is decoration, never the camera
            weather_now = None

        return JSONResponse(
            {
                "reachable": not problems,
                "problems": problems,
                "live_viewers": gate.count,
                "ustreamer": state,
                "tiny": health,
                "resolution": resolution,
                "weather": weather_now,
            }
        )

    @app.post("/api/resolution")
    async def set_resolution(body: dict[str, Any] | None = None) -> JSONResponse:
        """Switch the camera between 1920x1080 and 3840x2160 for everyone.

        This is a mode change, not a capture: it stops and starts ustreamer on
        tiny and every attached stream dies with it. So the streams are closed
        first, deliberately, and the number closed is reported - a reader who
        switched resolution on their phone has no other way to learn that the
        tab on the wall went dark.

        The mode is validated before anything is closed, so a typo cannot cost
        another device its picture.
        """
        mode = str((body or {}).get("mode", "")).strip().lower()
        if mode not in {"hd", "4k"}:
            raise HTTPException(status_code=400, detail="mode must be 'hd' or '4k'")

        closed = await gate.close_all()
        if gate.count:
            raise HTTPException(
                status_code=409,
                detail=f"{gate.count} live view(s) could not be closed; stop them and try again",
            )
        try:
            meta = await tiny.set_resolution(mode)
        except TinyRejected as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except TinyUnavailable as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

        return JSONResponse({**meta, "closed_viewers": closed})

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
        # Take the camera rather than refuse: with live view on by default
        # every open tab holds the gate, and the reader pressing this is
        # asking for one frame, not for everyone else's tab to be considered.
        closed = await gate.close_all()
        if gate.count:
            raise HTTPException(
                status_code=409,
                detail=f"{gate.count} live view(s) could not be closed; stop them and try again",
            )
        try:
            jpeg = await tiny.snapshot()
        except TinyUnavailable as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

        frame = store.save(jpeg, kind="view")
        return Response(
            content=jpeg,
            media_type="image/jpeg",
            headers={"X-Frame-Id": str(frame.id), "X-Closed-Viewers": str(closed)},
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
        """Proxy ustreamer's MJPEG stream, counting viewers for the view test.

        The upstream stream is opened here and held in a stack for the response
        to tear down, rather than opened twice: once to prove the stream is
        healthy (so a dead tiny is a 503, not a broken 200) and once to read
        from. One open, one release of the gate.
        """
        token = request.query_params.get("t", "")
        stop = await gate.enter(token)
        stack = AsyncExitStack()
        try:
            content_type, chunks = await stack.enter_async_context(tiny.open_stream())
        except TinyUnavailable as exc:
            await stack.aclose()
            await gate.leave(token)
            raise HTTPException(status_code=503, detail=str(exc)) from exc

        async def body() -> AsyncIterator[bytes]:
            try:
                async for chunk in chunks():
                    # `stop` is the page's own release (see /api/live/close):
                    # it is the only signal that arrives when the browser -
                    # Safari always, Chrome sometimes - keeps the request
                    # alive after the <img> is gone.
                    if stop.is_set() or await request.is_disconnected():
                        break
                    yield chunk
            except TinyUnavailable:
                # The headers are already sent by the time a mid-stream failure
                # happens, so the honest move is to end the body cleanly and let
                # the page's stall detector report it, rather than inject an
                # error into a multipart stream that is not ours to format.
                pass
            finally:
                await gate.leave(token)
                await stack.aclose()

        # tiny owns the boundary; matching it keeps the parts parseable even if
        # it ever changes (ustreamer's default is --frame today).
        media_type = content_type or "multipart/x-mixed-replace; boundary=--frame"
        return StreamingResponse(body(), media_type=media_type)

    @app.post("/api/live/close")
    async def close_live(t: str = "") -> JSONResponse:
        """End one live stream by its token.

        The page's Stop is not a reliable disconnect: Safari never aborts an
        open `multipart/x-mixed-replace` request, and Chrome keeps reading one
        into a detached <img>. Without this the gate stays raised and every
        capture answers 409 until the container restarts.
        """
        stopped = await gate.stop(t) if t else False
        return JSONResponse({"stopped": stopped, "live_viewers": gate.count})

    if WEB_DIST.is_dir():
        app.mount("/", BuildAwareStaticFiles(directory=str(WEB_DIST), html=True), name="web")
    else:
        @app.get("/")
        async def no_build() -> JSONResponse:
            """A missing bundle is a build step, not an empty request."""
            return JSONResponse(
                status_code=503,
                detail="web/build is missing: run `cd web && npm install && npm run build`",
            )

    return app
