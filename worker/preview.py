"""Model-free, visibly labeled previews for dashboard and API development."""

import json
import sys
import time
from lora_prompt import rewrite_input, with_trigger
from edit_size import EditPlan, PaddingTooSmall, reference_budget
from native_reference import preview_dimensions
from profiles import OMNI_PROFILES, OMNI_TURBO, STEPS

from PIL import Image, ImageDraw


def preview(job, seed, plan=None):
    size = job["width"], job["height"]
    if plan:
        size = plan.canvas
        image = plan.image.copy()
        if plan.mask is not None:
            image.paste((35, 183, 170, 255), (0, 0, *size), plan.mask.point(lambda n: n // 2))
    elif job["reference_paths"]:
        with Image.open(job["reference_paths"][0]) as original:
            image = original.convert("RGBA").resize(size, Image.Resampling.LANCZOS)
        if job["mask_path"]:
            with Image.open(job["mask_path"]) as mask:
                region = mask.convert("L").resize(size)
            image.paste(
                (35, 183, 170, 255), (0, 0, *size), region.point(lambda n: n // 2)
            )
    else:
        image = Image.new("RGBA", size, (32, 44, 64, 0 if job["transparent"] else 255))
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 0, size[0], 40), fill=(20, 23, 33, 255))
    draw.text((12, 12), f"DEV PREVIEW   /   {seed}", fill="white", font_size=15)
    if job.get("lora_id"):
        draw.text((12, 52), f"LoRA SIMULATION  /  {job['lora_scale']}", fill="white", font_size=15)
    if job["profile"] in OMNI_PROFILES:
        draw.text((12, 76), f"OMNI SIMULATION  /  {job.get('omni_scale', 1)}", fill="white", font_size=15)
    return plan.finish(image) if plan else image


def preview_step(job):
    from composition import run_step

    def emit(event, **kw):
        print(json.dumps(dict(event=event, **kw)), flush=True)

    def render(inner, complete):
        seed = inner["seed"]
        emit("step", step=1, steps=1, index=seed - job["seed"])
        time.sleep(.1)
        image = preview(dict(inner, reference_paths=[inner["blend_path"]]), seed)
        image.save(inner["output_paths"][0])
        size = reference_budget(inner, None)
        complete("done", outputs=[], applied_prompt=with_trigger(inner["prompt"], inner.get("lora_trigger", "")),
                 reference_size=size, load_s=0, lora_scale=inner.get("lora_scale"),
                 reference_dimensions=preview_dimensions(inner["reference_paths"]) if size is None else None)

    run_step(job, render, emit, simulate=True)


def serve(fail_prompt=None):
    for line in sys.stdin:
        job = json.loads(line)
        if job.get("lora_id"):
            from lora_io import digest
            if digest(job["lora_path"]) != job["lora_sha256"]:
                print(json.dumps({"event": "error", "loading": True, "reason": "lora_corrupt"}), flush=True)
                break
        print(json.dumps({"event": "ready", "load_s": 0}), flush=True)
        if "composition_step" in job:
            try:
                preview_step(job)
            except ValueError as exc:
                print(json.dumps({"event":"error", "reason": str(exc)}), flush=True)
            continue
        extra = {}
        if job.get("locate"):
            extra["located"] = [.2, .2, .8, .8]
        plan = None
        if job.get("edit_size", "off") != "off":
            try:
                plan = EditPlan(job, simulate=True)
            except PaddingTooSmall:
                print(json.dumps({"event": "error", "reason": "padding_too_small", "loading": False}), flush=True)
                break
            extra.update(plan.metrics())
            extra["memory_reloaded"] = "reloaded_from_mib" in job
        if job["mode"] == "edit":
            extra["reference_size"] = reference_budget(job, plan)
            if extra["reference_size"] is None:
                extra["reference_dimensions"] = preview_dimensions(job["reference_paths"])
        if job["profile"] in OMNI_PROFILES:
            extra["omni_scale"] = job.get("omni_scale", 1)
        if job["profile"] in OMNI_TURBO:
            extra.update(steps=STEPS[job["profile"]], cfg=1, turbo_scale=1)
        if job.get("lora_id"):
            extra["lora_scale"] = job["lora_scale"]
            extra["personal_layers"] = job.get("personal_layers", 224)
        trigger = job.get("lora_trigger", "")
        prompt = with_trigger(job["prompt"], trigger)
        if job["mode"] == "enhance" or job["prompt_mode"] == "enhance":
            print(json.dumps({"event": "enhancing"}), flush=True)
            if prompt == fail_prompt:
                print(
                    json.dumps(
                        {
                            "event": "error",
                            "reason": "enhancement_failed",
                            "loading": False,
                        }
                    ),
                    flush=True,
                )
                break
            kind = job["enhancer"]
            assert kind == job["enhancer_spec"]["id"]
            prompt = with_trigger(kind + " " + rewrite_input(job["prompt"], trigger), trigger)
            print(json.dumps({"event": "translating"}), flush=True)
            extra["enhancement"] = {
                "id": kind,
                "prompt": prompt,
                "translation_ko": "모의 번역 · " + job["prompt"],
                "seconds": 0.1,
                "layers": 59 if kind == "heretic" else 0,
                "cache_hit": False,
            }
        if job["transparent"]:
            prompt = "transparent " + prompt
        if not job["output_paths"]:
            time.sleep(0.35)
        output = []
        for i, name in enumerate(job["output_paths"]):
            def report(event, **fields):
                print(json.dumps(dict(event=event, index=i, **fields)), flush=True)

            report("encoding")
            report("step", step=0, steps=2)
            report("step", step=1, steps=2)
            time.sleep(0.2)
            report("step", step=2, steps=2)
            report("decoding", stage="base", strip=1, strips=1)
            time.sleep(0.05)
            seed = job["seed"] + i
            report("decoding", stage="detail", strip=1, strips=1)
            image = preview(job, seed, plan)
            time.sleep(0.1)
            report("finalizing")
            report("saving")
            image.save(name)
            alpha = image.getchannel("A")
            low, high = alpha.getextrema()
            output.append(
                {
                    "seed": seed,
                    "seconds": 0.35,
                    "alpha_min": low,
                    "alpha_max": high,
                    "clear_pixels": sum(alpha.histogram()[:16]),
                    "warning": None,
                }
            )
        print(
            json.dumps(
                dict(
                    event="done",
                    applied_prompt=prompt,
                    outputs=output,
                    seconds=0.35,
                    **extra,
                )
            ),
            flush=True,
        )


if __name__ == "__main__":
    serve()
