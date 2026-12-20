"""Proportional edit canvases. Keep unpadded source pixels for the final mask."""

import math
import time

from PIL import Image, ImageOps

LANCZOS = Image.Resampling.LANCZOS
BILINEAR = Image.Resampling.BILINEAR
PRESETS = {"fast": 512, "balanced": 768, "quality": 1024}


class PaddingTooSmall(ValueError):
    pass


class UpscaleError(RuntimeError):
    pass


def budget(req, available_mib=None):
    mode = req.get("edit_size", "off")
    if mode != "auto":
        return PRESETS[mode]
    if available_mib is not None and available_mib < 1024:
        return 384
    if len(req["reference_paths"]) > 1 or req.get("reference_size") == 512:
        return 512
    if available_mib is None:
        return 768
    return 1024 if available_mib >= 12288 else 768 if available_mib >= 6144 else 512


def reference_budget(req, plan, default=1024):
    """The model's reference budget is independent of the output latent grid."""
    override = req.get("reference_override")
    if override == "auto":
        return None  # Each original has its own grid, independent of the edit canvas.
    if override is not None:
        if override not in (512, 768, 1024, 1280, 1536, 2048):
            raise ValueError("Unsupported reference resolution")
        return override
    multiple = len(req.get("reference_paths", [])) > 1
    base = req.get("reference_size", 512 if multiple else default)
    if plan is None:
        return base
    if multiple and plan.method != "pad":
        return min(base, plan.side)
    return plan.side


def canvas_size(size, side):
    # Bound extreme panoramas too. Fit the actual content inside this grid.
    ratio = min(8, max(1 / 8, size[0] / size[1]))

    def grid(n):
        return max(256, min(2048, round(n / 32) * 32))

    w, h = grid(side * math.sqrt(ratio)), grid(side / math.sqrt(ratio))
    limit = side * side // 256
    return min(w, limit), min(h, limit)


def read(path, mode):
    with Image.open(path) as source:
        return ImageOps.exif_transpose(source).convert(mode)


def native_canvas(size, side):
    """Keep source pixels at 1:1 on the work canvas and on the default reference grid."""
    w, h = size
    # Qwen normalizes its input to side**2 pixels, rounding each axis to 32.
    # Choose a fixed point of that calculation which contains the original.
    matches = []
    for width in range(max(256, math.ceil(w / 32) * 32), 2049, 32):
        ideal = side**2 / width
        for height in range(
            max(256, math.floor(ideal / 32) * 32),
            min(2048, math.ceil(ideal / 32) * 32) + 1,
            32,
        ):
            if height < h:
                continue
            scale = side / math.sqrt(width * height)
            if all(round(n * scale / 32) * 32 == n for n in (width, height)):
                matches.append((width, height))
    if not matches:
        raise PaddingTooSmall("Original does not fit the padding canvas")
    return min(matches, key=lambda c: abs(math.log(c[0] * h / (c[1] * w))))


def padded(image, canvas, box, mask=False):
    x, y, right, bottom = box
    w, h = canvas
    size = (right - x, bottom - y)
    scaled = (
        image
        if size == image.size
        else image.resize(size, BILINEAR if mask else LANCZOS)
    )
    if scaled.size == canvas:
        return scaled
    result = Image.new(image.mode, canvas)
    result.paste(scaled, (x, y))
    if mask:
        return result
    # Extend edge pixels instead of adding high-contrast bars to the prompt.
    for src, dst in (
        ((x, y, x + 1, bottom), (0, y, x, bottom)),
        ((right - 1, y, right, bottom), (right, y, w, bottom)),
        ((0, y, w, y + 1), (0, 0, w, y)),
        ((0, bottom - 1, w, bottom), (0, bottom, w, h)),
    ):
        width, height = dst[2] - dst[0], dst[3] - dst[1]
        if width and height:
            result.paste(
                result.crop(src).resize((width, height), Image.Resampling.NEAREST), dst
            )
    return result


def geometry(size, method, side, auto):
    """Shared by the dashboard's dry run and the actual editor. No pixels or GPU needed."""
    if method not in {"lanczos", "pad", "ai"}:
        raise ValueError("Unknown edit method")
    if method == "pad":
        try:
            canvas = native_canvas(size, side)
        except PaddingTooSmall:
            if side != 384 or not auto:
                raise
            # A low-memory grid can be smaller than the original. Keep the 1:1 promise.
            side = 512
            canvas = native_canvas(size, side)
        return side, canvas, size
    canvas = canvas_size(size, side)
    if auto and method == "lanczos" and min(size) >= 224 and math.prod(size) <= side**2:
        # Keep a small source near its native dimensions in automatic mode.
        canvas = tuple(
            min(c, math.ceil(n / 32) * 32) for c, n in zip(canvas, size, strict=True)
        )
    scale = min(c / n for c, n in zip(canvas, size, strict=True))
    return side, canvas, tuple(max(1, round(n * scale)) for n in size)


def preview_sizes(size, reference_size):
    """Fixed presets plus possible automatic choices before the model is loaded."""
    auto = {
        "edit_size": "auto",
        "reference_paths": [None],
        "reference_size": reference_size,
    }
    variants = {
        **PRESETS,
        "auto": budget(auto),
        "auto_multiple": budget({**auto, "reference_paths": [None, None]}),
        "auto_low": budget(auto, 0),
        "auto_high": budget(auto, 12288),
    }
    plans = {}
    for preset, side in variants.items():
        plans[preset] = {}
        for method in ("lanczos", "pad", "ai"):
            try:
                actual, (w, h), (cw, ch) = geometry(
                    size, method, side, preset not in PRESETS
                )
                plans[preset][method] = {
                    "side": actual,
                    "work_width": w,
                    "work_height": h,
                    "content_width": cw,
                    "content_height": ch,
                }
            except PaddingTooSmall:
                plans[preset][method] = None
    return plans


def ai_resize(image, size):
    start = time.perf_counter()
    try:
        from upscaler import upscale

        result, sha = upscale(image, size)
    except Exception as exc:
        raise UpscaleError("Real-ESRGAN failed") from exc
    return result, sha, time.perf_counter() - start


class EditPlan:
    def __init__(self, req, available_mib=None, *, simulate=False, progress=None, resumed=False):
        start = time.perf_counter()
        self.method = req.get("edit_method", "lanczos")
        self.source = read(req["reference_paths"][0], "RGBA")
        self.side, self.canvas, scaled = geometry(
            self.source.size,
            self.method,
            budget(req, available_mib),
            req["edit_size"] == "auto",
        )
        x, y = ((n - s) // 2 for n, s in zip(self.canvas, scaled, strict=True))
        self.box = (x, y, x + scaled[0], y + scaled[1])
        self.final = self.source.size if req.get("restore_size", True) else scaled
        self.restore_ai = (
            not simulate
            and req.get("restore_method") == "ai"
            and any(f > s for f, s in zip(self.final, scaled, strict=True))
        )
        self.restore_sha = None
        self.restore_seconds = 0.0
        self.restore_count = 0
        content = self.source
        self.ai_sha = None
        self.ai_seconds = 0.0
        if (
            self.method == "ai"
            and not resumed
            and scaled[0] * scaled[1] > math.prod(self.source.size)
            and not simulate
        ):
            if progress:
                progress("upscaling")
            content, self.ai_sha, self.ai_seconds = ai_resize(self.source, scaled)
        self.image = padded(content, self.canvas, self.box)
        self.matte = self.mask = None
        if req.get("mask_path"):
            self.matte = read(req["mask_path"], "L")
            if self.matte.size != self.source.size:
                raise ValueError("Mask and source sizes differ")
            self.mask = padded(self.matte, self.canvas, self.box, True)
        self.seconds = time.perf_counter() - start

    def model_input(self, reference_side):
        """Avoid shrinking a large original to a smaller work grid before encoding it."""
        x, y, right, bottom = self.box
        if reference_side <= self.side or (
            self.source.width <= right - x and self.source.height <= bottom - y
        ):
            return self.image
        # A proportional copy of the same padded frame keeps masks, strength blending
        # and the result crop aligned. Qwen sizes this copy to the chosen budget.
        factor = math.ceil(reference_side / self.side)
        return padded(
            self.source,
            tuple(n * factor for n in self.canvas),
            tuple(n * factor for n in self.box),
        )

    def metrics(self):
        return {
            "original_width": self.source.width,
            "original_height": self.source.height,
            "work_width": self.canvas[0],
            "work_height": self.canvas[1],
            "saved_width": self.final[0],
            "saved_height": self.final[1],
            "edit_method": self.method,
            "content_width": self.box[2] - self.box[0],
            "content_height": self.box[3] - self.box[1],
            "prepare_s": round(self.seconds, 4),
            "upscale_s": round(self.ai_seconds, 4),
            "upscale_sha256": self.ai_sha,
            "restore_s": round(self.restore_seconds, 4),
            "restore_sha256": self.restore_sha,
            "restore_count": self.restore_count,
        }

    def finish(self, image):
        if image.size != self.canvas:
            raise ValueError("Incorrect edit canvas")
        image = image.crop(self.box)
        if self.restore_ai:
            image, self.restore_sha, seconds = ai_resize(image, self.final)
            self.restore_seconds += seconds
            self.restore_count += 1
        elif image.size != self.final:
            image = image.resize(self.final, LANCZOS)
        if self.matte is not None:
            # Composite last, so AI inference cannot alter even a single protected pixel.
            same = self.final == self.source.size
            matte = self.matte if same else self.matte.resize(self.final, BILINEAR)
            source = self.source if same else self.source.resize(self.final, LANCZOS)
            image.paste(source, (0, 0), matte.point(lambda n: 0 if n else 255))
        return image


if __name__ == "__main__":
    import json
    import sys

    width, height, reference = map(int, sys.argv[1:])
    print(json.dumps(preview_sizes((width, height), reference)))
