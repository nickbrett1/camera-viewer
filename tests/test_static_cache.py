"""Cache headers for the built page: hashed assets for ever, index.html never stale.

The bug these exist for: `index.html` was served with no `Cache-Control` at
all, so browsers applied heuristic freshness to it and a reader's tab kept
running a build from two deploys ago while the server was serving the new one.
"""

from __future__ import annotations

import asyncio
import contextlib
from pathlib import Path

import httpx

from camera_viewer import app as app_module
from camera_viewer.app import create_app
from camera_viewer.config import Config


class FakeTiny:
    def __call__(self, request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"camera_present": True})


@contextlib.asynccontextmanager
async def _client(app):
    transport = httpx.ASGITransport(app=app)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=transport, base_url="http://viewer") as client:
            yield client


def _dist(tmp_path: Path) -> Path:
    dist = tmp_path / "build"
    (dist / "_app" / "immutable" / "nodes").mkdir(parents=True)
    (dist / "index.html").write_text("<!doctype html><div id=app></div>", encoding="utf-8")
    (dist / "_app" / "immutable" / "nodes" / "2.abc123.js").write_text("export {};", encoding="utf-8")
    (dist / "_app" / "version.json").write_text('{"version":"abc"}', encoding="utf-8")
    return dist


def test_index_html_must_be_revalidated_so_a_tab_cannot_keep_an_old_build(tmp_path, monkeypatch):
    monkeypatch.setattr(app_module, "WEB_DIST", _dist(tmp_path))
    app = create_app(config=Config(data_dir=tmp_path / "data"), transport=httpx.MockTransport(FakeTiny()))

    async def scenario() -> None:
        async with _client(app) as client:
            page = await client.get("/")
            explicit = await client.get("/index.html")
        for response in (page, explicit):
            assert response.status_code == 200
            # no-cache = store, but always revalidate; the ETag makes it cheap.
            assert response.headers["cache-control"] == "no-cache"

    asyncio.run(scenario())


def test_content_hashed_assets_can_be_cached_for_ever(tmp_path, monkeypatch):
    monkeypatch.setattr(app_module, "WEB_DIST", _dist(tmp_path))
    app = create_app(config=Config(data_dir=tmp_path / "data"), transport=httpx.MockTransport(FakeTiny()))

    async def scenario() -> None:
        async with _client(app) as client:
            asset = await client.get("/_app/immutable/nodes/2.abc123.js")
            version = await client.get("/_app/version.json")
        assert asset.status_code == 200
        assert "immutable" in asset.headers["cache-control"]
        assert "max-age=31536000" in asset.headers["cache-control"]
        # Not content-addressed: it names the current build, so it revalidates.
        assert version.status_code == 200
        assert version.headers["cache-control"] == "no-cache"

    asyncio.run(scenario())


def test_the_api_is_not_caught_by_the_static_cache_rules(tmp_path, monkeypatch):
    monkeypatch.setattr(app_module, "WEB_DIST", _dist(tmp_path))
    app = create_app(config=Config(data_dir=tmp_path / "data"), transport=httpx.MockTransport(FakeTiny()))

    async def scenario() -> None:
        async with _client(app) as client:
            body = (await client.get("/api/camera")).json()
        assert body["reachable"] is True

    asyncio.run(scenario())
