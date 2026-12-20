"""Normalize the editor's Qwen 2.1 LoRAs to Diffusers/PEFT A/B pairs."""

import json
import math

import torch
from safetensors import safe_open

from lora_import import KEY, check_metadata
from lora_io import targets


def normalize(path, count):
    """Split fused gate/up outputs, retaining the full input rank for both halves."""
    pairs = {}
    with safe_open(str(path), framework="pt", device="cpu") as weights:
        meta = weights.metadata() or {}
        check_metadata(meta)
        config = json.loads(meta.get("lora_adapter_metadata", "{}"))
        for key in weights.keys():
            match = KEY.fullmatch(key)
            if not match:
                raise ValueError("Unexpected LoRA key")
            name, suffix, scalar = match.groups()
            part = "alpha" if scalar else ("A" if suffix.endswith(("A", "down")) else "B")
            pair = pairs.setdefault(name, {})
            if part in pair:
                raise ValueError("Duplicate LoRA matrix")
            pair[part] = weights.get_tensor(key)
            if part == "A":
                pair["prefix"] = key.split(name)[0]

    state = {}
    valid = set(targets())
    for name, pair in pairs.items():
        a, b = pair["A"], pair["B"]
        rank = a.shape[0]
        if a.ndim != 2 or b.ndim != 2 or b.shape[1] != rank or not 1 <= rank <= 512:
            raise ValueError("Invalid LoRA dimensions")
        # PEFT infers alpha = rank for a plain state dict. Fold exported scaling once.
        factor = 1.0
        if "alpha" in pair:
            factor = pair["alpha"].item() / rank
        elif config:
            prefixes = [key.removesuffix("lora_alpha") for key in config if key.endswith("lora_alpha")]
            prefix = pair["prefix"]
            if prefix not in prefixes:
                prefix = prefixes[0] if len(prefixes) == 1 else ""
            if prefix + "lora_alpha" in config:
                divisor = math.sqrt(rank) if config.get(prefix + "use_rslora") else rank
                factor = float(config[prefix + "lora_alpha"]) / divisor
        elif "alpha" in meta and "rank" in meta:
            factor = float(meta["alpha"]) / rank
        if not math.isfinite(factor) or factor <= 0:
            raise ValueError("Invalid LoRA scale")
        if factor != 1:
            b = b.float() * factor
        pieces = [(name, b)]
        if name.endswith(".gate_up"):
            pieces = [(name.replace(".gate_up", "." + part), value)
                      for part, value in zip(("gate_layer", "proj"), b.chunk(2), strict=True)]
        for target, out in pieces:
            stem = "transformer." + target + ".lora_"
            if target not in valid or stem + "A.weight" in state:
                raise ValueError("Unexpected or duplicate LoRA target")
            state[stem + "A.weight"] = a
            state[stem + "B.weight"] = out
    if len(state) != 2 * count:
        raise ValueError("LoRA layer count mismatch")
    return state


def apply_adapters(pipe, adapters):
    """Do not bake deltas into the base. Check the active adapters, layers and scales."""
    if not adapters:
        return 0
    expected = {}
    for name, path, scale, count in adapters:
        state = normalize(path, count)
        expected[name] = ({k.removeprefix("transformer.").split(".lora_")[0] for k in state}, scale)
        pipe.load_lora_weights(state, adapter_name=name, local_files_only=True)
    pipe.set_adapters(list(expected), adapter_weights=[v[1] for v in expected.values()])
    if set(pipe.get_active_adapters()) != set(expected):
        raise ValueError("Inactive adapter")
    layers = {key: module for key, module in pipe.transformer.named_modules() if hasattr(module, "lora_A")}
    for name, (targets_, scale) in expected.items():
        active = {key for key, layer in layers.items() if name in layer.lora_A}
        if active != targets_ or any(
            name not in layers[key].active_adapters or not math.isclose(layers[key].scaling[name], scale)
            for key in active
        ):
            raise ValueError("LoRA target or scale mismatch")
    return len(layers)
