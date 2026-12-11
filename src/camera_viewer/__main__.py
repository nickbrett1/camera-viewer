"""Process entry point: serve the FastAPI app with uvicorn.

There is exactly one application, and this module is the only entry point to
it. That matters more than it looks: the generated harness used to serve
`web/build` with the stdlib HTTP server and knew nothing about `app.py`, so a
container built from this repo answered `GET /` and `/healthz` while every
`/api/*` route - the whole live-view feature - returned 404. A green
healthcheck hid it, because a healthcheck can only report what it asks about.

`app.py` owns the routes *and* the static mount, so serving `create_app()` here
gives local `python -m camera_viewer` and the container's `CMD` the same code
path. Host and port come from `Config`, the same object the app reads, so the
bind port, the image's EXPOSE, the healthcheck and compose cannot drift apart
again.
"""

from __future__ import annotations

import uvicorn

from .app import create_app
from .config import Config


def main() -> int:
    cfg = Config.from_env()
    uvicorn.run(create_app(cfg), host=cfg.host, port=cfg.port)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
