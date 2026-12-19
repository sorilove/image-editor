"""Summarize successful local benchmark runs (no user jobs or tokens)."""

import hashlib
import json
from pathlib import Path
from statistics import median

from PIL import Image

root = Path(__file__).resolve().parents[1]
src = root / "data/validation"
rows = []
for p in sorted(src.glob("*.json"), key=lambda p: p.stat().st_mtime):
    data = json.loads(p.read_text())
    if data.get("event") != "done" or "wall_s" not in data:
        continue
    png = p.with_suffix(".png")
    req = data["req"]
    out = data["outputs"][0]
    with Image.open(png) as im:
        assert im.size == (req["width"], req["height"]) and im.mode == "RGBA"
        assert im.getchannel("A").getextrema() == (out["alpha_min"], out["alpha_max"])
        assert im.convert("RGB").getbbox()
        im.load()
        digest = hashlib.sha256(im.tobytes()).hexdigest()
    assert data["lora_layers"] == (224 if req["profile"] == "omni" else 0)
    assert data["steps"] == (8 if req["profile"] == "turbo" else 35)
    assert data.get("outside_max", 0) == 0
    if not req.get("transparent"):
        assert data["applied_prompt"] == req["prompt"]
    rows.append(
        dict(
            case=p.stem,
            profile=req["profile"],
            mode=req["mode"],
            width=req["width"],
            height=req["height"],
            refs=len(data["refs"]),
            ref_size=data["reference_size"],
            mask=data["mask"],
            seed=req["seed"],
            steps=data["steps"],
            precision=data.get("compute_precision", "default"),
            layers=data["lora_layers"],
            seconds=data["seconds"],
            wall_s=data["wall_s"],
            load_s=data["load_s"],
            peak_gib=round(data["peak_bytes"] / 1024**3, 3),
            swap_delta_mb=round(data["swap_after_mb"] - data["swap_before_mb"], 2),
            clear_pixels=out["clear_pixels"],
            pixels_sha256=digest,
        )
    )
warm = [r["seconds"] for r in rows if r["case"] in ("spring", "train", "stage")]
mapping = {r["case"]: r for r in rows}
status = dict(turbo_1024_median_s=median(warm) if len(warm) == 3 else None)
if "return" in mapping:
    status["return_identical"] = (
        mapping["return"]["pixels_sha256"] == mapping["pond"]["pixels_sha256"]
    )
pairs = {}
for item in ("spring", "edit", "poster", "horror"):
    a, b = "base-" + item, "omni-" + item
    if a in mapping and b in mapping:
        ordinary = json.loads((src / (a + ".json")).read_text())
        adapted = json.loads((src / (b + ".json")).read_text())
        for key in [
            "refs",
            "applied_prompt",
            "mask",
            "steps",
            "cfg",
            "negative_prompt",
            "reference_size",
        ]:
            assert ordinary[key] == adapted[key]
        assert dict(ordinary["req"], profile="omni") == adapted["req"]
        pairs[item] = mapping[a]["pixels_sha256"] != mapping[b]["pixels_sha256"]
status["adapter_changed_pixels"] = pairs
status["cases"] = rows
(root / "docs/measurements.json").write_text(json.dumps(status, indent=2) + "\n")
for r in rows:
    print(r["case"], r["wall_s"], r["seconds"], r["peak_gib"], r["swap_delta_mb"])
