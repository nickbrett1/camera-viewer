#!/usr/bin/env python3
"""Draw the camera-viewer icon and write every raster size the page asks for.

Run from `web/`:  python3 scripts/icons.py

The mark is drawn once in a normalised 0..1 square (see MARK) and sampled at 8x
before being reduced, because a 16 px favicon is mostly made of its corners:
drawing straight at 16 px gives ragged, off-centre pixels, while downsampling a
big one gives edges the browser can live with. `favicon.svg` is the same
geometry by hand, so the tab icon and the PNG fallbacks cannot drift apart.
"""

from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw

STATIC = Path(__file__).resolve().parent.parent / "static"
SUPERSAMPLE = 8

INK = (11, 18, 32, 255)  # slate-950-ish: the page's own background
BRAND = (34, 211, 238, 255)  # cyan-400, the accent the page uses for "go"
RIM = (30, 41, 59, 255)  # slate-800 hairline, so the tile is not a black blob

# One description used by both the PNG writer and (by hand) the SVG.
MARK = {
    "radius": 0.22,
    "body": (0.14, 0.33, 0.86, 0.80),
    "body_radius": 0.10,
    "bump": (0.29, 0.215, 0.53, 0.36),
    "bump_radius": 0.045,
    "lens": (0.50, 0.570, 0.185),
    "pupil": (0.50, 0.570, 0.090),
}


def draw(size: int, *, maskable: bool = False, bleed: bool = False) -> Image.Image:
    """Render the mark at `size` px.

    `maskable` shrinks the glyph into the 80% safe zone Android crops to;
    `bleed` fills the whole canvas with the background instead of rounding it,
    which is what apple-touch-icon wants (iOS applies its own mask).
    """
    canvas = size * SUPERSAMPLE
    image = Image.new("RGBA", (canvas, canvas), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)

    def px(value: float) -> float:
        return value * canvas

    scale = 0.8 if maskable else 1.0

    def box(rect: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
        # Scale about the centre so maskable icons stay centred.
        cx = cy = 0.5
        return (
            px(cx + (rect[0] - cx) * scale),
            px(cy + (rect[1] - cy) * scale),
            px(cx + (rect[2] - cx) * scale),
            px(cy + (rect[3] - cy) * scale),
        )

    def radius(value: float) -> float:
        return px(value * scale)

    if bleed:
        draw.rectangle((0, 0, canvas, canvas), fill=INK)
    else:
        draw.rounded_rectangle(
            (0, 0, canvas - 1, canvas - 1), radius=px(MARK["radius"]), fill=INK, outline=RIM, width=max(1, canvas // 96)
        )

    # Viewfinder bump first, so the body overlaps its bottom edge cleanly.
    draw.rounded_rectangle(box(MARK["bump"]), radius=radius(MARK["bump_radius"]), fill=BRAND)
    draw.rounded_rectangle(box(MARK["body"]), radius=radius(MARK["body_radius"]), fill=BRAND)

    lens_x, lens_y, lens_r = MARK["lens"]
    pupil_x, pupil_y, pupil_r = MARK["pupil"]
    cx = px(0.5 + (lens_x - 0.5) * scale)
    cy = px(0.5 + (lens_y - 0.5) * scale)
    assert (pupil_x, pupil_y) == (lens_x, lens_y), "the pupil must sit in the lens"
    outer = radius(lens_r)
    draw.ellipse((cx - outer, cy - outer, cx + outer, cy + outer), fill=INK)

    pupil = radius(pupil_r)
    draw.ellipse((cx - pupil, cy - pupil, cx + pupil, cy + pupil), fill=BRAND)

    return image.resize((size, size), Image.LANCZOS)


def main() -> None:
    targets = {
        "favicon.png": draw(32),
        "apple-touch-icon.png": draw(180, bleed=True),
        "icon-192.png": draw(192),
        "icon-512.png": draw(512),
        "icon-maskable-512.png": draw(512, maskable=True, bleed=True),
    }
    for name, image in targets.items():
        path = STATIC / name
        image.save(path, optimize=True)
        print(f"{path.relative_to(STATIC.parent)}  {image.size[0]}x{image.size[1]}  {path.stat().st_size} bytes")
    # A 512 view of the small favicon, for eyeballing the shape at tab size.
    draw(16).resize((256, 256), Image.NEAREST).save("/tmp/favicon-16-preview.png")


if __name__ == "__main__":
    main()
