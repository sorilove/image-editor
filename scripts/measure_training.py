"""Summarize an isolated scripts/pilot_training.mjs run without reading the user's DB."""

import json
import sys
from pathlib import Path
from statistics import mean, median

import numpy as np
from PIL import Image


def pixels(path, is_mask=False):
    with Image.open(path) as src:
        image = src.convert("L" if is_mask else "RGBA")
        return np.asarray(
            image.resize((512, 512), Image.Resampling.BILINEAR if is_mask else Image.Resampling.LANCZOS)
        )


def palette(picture):
    # Fraction of pixels within 30 levels in each channel of each synthetic ink.
    rgb = picture[:, :, :3].astype(np.int16)
    colors = dict(orange=(233, 84, 37), cream=(255, 240, 191), navy=(25, 39, 73))
    return {k: round(float((np.max(np.abs(rgb - c), axis=2) <= 30).mean()), 5) for k, c in colors.items()}


def measure(folder):
    result = json.loads((folder / "results.json").read_text("utf8"))
    run = result["runs"][0]
    if run["state"] != "succeeded" or run["simulated"] or run["count"] != 12:
        raise ValueError("expected a completed 12-image run")
    progress = [
        item["progress"]
        for item in map(json.loads, (folder / "events.jsonl").read_text("utf8").splitlines())
        if item["tag"] == "pilot" and item["state"] == "running"
    ]
    steps = [p for p in progress if p["event"] == "step"]
    if [p["step"] for p in steps] != list(range(1, run["steps"] + 1)):
        raise ValueError("missing steps")
    for offset in range(0, len(steps), 12):
        if sorted(p["sample"] for p in steps[offset : offset + 12]) != list(range(12)):
            raise ValueError("unexpected training order")
    saves = {p["step"]: p["elapsed"] for p in progress if p["event"] == "saving"}
    stamps = {p["step"]: p["elapsed"] for p in progress if p["event"] == "checkpoint"}
    summary = dict(
        steps=run["steps"],
        seed=run["seed"],
        images_per_epoch=run["count"],
        epochs=run["epochs"],
        seconds=(run["ended"] - run["started"]) / 1000,
        loaded_s=next(p["elapsed"] for p in progress if p["event"] == "encoding"),
        training_ready_s=next(p["elapsed"] for p in progress if p["event"] == "training"),
        first_step_s=steps[0]["seconds"],
        first_lap_s=steps[11]["elapsed"],
        later_mean_s=round(mean(p["seconds"] for p in steps[1:]), 3),
        later_median_s=median(p["seconds"] for p in steps[1:]),
        mlx_peak_bytes=max(p["peak_bytes"] for p in progress if "peak_bytes" in p),
        checkpoints=[
            dict(
                step=p["step"],
                save_s=round(stamps[p["step"]] - saves[p["step"]], 3),
                bytes=p["bytes"],
                changed_layers=p["changed_layers"],
                adapter_sha256=p["adapter_sha256"],
            )
            for p in run["checkpoints"]
        ],
    )
    jobs = {j["tag"]: j for j in result["jobs"]}
    outputs = {}
    changes = {}
    for name, j in jobs.items():
        if j["state"] != "succeeded":
            raise ValueError("failed job " + name)
        if not j["outputs"]:
            continue
        image = pixels(folder / "local/outputs" / (j["outputs"][0]["id"] + ".png"))
        outputs[name] = image
        if "-edit-" in name:

            def asset(key):
                return folder / "local/inputs" / (key + ".png")

            req = j["request"]
            mask = pixels(asset(req["mask"]), True)
            diff = np.any(pixels(asset(req["references"][0])) != image, axis=2)
            changes[name] = dict(
                protected_pixels=int((mask == 0).sum()),
                protected_changes=int(diff[mask == 0].sum()),
                edited_pixels=int(diff[mask > 0].sum()),
            )
    if "restored" not in outputs:
        raise ValueError("wait for the comparison jobs to finish")

    def difference(a, b):
        return int(np.any(outputs[a] != outputs[b], axis=2).sum())

    results = dict(
        training=summary,
        palette={
            k: palette(v) for k, v in outputs.items() if "-edit-" not in k and k not in ("turbo", "omni")
        },
        edits=changes,
        restored_changes=difference("plain-12-42", "restored"),
        scale_changes=difference("early", "scale"),
        pair_changes={
            k: difference(k, k.replace("final", "plain")) for k in outputs if k.startswith("final")
        },
    )
    (folder / "metrics.json").write_text(json.dumps(results, indent=2) + "\n", encoding="utf8")
    if (
        results["restored_changes"]
        or not results["scale_changes"]
        or not all(results["pair_changes"].values())
        or any(c["protected_changes"] or not c["edited_pixels"] for c in changes.values())
    ):
        raise ValueError("inspect the recorded differences")
    print(folder / "metrics.json")


if __name__ == "__main__":
    measure(Path(sys.argv[1]))
