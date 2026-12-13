"""The frame store: the size of a frame is read, not assumed.

The gallery groups captures by resolution, which only works if every row knows
how big its JPEG is. Stills never came with dimensions - the snapshot route has
a blob and nothing else - so the store reads them out of the JPEG header itself.
"""

from __future__ import annotations

import sqlite3
import struct
from datetime import UTC, datetime

from camera_viewer.store import FrameStore, jpeg_dimensions


def jpeg(width: int, height: int, *, app0: bool = True) -> bytes:
    """A JPEG header with the given size, and nothing after the frame header.

    Enough for the parser and not a pixel more: the point is the marker walk,
    not a decoder.
    """
    out = b"\xff\xd8"  # SOI
    if app0:
        payload = b"JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
        out += b"\xff\xe0" + struct.pack(">H", len(payload) + 2) + payload
    sof = b"\x08" + struct.pack(">HH", height, width) + b"\x03" + b"\x01\x11\x00" * 3
    out += b"\xff\xc0" + struct.pack(">H", len(sof) + 2) + sof
    return out + b"\xff\xd9"


def test_the_size_comes_out_of_the_jpeg_header():
    assert jpeg_dimensions(jpeg(3840, 2160)) == (3840, 2160)
    assert jpeg_dimensions(jpeg(1920, 1080, app0=False)) == (1920, 1080)


def test_a_body_that_is_not_a_jpeg_has_no_size():
    assert jpeg_dimensions(b"") is None
    assert jpeg_dimensions(b"not a jpeg at all") is None
    # A real JPEG's header cut off before the frame marker: unknown, not zero.
    assert jpeg_dimensions(b"\xff\xd8\xff\xe0\x00\x10JFIF\x00") is None


def test_a_saved_frame_records_its_own_size(tmp_path):
    store = FrameStore(tmp_path)
    store.init()

    frame = store.save(jpeg(3840, 2160), kind="view")

    assert (frame.width, frame.height) == (3840, 2160)
    # ...and the same after a round trip through SQLite, which is where the
    # gallery actually reads it.
    assert store.recent(1)[0].as_dict()["width"] == 3840


def test_an_explicit_size_still_wins(tmp_path):
    """tiny reports the size of its own capture; that is not a guess to overwrite."""
    store = FrameStore(tmp_path)
    store.init()

    frame = store.save(jpeg(3840, 2160), kind="viewtest", width=100, height=50)

    assert (frame.width, frame.height) == (100, 50)


def test_old_rows_get_their_size_filled_in_at_startup(tmp_path):
    """Rows written before this existed are still groupable, without a migration."""
    store = FrameStore(tmp_path)
    store.init()
    captured = datetime(2026, 1, 2, 3, 4, 5, tzinfo=UTC)
    frame = store.save(jpeg(1920, 1080), kind="view", captured_at=captured)

    # Forgetting the size the way the old code did.
    with sqlite3.connect(store.db_path) as conn:
        conn.execute("UPDATE frames SET width = NULL, height = NULL")

    store.init()  # startup

    again = store.recent(1)[0]
    assert (again.width, again.height) == (1920, 1080)
    assert again.id == frame.id


def test_a_missing_file_does_not_break_startup(tmp_path):
    """The store is a log, not a promise that the disk agrees with it."""
    store = FrameStore(tmp_path)
    store.init()
    store.save(jpeg(1920, 1080))
    with sqlite3.connect(store.db_path) as conn:
        conn.execute("UPDATE frames SET width = NULL, height = NULL")
    for path in (tmp_path / "frames").rglob("*.jpg"):
        path.unlink()

    store.init()  # must not raise

    assert store.recent(1)[0].width is None
