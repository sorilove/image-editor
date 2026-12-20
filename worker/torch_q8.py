"""Pinned Qwen Image 2.1 GGUF Q8_0 weights for the Diffusers transformer."""

import hashlib
import json

import torch
from torch import nn
from torch.nn import functional as F

from image_worker import ROOT, MODELS


class Q8Linear(nn.Linear):
    """Keep packed bytes through .to(), PEFT wrapping and Accelerate offload."""

    def __init__(self, inputs, outputs, packed):
        super().__init__(inputs, outputs, bias=False, device="meta")
        if packed.dtype != torch.uint8 or inputs % 32 or packed.shape != (outputs, inputs // 32, 34):
            raise ValueError("Invalid Q8_0 matrix")
        self.weight = nn.Parameter(packed, requires_grad=False)

    def forward(self, x):
        # A Q8_0 block is one FP16 scale and 32 signed bytes. Decode only the
        # current projection, never allocate a second full BF16 transformer.
        scales = self.weight[..., :2].view(torch.float16).to(x.dtype)
        codes = self.weight[..., 2:].view(torch.int8)
        return F.linear(x, (scales * codes).view(self.out_features, self.in_features))


def unpack(tensor):
    from gguf import GGMLQuantizationType as Type

    # GGUF stores dimensions in reverse order. Use a private mapping so
    # torch.from_numpy can share the file's pages without changing it.
    shape = tuple(map(int, reversed(tensor.shape)))
    data = torch.from_numpy(tensor.data)
    if tensor.tensor_type == Type.Q8_0:
        if len(shape) != 2 or shape[1] % 32:
            raise ValueError("Unexpected Q8_0 shape")
        return data.view(torch.uint8).reshape(shape[0], shape[1] // 32, 34)
    if tensor.tensor_type == Type.BF16:
        return data.view(torch.bfloat16).reshape(shape)
    if tensor.tensor_type == Type.F32:
        return data.reshape(shape).to(torch.bfloat16)
    raise ValueError("Unexpected GGUF tensor type")


def load_weights(model, tensors):
    expected = dict(model.named_parameters())
    seen = set()
    packed = 0
    for tensor in tensors:
        name = tensor.name.removeprefix("model.diffusion_model.")
        data = unpack(tensor)
        if name.endswith(".img_mlp.gate_up.weight"):
            parts = [(name.replace(".gate_up.", "." + suffix + "."), part)
                     for suffix, part in zip(("gate_layer", "proj"), data.chunk(2), strict=True)]
        else:
            parts = [(name, data)]
        for key, value in parts:
            if key not in expected or key in seen or not key.endswith(".weight"):
                raise ValueError("Unexpected GGUF key: " + key)
            seen.add(key)
            path = key.removesuffix(".weight")
            layer = model.get_submodule(path)
            if value.dtype == torch.uint8:
                if not isinstance(layer, nn.Linear) or layer.bias is not None:
                    raise ValueError("Unexpected quantized layer: " + key)
                model.set_submodule(path, Q8Linear(layer.in_features, layer.out_features, value))
                packed += 1
            else:
                if value.shape != expected[key].shape:
                    raise ValueError("Unexpected GGUF dimensions: " + key)
                layer.weight = nn.Parameter(value, requires_grad=False)
    if seen != expected.keys() or any(p.is_meta for p in model.parameters()):
        raise ValueError("Incomplete Q8 transformer")
    return packed


def verified_path(turbo):
    # scripts/models.py checks the full SHA-256 at install and verify time.
    # Match its receipt again before mapping, without rereading 7.6 GB on
    # every profile change or memory retry.
    group = "diffusers/q8/" + ("turbo" if turbo else "base")
    lock = (ROOT / "pytorch-q8.lock.json").read_bytes()
    file, = json.loads(lock)[group]["files"]
    folder = MODELS / group
    path = folder / file["path"]
    receipt = json.loads((folder / ".verified.json").read_bytes())
    stat = path.lstat()
    if (path.is_symlink() or not path.is_file() or stat.st_size != file["size"]
            or receipt["lock"] != hashlib.sha256(lock).hexdigest()
            or receipt["files"].get(file["path"]) != str(stat.st_mtime_ns)):
        raise ValueError("Unverified Q8 model")
    return path


def transformer(model, turbo):
    from gguf import GGUFReader

    count = load_weights(model, GGUFReader(verified_path(turbo), mode="c").tensors)
    if count != 228:
        raise ValueError("Expected 228 Qwen Image 2.1 Q8 projections")
    return model.eval()
