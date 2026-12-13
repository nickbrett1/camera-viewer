"""The frame store: one JPEG per capture on disk, one row per capture in SQLite.

Deliberately small. There is no queue, no retention sweeper and no clock: this
viewer writes a frame only when a person asked for one. The `kind` column is
what will later separate a view-test still from a dataset sample, so the
sampler can be added without a migration.
"""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS frames (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    captured_at TEXT    NOT NULL,
    path        TEXT    NOT NULL,
    bytes       INTEGER NOT NULL,
    width       INTEGER,
    height      INTEGER,
    kind        TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS frames_captured_at ON frames (captured_at DESC);
"""

# JPEG start-of-frame markers carry the picture's dimensions. Reading them is a
# scan of a few hundred bytes, not a decode, so the store can know how big a
# frame is for the price of a header read.
_SOF_MARKERS = frozenset({0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF})


def jpeg_dimensions(data: bytes) -> tuple[int, int] | None:
    """`(width, height)` from a JPEG's own header, or None if it cannot be read.

    Only the marker segments before the scan data are walked. A truncated or
    non-JPEG body returns None rather than a guess: an unknown size is honest,
    and the gallery has a group for it.
    """
    if len(data) < 4 or data[0:2] != b"\xff\xd8":
        return None
    offset = 2
    end = len(data)
    while offset + 9 <= end:
        if data[offset] != 0xFF:
            offset += 1
            continue
        marker = data[offset + 1]
        offset += 2
        # Standalone markers carry no length field.
        if marker == 0x01 or 0xD0 <= marker <= 0xD9:
            continue
        if offset + 2 > end:
            return None
        length = int.from_bytes(data[offset : offset + 2], "big")
        if length < 2:
            return None
        if marker in _SOF_MARKERS:
            if offset + 7 > end:
                return None
            height = int.from_bytes(data[offset + 3 : offset + 5], "big")
            width = int.from_bytes(data[offset + 5 : offset + 7], "big")
            return (width, height) if width and height else None
        offset += length
    return None


# kind: 'view' = a still taken through the normal snapshot route,
#       'viewtest' = the one-shot full-resolution capture,
#       'manual' = reserved for anything a future button asks for.
KINDS = ("view", "viewtest", "manual")


@dataclass(frozen=True)
class Frame:
    """One stored capture, as the API reports it."""

    id: int
    captured_at: datetime
    path: str
    size_bytes: int
    width: int | None
    height: int | None
    kind: str

    def as_dict(self) -> dict[str, object]:
        return {
            "id": self.id,
            "captured_at": self.captured_at.isoformat().replace("+00:00", "Z"),
            "url": self.path,
            "bytes": self.size_bytes,
            "width": self.width,
            "height": self.height,
            "kind": self.kind,
        }


class FrameStore:
    """SQLite rows plus the JPEGs they point at, under one directory."""

    def __init__(self, data_dir: Path) -> None:
        self.data_dir = Path(data_dir)
        self.frames_dir = self.data_dir / "frames"
        self.db_path = self.data_dir / "camera-viewer.db"

    def init(self) -> None:
        """Create the data directory and the schema. Idempotent."""
        self.frames_dir.mkdir(parents=True, exist_ok=True)
        with self._connect() as conn:
            conn.executescript(SCHEMA)
        self._record_missing_sizes()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        return conn

    def _relative(self, captured_at: datetime) -> Path:
        """frames/YYYY/MM/DD - a date tree, so a directory listing is readable."""
        return Path(
            f"{captured_at:%Y}", f"{captured_at:%m}", f"{captured_at:%d}",
        )

    def save(
        self,
        jpeg: bytes,
        kind: str = "view",
        width: int | None = None,
        height: int | None = None,
        captured_at: datetime | None = None,
    ) -> Frame:
        """Write a JPEG and record it. Returns the stored row."""
        if kind not in KINDS:
            raise ValueError(f"unknown frame kind: {kind}")

        if width is None or height is None:
            # The JPEG already says how big it is; asking the caller to know is
            # how the store ended up full of nulls it could not group by.
            measured = jpeg_dimensions(jpeg)
            if measured is not None:
                width, height = measured

        stamp = captured_at or datetime.now(UTC)
        if stamp.tzinfo is None:
            stamp = stamp.replace(tzinfo=UTC)

        rel_dir = self._relative(stamp)
        (self.frames_dir / rel_dir).mkdir(parents=True, exist_ok=True)
        # Microseconds keep two captures in the same second from overwriting
        # each other, which matters for the view test beside a live snapshot.
        name = f"{stamp:%Y%m%dT%H%M%S%f}Z-{kind}.jpg"
        rel_path = rel_dir / name
        (self.frames_dir / rel_path).write_bytes(jpeg)

        with self._connect() as conn:
            cur = conn.execute(
                "INSERT INTO frames (captured_at, path, bytes, width, height, kind)"
                " VALUES (?, ?, ?, ?, ?, ?)",
                (
                    stamp.isoformat(),
                    f"/api/frames/{rel_path.as_posix()}",
                    len(jpeg),
                    width,
                    height,
                    kind,
                ),
            )
            frame_id = int(cur.lastrowid or 0)

        return Frame(
            id=frame_id,
            captured_at=stamp,
            path=f"/api/frames/{rel_path.as_posix()}",
            size_bytes=len(jpeg),
            width=width,
            height=height,
            kind=kind,
        )

    def _record_missing_sizes(self) -> None:
        """Fill in dimensions for rows written before the store read them.

        One pass at startup over a handful of files, and a no-op afterwards -
        cheaper than a migration and it means the gallery's groups are right
        for frames captured by every earlier version of this app.
        """
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT id, path FROM frames WHERE width IS NULL OR height IS NULL"
            ).fetchall()
        for row in rows:
            rel = str(row["path"]).removeprefix("/api/frames/")
            path = self.frame_file(rel)
            if path is None:
                continue
            measured = jpeg_dimensions(path.read_bytes())
            if measured is None:
                continue
            with self._connect() as conn:
                conn.execute(
                    "UPDATE frames SET width = ?, height = ? WHERE id = ?",
                    (measured[0], measured[1], int(row["id"])),
                )

    def latest(self, kind: str | None = None) -> Frame | None:
        """The newest frame, optionally of one kind. None when the store is empty."""
        sql = "SELECT * FROM frames"
        params: tuple[object, ...] = ()
        if kind is not None:
            sql += " WHERE kind = ?"
            params = (kind,)
        sql += " ORDER BY captured_at DESC, id DESC LIMIT 1"

        with self._connect() as conn:
            row = conn.execute(sql, params).fetchone()
        return self._row_to_frame(row) if row is not None else None

    def recent(self, limit: int = 20) -> list[Frame]:
        """The newest frames, newest first."""
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM frames ORDER BY captured_at DESC, id DESC LIMIT ?",
                (max(1, min(limit, 200)),),
            ).fetchall()
        return [self._row_to_frame(row) for row in rows]

    def frame_file(self, rel_path: str) -> Path | None:
        """Resolve a stored path to a file, refusing anything outside the tree."""
        candidate = (self.frames_dir / rel_path).resolve()
        root = self.frames_dir.resolve()
        if root not in candidate.parents and candidate != root:
            return None
        return candidate if candidate.is_file() else None

    @staticmethod
    def _row_to_frame(row: sqlite3.Row) -> Frame:
        return Frame(
            id=int(row["id"]),
            captured_at=datetime.fromisoformat(row["captured_at"]),
            path=str(row["path"]),
            size_bytes=int(row["bytes"]),
            width=row["width"],
            height=row["height"],
            kind=str(row["kind"]),
        )
