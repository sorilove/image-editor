"""Fully decode one upload, discard attached metadata and normalize orientation."""

import json
import sys

from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = 16_777_216
try:
    with Image.open(sys.argv[1], formats=["PNG", "WEBP", "JPEG"]) as im:
        if (
            im.width * im.height > Image.MAX_IMAGE_PIXELS
            or max(im.size) > 8192
            or min(im.size) < 16
            or max(im.size) > min(im.size) * 8
            or getattr(im, "n_frames", 1) != 1
        ):
            raise ValueError()
        im.load()
        clean = ImageOps.exif_transpose(im).convert("RGBA")
        clean.info.clear()
        clean.save(sys.argv[2], "PNG", compress_level=3)
        print(json.dumps(dict(width=clean.width, height=clean.height)))
except Exception:
    sys.exit(1)
