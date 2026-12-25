"""Runtime configuration, read once from the environment.

Everything here has a working default so the container starts with no `.env`
at all, which is what the smoke test needs. The two tiny URLs are hostnames,
never IPs (house rule): the container inherits the host's resolver.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

# One port everywhere: the app binds it, compose publishes it, the image
# EXPOSEs it and the healthcheck asks for it. genproj generated 3000 here and
# 8850 in compose; a container that binds 3000 behind a 8850 publish answers
# nothing, and the healthcheck fails against itself.
DEFAULT_PORT = 8850


def _float(name: str, default: float) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return float(raw)
    except ValueError:
        return default


def _int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return int(raw)
    except ValueError:
        return default


# Where the camera is, for the outside temperature. Manhattan's West Side, the
# city the camera looks out over; Open-Meteo's grid is a few kilometres wide,
# so any point in the city gives the same answer to a tenth of a degree and a
# street-level address would be false precision. Override with WEATHER_LAT /
# WEATHER_LON, or set both to "none" to switch the reading off.
DEFAULT_WEATHER_LAT = 40.7712
DEFAULT_WEATHER_LON = -73.9896


def _optional_float(name: str, default: float | None) -> float | None:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    if raw.lower() in {"none", "off", "false"}:
        return None
    try:
        return float(raw)
    except ValueError:
        return default


@dataclass(frozen=True)
class Config:
    """Resolved settings for one process."""

    tiny_base_url: str = "http://tiny:8080"
    tiny_health_url: str = "http://tiny:8081"
    tiny_timeout_s: float = 4.0
    # 0 means the always-on sampler is off. It stays off until dataset
    # collection gets its own decision; nothing here may switch it on.
    snapshot_poll_s: float = 0.0
    live_fps_cap: int = 15
    # Outside temperature at the camera, from Open-Meteo (no API key). None on
    # either coordinate switches the reading off.
    weather_lat: float | None = DEFAULT_WEATHER_LAT
    weather_lon: float | None = DEFAULT_WEATHER_LON
    weather_timeout_s: float = 4.0
    weather_ttl_s: float = 600.0
    data_dir: Path = Path("/data")
    host: str = "0.0.0.0"
    port: int = DEFAULT_PORT

    @property
    def frames_dir(self) -> Path:
        return self.data_dir / "frames"

    @property
    def db_path(self) -> Path:
        return self.data_dir / "camera-viewer.db"

    @classmethod
    def from_env(cls) -> Config:
        return cls(
            tiny_base_url=os.environ.get("TINY_BASE_URL", cls.tiny_base_url).rstrip("/"),
            tiny_health_url=os.environ.get("TINY_HEALTH_URL", cls.tiny_health_url).rstrip("/"),
            tiny_timeout_s=_float("TINY_TIMEOUT_S", cls.tiny_timeout_s),
            snapshot_poll_s=_float("SNAPSHOT_POLL_S", cls.snapshot_poll_s),
            live_fps_cap=_int("LIVE_FPS_CAP", cls.live_fps_cap),
            weather_lat=_optional_float("WEATHER_LAT", cls.weather_lat),
            weather_lon=_optional_float("WEATHER_LON", cls.weather_lon),
            weather_timeout_s=_float("WEATHER_TIMEOUT_S", cls.weather_timeout_s),
            weather_ttl_s=_float("WEATHER_TTL_S", cls.weather_ttl_s),
            data_dir=Path(os.environ.get("DATA_DIR", str(cls.data_dir))),
            host=os.environ.get("HOST", cls.host),
            port=_int("PORT", DEFAULT_PORT),
        )
