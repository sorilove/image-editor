"""Feed each Qwen reference on its own patch grid, independent of the output."""

import math
from contextlib import contextmanager

from edit_size import padded, read
from PIL import Image


def native_size(width, height):
    # Both vision processors require 32px tiles and 64..16384 tiles per image.
    # Keep this rounding in sync with originalReference in the dashboard.
    scale = max(1, 256 / math.sqrt(width * height))
    w, h = (math.ceil(n * scale / 32) * 32 for n in (width, height))
    if w * h > 4096**2:
        # Uploads already fit the pixel limit, but rounding up can exceed it.
        w, h = (n // 32 * 32 for n in (width, height))
    return w, h


def prepare_originals(paths, plan=None):
    images = []
    for index, path in enumerate(paths):
        source = plan.source if index == 0 and plan else read(path, "RGBA")
        w, h = native_size(*source.size)
        if source.width > w or source.height > h:
            source = source.copy()
            source.thumbnail((w, h), Image.Resampling.LANCZOS)
        x, y = (w - source.width) // 2, (h - source.height) // 2
        images.append(padded(source, (w, h), (x, y, x + source.width, y + source.height)))
    return images


def dimensions(images):
    return [{"width": image.width, "height": image.height} for image in images]


def preview_dimensions(paths):
    result = []
    for path in paths:
        with Image.open(path) as image:
            width, height = native_size(*image.size)
        result.append({"width": width, "height": height})
    return result


@contextmanager
def torch_originals(module, images):
    """Diffusers first requests a default output, then one size per reference."""
    original = module.calculate_dimensions
    index = -1

    def per_image(area, ratio):
        nonlocal index
        if index == -1:
            index = 0
            return original(area, ratio)
        image = images[index]
        if not math.isclose(ratio, image.width / image.height):
            raise ValueError("Unexpected Qwen reference order")
        index += 1
        return image.width, image.height, None

    # Workers run a single job at a time. Limit the override to one invocation.
    module.calculate_dimensions = per_image
    try:
        yield
        if index != len(images):
            raise ValueError("Qwen did not process all native references")
    finally:
        module.calculate_dimensions = original


@contextmanager
def mlx_originals(module, images, source, *, native=True):
    """Keep the work image separate from original or fixed-size reference inputs.

    The pinned edit pipeline opens each reference, converts it to RGBA and
    resizes it once for conditioning. Its later resize for mask/strength must
    instead use the work image, which may include padding or AI upscaling.
    """
    original = module.open_oriented
    remaining = {id(image): image for image in images}

    class Reference:
        def __init__(self, image):
            self.image = image
            self.width, self.height = image.size

        def convert(self, mode):
            if mode != "RGBA":
                raise ValueError("Unexpected Qwen reference format")
            return self

        def resize(self, size, resample):
            if remaining.pop(id(self.image), None) is not None:
                return self.image if native else self.image.resize(size, resample)
            return source.resize(size, resample)

    def open_reference(path):
        return Reference(path) if id(path) in remaining else original(path)

    module.open_oriented = open_reference
    try:
        yield
        if remaining:
            raise ValueError("MFLUX did not process all native references")
    finally:
        module.open_oriented = original
