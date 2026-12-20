"""Local Real-ESRGAN general-x4v3 inference. Keep the image engine's GPU free.

Model and architecture: Xintao Wang, https://github.com/xinntao/Real-ESRGAN
BSD-3-Clause notice is installed next to the pinned weights.
"""

import hashlib
import io
import json
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
GROUP = "upscalers/realesr-general-x4v3"
MODEL = "realesr-general-x4v3"


def weights():
    entry = json.loads((ROOT / "upscaler.lock.json").read_bytes())[GROUP]["files"][0]
    path = ROOT / "models" / GROUP / entry["path"]
    if path.is_symlink() or path.stat().st_size != entry["size"]:
        raise ValueError("Invalid upscaler file")
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != entry["sha256"]:
        raise ValueError("Upscaler checksum mismatch")
    return raw, entry["sha256"]


def predict(rgb, state, tile=256):
    import torch
    import torch.nn.functional as F

    # Each of 34 stride-one 3x3 convolutions sees one additional input pixel.
    # Overlap by the full radius so only the true image edges see zero padding.
    halo = 34
    h, w = rgb.shape[:2]
    result = torch.empty((h * 4, w * 4, 3), dtype=torch.uint8, device="cpu")
    for top in range(0, h, tile):
        for left in range(0, w, tile):
            y, x = max(0, top - halo), max(0, left - halo)
            height, width = min(tile, h - top), min(tile, w - left)
            patch = rgb[y : top + height + halo, x : left + width + halo]
            base = torch.from_numpy(patch).permute(2, 0, 1)[None].float().div_(255)
            layer = base.contiguous(memory_format=torch.channels_last)
            for i in range(0, 67, 2):
                layer = F.conv2d(
                    layer, state[f"body.{i}.weight"], state[f"body.{i}.bias"], padding=1
                )
                if i < 66:
                    layer = F.prelu(layer, state[f"body.{i + 1}.weight"])
            residual = F.pixel_shuffle(layer, 4)
            restored = residual + F.interpolate(base, scale_factor=4, mode="nearest")
            oy, ox = (top - y) * 4, (left - x) * 4
            core = restored[0, :, oy : oy + height * 4, ox : ox + width * 4]
            result[top * 4 : (top + height) * 4, left * 4 : (left + width) * 4] = (
                core.permute(1, 2, 0).clamp(0, 1).mul_(255).round_()
            )
    return result.numpy()


def upscale(source, size):
    import numpy as np
    import torch

    raw, sha = weights()
    with torch.inference_mode():
        state = torch.load(io.BytesIO(raw), weights_only=True, map_location="cpu")["params"]
        rgb = np.array(source.convert("RGB"))
        output = Image.fromarray(predict(rgb, state)).resize(size, Image.Resampling.LANCZOS)
    output.putalpha(source.getchannel("A").resize(size, Image.Resampling.LANCZOS))
    return output, sha
