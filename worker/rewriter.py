"""Scoped prompt-only LoRA for Atelier's serial MLX worker."""

import hashlib
import io
import json
import time
from contextlib import contextmanager
from pathlib import Path

import mlx.core as mx
from mlx import nn
from mflux.models.common.lora.layer.linear_lora_layer import LoRALinear

ROOT = Path(__file__).resolve().parents[1]
GROUP = "rewriters/qwen3vl-heretic"
TARGETS = (("mlp", "down_proj", 6, 12288), ("self_attn", "o_proj", 7, 4096))


class EnhancementError(RuntimeError):
    """Refuse this job without disabling the image profile."""


class _ReplyCache(dict):
    # MFLUX's vision cache does not include the adapter in its keys.
    hit = False

    def __getitem__(self, key):
        value = super().__getitem__(key)
        self.hit = True
        return value


class _Projection(LoRALinear):
    """Use MFLUX's forward pass without allocating random weights or advancing RNG."""

    def __init__(self, linear, down, up):
        nn.Module.__init__(self)
        self.linear = linear
        self.scale = 1.0
        self.lora_A = down.T
        self.lora_B = up.T


def _weights(expected):
    info = json.loads((ROOT / "rewriters.lock.json").read_bytes())[GROUP]
    (entry,) = (e for e in info["files"] if e["path"].endswith(".safetensors"))
    if expected is not None and (
        expected.get("id") != "heretic"
        or expected.get("sha256") != entry["sha256"]
        or expected.get("revision") != info["revision"]
    ):
        raise ValueError("Queued Heretic version changed")
    path = ROOT / "models" / GROUP / entry["path"]
    if path.is_symlink() or path.stat().st_size != entry["size"]:
        raise ValueError("Heretic adapter missing or invalid")
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != entry["sha256"]:
        raise ValueError("Heretic checksum mismatch")
    return mx.load(io.BytesIO(raw), format="safetensors"), entry["sha256"]


def _bindings(model, weights):
    layers = model.text_encoder.language_model.layers
    if len(layers) != 36 or len(weights) != 118:
        raise ValueError("Expected Qwen3-VL-8B and 59 Heretic pairs")
    pairs = []
    for group, name, start, size in TARGETS:
        for i in range(start, len(layers)):
            parent = getattr(layers[i], group)
            base = getattr(parent, name)
            prefix = f"text_encoders.transformer.model.layers.{i}.{group}.{name}"
            down = weights[prefix + ".lora_down.weight"]
            up = weights[prefix + ".lora_up.weight"]
            if (
                not isinstance(base, nn.QuantizedLinear)
                or base.bits != 8
                or base.weight.shape != (4096, size // 4)
                or down.dtype != mx.float32
                or up.dtype != mx.float32
                or down.shape != (1, size)
                or up.shape != (4096, 1)
            ):
                raise ValueError(f"Unexpected Q8/rank-one shapes at {prefix}")
            pairs.append((parent, name, base, _Projection(base, down, up)))
    return pairs


@contextmanager
def scoped(model, pairs, cache):
    """Install validated modules for one synchronous call. Restore even on parsing errors."""
    state = model.__dict__
    old = state.get("_vision_cache")
    try:
        state["_vision_cache"] = cache
        for parent, name, base, adapter in pairs:
            if getattr(parent, name) is not base:
                raise RuntimeError("Text encoder changed")
            setattr(parent, name, adapter)
        yield
    finally:
        if old is None:
            state.pop("_vision_cache", None)
        else:
            state["_vision_cache"] = old
        for parent, name, base, _ in pairs:
            setattr(parent, name, base)
        if any(getattr(p, n) is not base for p, n, base, _ in pairs):
            raise RuntimeError("Text encoder restore failed")


class Rewriter:
    def __init__(self):
        self.caches = {}

    def rewrite(self, model, req, paths):
        start = time.monotonic()
        kind = req.get("enhancer", "auto")
        if kind == "auto":
            kind = "heretic" if req["profile"] == "omni" else "builtin"
        pairs = []
        key = kind
        if kind == "heretic" and req["profile"] == "omni":
            weights, key = _weights(req.get("enhancer_spec"))
            pairs = _bindings(model, weights)
        elif kind != "builtin":
            raise ValueError("Invalid prompt enhancer for profile")
        cache = self.caches.setdefault(key, _ReplyCache())
        cache.hit = False
        with scoped(model, pairs, cache):
            prompt = (
                model.rewrite_prompt(req["prompt"], paths)
                if paths
                else model.rewrite_text_prompt(req["prompt"])[0]
            )
        if (
            not isinstance(prompt, str)
            or not prompt.strip()
            or len(prompt.encode("utf-16-le")) > 8000
        ):
            raise ValueError("Invalid prompt length")
        return dict(
            id=kind,
            prompt=prompt,
            layers=len(pairs),
            cache_hit=cache.hit,
            seconds=round(time.monotonic() - start, 4),
        )
