"""Draw the Sahri app icon (assets/sahri.ico): the gauge from the favicon, rendered big and downsampled.

Run once after changing the brand mark:  py tools/make_icon.py
"""
from __future__ import annotations

import os

from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "assets", "sahri.ico")

BG = (21, 22, 23, 255)          # #151617
AMBER = (255, 178, 74, 255)     # #ffb24a
LIGHT = (234, 231, 224, 255)    # #eae7e0

S = 1024  # supersampled canvas; the design grid is 32 units, so 1 unit = 32 px
UNIT = S / 32


def draw_icon() -> Image.Image:
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([0, 0, S - 1, S - 1], radius=8 * UNIT, fill=BG)

    # Gauge arc: centre (16, 22), radius 11, from 9 o'clock over the top to 3 o'clock.
    cx, cy, r = 16 * UNIT, 22 * UNIT, 11 * UNIT
    stroke = int(round(2.4 * UNIT))
    d.arc([cx - r, cy - r, cx + r, cy + r], start=180, end=360, fill=AMBER, width=stroke)

    # Needle from the hub to (22, 14) with round caps.
    x0, y0 = cx, cy
    x1, y1 = 22 * UNIT, 14 * UNIT
    d.line([x0, y0, x1, y1], fill=LIGHT, width=int(round(2.4 * UNIT)))
    cap = 1.2 * UNIT
    for x, y in ((x0, y0), (x1, y1)):
        d.ellipse([x - cap, y - cap, x + cap, y + cap], fill=LIGHT)

    # Hub dot.
    hub = 2.0 * UNIT
    d.ellipse([cx - hub, cy - hub, cx + hub, cy + hub], fill=LIGHT)
    return img


def main() -> None:
    big = draw_icon()
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    sizes = [(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (24, 24), (16, 16)]
    big.resize((256, 256), Image.LANCZOS).save(OUT, format="ICO", sizes=sizes)
    print(f"wrote {OUT} ({os.path.getsize(OUT)} bytes)")


if __name__ == "__main__":
    main()
