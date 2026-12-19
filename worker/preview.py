"""Model-free, visibly labeled previews for dashboard and API development."""

import json
import sys
import time

from PIL import Image, ImageDraw


def preview(job, seed):
    size = job["width"], job["height"]
    if job["reference_paths"]:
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
    return image


def serve(fail_prompt=None):
    for line in sys.stdin:
        job = json.loads(line)
        print(json.dumps({"event": "ready", "load_s": 0}), flush=True)
        extra = {}
        prompt = job["prompt"]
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
            prompt = kind + " " + prompt
            extra["enhancement"] = {
                "id": kind,
                "prompt": prompt,
                "seconds": 0.1,
                "layers": 59 if kind == "heretic" else 0,
                "cache_hit": False,
            }
        if job["transparent"]:
            prompt = "transparent " + prompt
        print(
            json.dumps({"event": "step", "step": 1, "steps": 2, "index": 0}), flush=True
        )
        time.sleep(0.35)
        output = []
        for i, name in enumerate(job["output_paths"]):
            seed = job["seed"] + i
            image = preview(job, seed)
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
