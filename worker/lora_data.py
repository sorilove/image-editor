"""CPU-only snapshot preparation and promotion of a server-owned checkpoint."""

import hashlib
import json
from pathlib import Path
import sys

from PIL import Image, ImageOps

from lora_io import digest, extract_adapter


def prepare(req):
    root = Path(req["directory"])
    for split in ("train", "holdout"):
        (root / split).mkdir()
    seen = set()
    files = {}
    for i, item in enumerate(req["items"], 1):
        with Image.open(item["source"], formats=["PNG"]) as source:
            image = source.convert("RGBA")
        rgb = Image.new("RGB", image.size, req["background"])
        rgb.paste(image, mask=image.getchannel("A"))
        square = ImageOps.fit(rgb, (512, 512), method=Image.Resampling.LANCZOS)
        fingerprint = hashlib.sha256(square.tobytes()).hexdigest()
        if fingerprint in seen:
            raise ValueError("duplicate")
        seen.add(fingerprint)
        path = root / item["split"] / f"{i:04d}.png"
        square.save(path)
        path.with_suffix(".txt").write_bytes(item["caption"].encode("utf-8"))
        for entry in (path, path.with_suffix(".txt")):
            files[entry.relative_to(root).as_posix()] = digest(entry)
    return dict(files=files)


def promote(req):
    source = Path(req["source"])
    if digest(source) != req["sha256"]:
        raise ValueError("invalid_checkpoint")
    out = Path(req["directory"]) / ("preview.json" if req["simulated"] else "adapter.safetensors")
    actual = extract_adapter(source, out, req["step"], req["simulated"])
    if actual != req["adapter_sha256"]:
        raise ValueError("invalid_checkpoint")
    return dict(sha256=actual, bytes=out.stat().st_size)


if __name__ == "__main__":
    request = json.load(sys.stdin)
    try:
        result = prepare(request) if request["op"] == "prepare" else promote(request)
        print(json.dumps(result))
    except Exception as exc:
        print(json.dumps({"error": "duplicate" if str(exc) == "duplicate" else "invalid"}))
