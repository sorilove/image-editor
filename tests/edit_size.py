"""CPU checks for aspect ratios, low-memory decisions and exact masked pixels."""

import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "worker"))
from edit_size import (
    EditPlan,
    PaddingTooSmall,
    UpscaleError,
    budget,
    canvas_size,
    preview_sizes,
    reference_budget,
)
from native_reference import dimensions, mlx_originals, native_size, prepare_originals, preview_dimensions, torch_originals

req = {"edit_size": "auto", "reference_paths": ["ref"]}
assert reference_budget({**req, "reference_override": "auto"}, None) is None
for size in [(16, 16), (121, 33), (1024, 1024), (4096, 4096), (4097, 4095), (8192, 2048)]:
    w, h = native_size(*size)
    assert w % 32 == h % 32 == 0 and 65536 <= w * h <= 16777216
assert native_size(2048, 3072) == (2048, 3072)
assert native_size(641, 500) == (672, 512)

with TemporaryDirectory() as original_folder:
    original = Image.new("RGBA", (641, 500), "navy")
    original.putpixel((0, 0), (40, 90, 162, 85))
    paths = [Path(original_folder) / "a.png", Path(original_folder) / "b.png"]
    original.save(paths[0])
    Image.new("RGBA", (320, 672), "green").save(paths[1])
    plan = EditPlan({"edit_size": "fast", "reference_paths": paths})
    prepared = prepare_originals(paths, plan)
    assert [image.size for image in prepared] == [(672, 512), (320, 672)]
    assert prepared[0].crop((15, 6, 656, 506)).tobytes() == original.tobytes()
    assert preview_dimensions(paths) == dimensions(prepared)
    assert plan.canvas != prepared[0].size
    module = SimpleNamespace(open_oriented=object(), calculate_dimensions=object())
    previous = vars(module).copy()
    with mlx_originals(module, prepared, plan.image):
        opened = [module.open_oriented(image).convert("RGBA") for image in prepared]
        assert [img.resize((512, 512), Image.Resampling.LANCZOS) for img in opened] == prepared
        assert opened[0].resize(plan.canvas, Image.Resampling.LANCZOS).tobytes() == plan.image.tobytes()
    assert vars(module) == previous
    with mlx_originals(module, prepared, plan.image, native=False):
        opened = [module.open_oriented(image).convert("RGBA") for image in prepared]
        for ref, size in zip(opened, [(768, 576), (512, 1056)], strict=True):
            assert ref.resize(size, Image.Resampling.LANCZOS).size == size
        assert opened[0].resize(plan.canvas, Image.Resampling.LANCZOS).tobytes() == plan.image.tobytes()
    assert vars(module) == previous
    for manager in [torch_originals(module, prepared), mlx_originals(module, prepared, plan.image)]:
        try:
            with manager:
                raise RuntimeError("interrupted")
        except RuntimeError:
            pass
        assert vars(module) == previous
assert [budget(req, n) for n in [500, 4000, 8500, 15000]] == [384, 512, 768, 1024]
assert budget({**req, "reference_size": 512}, 15000) == 512
assert budget({**req, "reference_paths": ["a", "b"]}, 15000) == 512
for side in (384, 512, 768, 1024):
    for size in ((243, 687), (8192, 1024), (291, 173), (16, 16), (500, 4000)):
        w, h = canvas_size(size, side)
        assert all(256 <= n <= 2048 and not n % 32 for n in [w, h])
        assert w * h <= side * side * 1.1

with TemporaryDirectory() as tmp:
    source = Image.new("RGBA", (243, 687), (21, 45, 67, 98))
    mask = Image.new("L", source.size)
    ImageDraw.Draw(mask).rectangle((40, 150, 200, 450), fill=255)
    a, b = Path(tmp) / "source.png", Path(tmp) / "mask.png"
    source.save(a)
    mask.save(b)
    for mode in ("auto", "fast", "balanced", "quality"):
        plan = EditPlan(
            {"edit_size": mode, "reference_paths": [a], "mask_path": b}, 4400
        )
        if mode == "auto":
            assert plan.canvas == (256, 704)
        assert plan.mask.size == plan.image.size == plan.canvas
        result = plan.finish(Image.new("RGBA", plan.canvas, "red"))
        assert result.size == source.size
        assert result.getpixel((100, 300)) == (255, 0, 0, 255)
        assert result.getpixel((39, 300)) == source.getpixel((39, 300))
        assert result.getpixel((201, 300)) == source.getpixel((201, 300))
    # Distinct corner pixels detect interpolation and alignment errors in odd padding.
    source.putpixel((0, 0), (10, 20, 30, 255))
    source.putpixel((242, 686), (40, 50, 60, 255))
    source.save(a)
    opts = {"edit_size": "fast", "reference_paths": [a], "mask_path": b}
    native = EditPlan({**opts, "edit_method": "pad", "restore_size": False})
    assert native.canvas == (320, 832)
    assert native.image.crop(native.box).tobytes() == source.tobytes()
    assert native.mask.crop(native.box).tobytes() == mask.tobytes()
    assert native.mask.getpixel((0, 0)) == 0
    assert native.finish(native.image).tobytes() == source.tobytes()
    assert native.final == source.size
    assert native.metrics()["upscale_s"] == 0
    auto_pad = EditPlan({**opts, "edit_method": "pad", "edit_size": "auto"}, 650)
    assert auto_pad.canvas == native.canvas and auto_pad.final == source.size
    large = Path(tmp) / "large.png"
    Image.new("RGB", (900, 900)).save(large)
    try:
        EditPlan(
            {"edit_size": "fast", "edit_method": "pad", "reference_paths": [large]}
        )
    except PaddingTooSmall:
        pass
    else:
        raise AssertionError("Oversized input must not be shrunk in padding mode")

    events = []

    def model(im, size):
        assert im.size == source.size
        return Image.new("RGBA", size, "red"), "test"

    with patch("upscaler.upscale", side_effect=model) as mock:
        ai = EditPlan({**opts, "edit_method": "ai"}, progress=events.append)
        assert ai.metrics()["upscale_sha256"] == "test"
        assert events == ["upscaling"]
        edited = ai.finish(ai.image)
        assert edited.getpixel((100, 300)) == (255, 0, 0, 255)
        assert edited.getpixel((0, 0)) == source.getpixel((0, 0))
        shrink = EditPlan({**opts, "edit_size": "auto", "edit_method": "ai"}, 650)
        assert shrink.ai_sha is None and mock.call_count == 1
    with patch("upscaler.upscale", side_effect=ValueError("broken weights")):
        try:
            EditPlan({**opts, "edit_method": "ai"})
        except UpscaleError:
            pass
        else:
            raise AssertionError("AI failure must not fall back silently")
    with Image.open(a) as unchanged:
        assert unchanged.tobytes() == source.tobytes()

    # The output upscaler must see the unpadded EDIT, not the original pixels.
    big = Image.new("RGBA", (1543, 1032), (10, 20, 30, 105))
    big.save(a)
    matte = Image.new("L", big.size, 255)
    ImageDraw.Draw(matte).rectangle((0, 0, 120, 700), fill=0)
    matte.save(b)
    restore = {
        **opts,
        "restore_method": "ai",
        "edit_method": "ai",
        "edit_size": "quality",
    }
    planned = preview_sizes(big.size, 512)
    work = EditPlan({**restore, "edit_size": "fast", "restore_method": "lanczos"})
    for side in (1280, 1536, 2048):
        high = {**req, "reference_override": side, "reference_size": 512}
        assert reference_budget(high, work) == reference_budget(high, None) == side
        assert budget(high, 15000) == 512
        image = work.model_input(side)
        assert image.width * image.height >= side**2
        assert image.width * work.canvas[1] == image.height * work.canvas[0]
        assert work.final == big.size
    assert reference_budget(req, work) == work.side == 512
    assert planned["quality"]["pad"] is None
    assert planned["auto"]["ai"]["side"] == 512
    assert planned["auto_low"]["ai"]["side"] == 384
    assert preview_sizes(big.size, 1024)["auto_multiple"]["lanczos"]["side"] == 512
    assert planned["quality"]["ai"] == {
        "side": 1024,
        "work_width": 1248,
        "work_height": 832,
        "content_width": 1244,
        "content_height": 832,
    }

    def restore_model(image, size):
        assert image.size == (1244, 832) and size == big.size
        assert image.getpixel((0, 0)) == (0, 0, 255, 255)
        return Image.new("RGBA", size, (43, 56, 124, 176)), "restore-digest"

    with patch("upscaler.upscale", side_effect=restore_model) as mock:
        plan = EditPlan(restore)
        assert plan.ai_sha is None and plan.restore_ai and mock.call_count == 0
        for _ in range(2):
            image = Image.new("RGBA", plan.canvas, "red")
            image.paste("blue", plan.box)
            result = plan.finish(image)
            assert result.size == big.size
            assert result.getpixel((120, 700)) == big.getpixel((120, 700))
            assert result.getpixel((121, 700)) == (43, 56, 124, 176)
        assert plan.metrics()["restore_sha256"] == "restore-digest"
        assert plan.metrics()["restore_count"] == mock.call_count == 2
        for args, simulate in [
            ({**restore, "restore_size": False}, False),
            ({**restore, "restore_method": "lanczos"}, False),
            (restore, True),
        ]:
            plan = EditPlan(args, simulate=simulate)
            assert not plan.restore_ai
            assert plan.finish(plan.image).size == plan.final
            assert plan.metrics()["restore_sha256"] is None
        for size in ((256, 256), (512, 512)):
            Image.new("RGBA", size).save(a)
            for method in ("lanczos", "pad"):
                plan = EditPlan(
                    {
                        "edit_size": "fast",
                        "edit_method": method,
                        "restore_method": "ai",
                        "reference_paths": [a],
                    }
                )
                assert not plan.restore_ai and plan.finish(plan.image).size == size
        assert mock.call_count == 2
    big.save(a)
    with patch("upscaler.upscale", side_effect=ValueError("broken weights")):
        plan = EditPlan(restore)
        try:
            plan.finish(plan.image)
        except UpscaleError:
            pass
        else:
            raise AssertionError(
                "AI restoration must not silently switch to interpolation"
            )
