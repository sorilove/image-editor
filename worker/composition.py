"""One composition step per queue command. Only server-resolved paths enter this file."""

import math
import time
from contextlib import contextmanager
from pathlib import Path
from shutil import rmtree

from edit_size import BILINEAR, LANCZOS, EditPlan, padded, read
from lora_prompt import rewrite_input
from native_reference import native_size
from PIL import Image, ImageChops, ImageDraw, ImageFilter

INSTRUCTIONS = {
    "pose": "Copy only the body pose. Keep the target person's identity, clothes and proportions.",
    "top": "Transfer only the top, preserving its cut, pattern and details. Fit it to the person's pose.",
    "bottom": "Dress the target in the referenced lower garment. Preserve the top, feet and pose.",
    "dress": "Fit the one-piece garment to the target, retaining its silhouette, fabric and details.",
    "outfit": "Transfer the full outfit, its cut, colors and details. Fit it to the target's pose. Preserve the target's head and identity.",
    "pattern": "Transfer only color and pattern. Keep the target garment's cut, contours, folds and seams.",
    "hair": "Transfer only the hairstyle. Preserve the target person's facial features.",
    "item": "Transfer the selected object with its original shape, color and details. Match perspective and light.",
    "background": "Replace the background while preserving the foreground subjects and their appearance.",
    "custom": "Transfer only the specified feature.",
}
BONES = [
    (5, 6),
    (5, 7),
    (7, 9),
    (6, 8),
    (8, 10),
    (5, 11),
    (6, 12),
    (11, 12),
    (11, 13),
    (13, 15),
    (12, 14),
    (14, 16),
    (0, 5),
    (0, 6),
]
COLORS = ["#ff4040", "#ff9900", "#e9e400", "#33ff33", "#00dfba", "#008cff", "#b663ff"]


def skeleton(e, size):
    pic = Image.new("RGBA", size, "black")
    draw = ImageDraw.Draw(pic)
    pts = [(round(x * size[0]), round(y * size[1])) if score >= 0.3 else None for x, y, score in e["joints"]]
    width = max(2, round(min(size) / 115))
    for i, (a, b) in enumerate(BONES):
        if pts[a] and pts[b]:
            draw.line((pts[a], pts[b]), COLORS[i % len(COLORS)], width)
    if len(pts) == 133 and e.get("hands"):
        for root in (91, 112):
            for finger in range(5):
                last = root
                for n in range(root + finger * 4 + 1, root + finger * 4 + 5):
                    if pts[last] and pts[n]:
                        draw.line((pts[last], pts[n]), COLORS[finger], max(1, width // 3))
                    last = n
    for i, point in enumerate(pts):
        if not point or (i >= 17 and not (23 <= i < 91 and e.get("face"))):
            continue
        radius = width if i < 17 else max(1, width // 4)
        x, y = point
        draw.ellipse((x - radius, y - radius, x + radius, y + radius), "white")
    return pic


def extract(e, assets, masks):
    src = read(assets[e["source"]], "RGBA")
    if e.get("source_mask"):
        alpha = ImageChops.multiply(src.getchannel("A"), read(masks[e["source_mask"]], "L"))
        if not alpha.getbbox():
            raise ValueError("empty_selection")
        src.putalpha(alpha)
        src = src.crop(alpha.getbbox())
    return src


def place(src, placement, size):
    # Inverse transform avoids giant intermediate bitmaps for tall, narrow cutouts.
    x = placement["x"] * size[0]
    y = placement["y"] * size[1]
    r = math.radians(placement["angle"])
    scale = src.width / (size[0] * placement["width"])
    a, b = scale * math.cos(r), scale * math.sin(r)
    matrix = (a, b, src.width / 2 - a * x - b * y, -b, a, src.height / 2 + b * x - a * y)
    return src.transform(size, Image.Transform.AFFINE, matrix, Image.Resampling.BICUBIC)


def reference_dimensions(size, side):
    if side is None:
        w, h = native_size(*size)
    else:
        ratio = size[0] / size[1]
        width = math.sqrt(side * side * ratio)
        w = max(32, round(width / 32) * 32)
        h = max(32, round(width / ratio / 32) * 32)
    return {"width": w, "height": h}


@contextmanager
def scratch(output):
    # A server-generated output path also identifies the folder after a forced stop.
    folder = Path(str(output) + ".work")
    folder.mkdir()
    try:
        yield folder
    finally:
        rmtree(folder, ignore_errors=True)


def run_step(req, render, emit, simulate=False):
    """Run a stage on the fixed work canvas and only restore the last result."""
    start = time.monotonic()
    stage = req["composition_step"]
    c = req["composition"]
    elements = stage["elements"]
    previous = stage.get("previous")
    last = stage["part"] + 1 == stage["parts"]
    assets = dict(zip(req["references"], req["reference_paths"], strict=True))
    masks = stage["masks"]
    plan = None
    if req.get("edit_size", "off") != "off":
        plan = EditPlan(req, simulate=simulate, progress=emit, resumed=bool(previous))
        if previous:
            plan.ai_sha = stage.get("prior_upscale")
            plan.ai_seconds = stage.get("prior_seconds", 0)
        target, canvas, box = plan.source, plan.canvas, plan.box
    else:
        target = read(assets[c["target"]], "RGBA")
        canvas = req["width"], req["height"]
        box = (0, 0, *canvas)
    content = box[2] - box[0], box[3] - box[1]
    protected = read(masks[c["protect"]], "L") if c.get("protect") else Image.new("L", target.size)
    allowed = ImageChops.invert(protected)
    if req.get("mask_path"):
        allowed = ImageChops.multiply(allowed, read(req["mask_path"], "L"))

    def region(features, restore=False):
        result = Image.new("L", target.size)
        for e in features:
            mask = read(masks[e["target_mask"]], "L") if e.get("target_mask") else None
            if restore and e["method"] == "paste":
                alpha = place(extract(e, assets, masks), e["placement"], content).getchannel("A")
                if e.get("seam"):
                    alpha = alpha.filter(ImageFilter.MaxFilter(15))
                footprint = alpha.resize(target.size, BILINEAR)
                mask = ImageChops.multiply(mask, footprint) if mask else footprint
            if mask is None:
                return allowed
            result = ImageChops.lighter(result, mask)
        return ImageChops.multiply(allowed, result)

    matte = padded(region(elements), canvas, box, True)
    if not matte.getbbox():
        raise ValueError("empty_selection")
    if plan and last:
        plan.matte = region(c["elements"], restore=True)
    prompt = ["Edit image 1. Keep all unrelated areas and subjects unchanged."]
    paste = elements[0]["method"] == "paste"
    seam = paste and elements[0].get("seam")
    outputs = []
    details = {}
    draw = not paste or seam
    with scratch(req["output_paths"][0]) as tmp:
        inputs = []
        sizes = []
        for index, e in enumerate(elements):
            if e.get("joints"):
                part = padded(skeleton(e, content), canvas, box)
            else:
                part = extract(e, assets, masks)
            if paste:
                overlay = place(part, e["placement"], content)
                layer = Image.new("RGBA", canvas)
                layer.paste(overlay, box[:2])
                layer.putalpha(ImageChops.multiply(matte, layer.getchannel("A")))
                if not layer.getchannel("A").getbbox():
                    raise ValueError("empty_selection")
                if seam:
                    alpha = layer.getchannel("A")
                    edge = ImageChops.subtract(
                        alpha.filter(ImageFilter.MaxFilter(11)), alpha.filter(ImageFilter.MinFilter(5))
                    )
                    matte = ImageChops.multiply(matte, edge.filter(ImageFilter.GaussianBlur(1)))
            if not draw:
                continue
            ref = tmp / f"ref{index}.png"
            part.save(ref)
            inputs.append(str(ref))
            sizes.append(part.size)
            instruction = (
                "Only blend the pasted object's boundary, lighting and contact shadow."
                if seam
                else INSTRUCTIONS[e["role"]]
            )
            prompt.append(f"Image {index + 2}: {instruction} " + e.get("note", ""))
        task = req["prompt"]
        if not stage["enabled"]:
            task = rewrite_input(task, req.get("lora_trigger", ""))
        prompt.append(task)
        mask_file = tmp / "mask.png"
        matte.save(mask_file)
        peak = 0
        for index, path in enumerate(req["output_paths"]):
            tick = time.monotonic()
            seed = req["seed"] + index
            base = (
                read(previous[index], "RGBA")
                if previous
                else (plan.image if plan else target.resize(canvas, LANCZOS))
            )
            if base.size != canvas:
                raise ValueError("Invalid checkpoint dimensions")
            if paste:
                base = Image.alpha_composite(base, layer)
            result = base
            if draw:
                source = tmp / "base.png"
                current = tmp / "work.png"
                base.save(current)
                # Keep original reference detail independently of the working grid.
                first = base
                if not previous and not paste:
                    side = req.get("reference_override")
                    first = target if not plan or side == "auto" else plan.model_input(side)
                first.save(source)
                output = tmp / "generated.png"
                inner = dict(
                    req,
                    reference_paths=[str(source), *inputs],
                    mask_path=str(mask_file),
                    width=canvas[0],
                    height=canvas[1],
                    count=1,
                    seed=seed,
                    edit_size="off",
                    output_paths=[str(output)],
                    blend_path=str(current),
                    prompt=" ".join(prompt),
                )
                del inner["composition_step"]
                if not stage["enabled"]:
                    for key in (
                        "lora_id",
                        "lora_scale",
                        "lora_path",
                        "lora_trigger",
                        "lora_sha256",
                        "personal_layers",
                    ):
                        inner.pop(key, None)
                elif "scale" in stage:
                    inner["lora_scale"] = stage["scale"]
                details = {}
                render(inner, lambda event, result_info=details, **kw: result_info.update(kw))
                if "outputs" not in details:
                    return False  # The engine requested a fresh process or a memory retry.
                peak = max(peak, details.get("peak_bytes", 0))
                result = read(output, "RGBA")
                if result.size != canvas:
                    raise ValueError("Invalid composition output")
                result.paste(base, (0, 0), matte.point(lambda n: 0 if n else 255))
                budget = details.get("reference_size")
                details["stage_dimensions"] = details.get("reference_dimensions") or [
                    reference_dimensions(s, budget) for s in [first.size, *sizes]
                ]
            if last and plan:
                if plan.restore_ai:
                    emit("restoring", index=index)
                result = plan.finish(result)
            output = Path(path)
            partial = output.with_suffix(".png.part")
            result.save(partial, "PNG", compress_level=4)
            partial.replace(output)
            alpha = result.getchannel("A")
            low, high = alpha.getextrema()
            clear = sum(alpha.histogram()[:16])
            warning = (
                ("opaque" if low == 255 else "almost_opaque" if not clear else None)
                if req.get("transparent")
                else None
            )
            outputs.append(
                {
                    "seed": seed,
                    "seconds": round(time.monotonic() - tick, 3),
                    "alpha_min": low,
                    "alpha_max": high,
                    "clear_pixels": clear,
                    "warning": warning,
                }
            )
        details.update(
            outputs=outputs,
            peak_bytes=peak,
            work_width=canvas[0],
            work_height=canvas[1],
            seconds=round(time.monotonic() - start, 3),
        )
        if not draw:
            details.update(applied_prompt="", load_s=0)
        if plan:
            details.update(plan.metrics())
        emit("done", **details)
    return True
