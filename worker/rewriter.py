"""Scoped prompt-only LoRA for Atelier's serial MLX worker."""

import io
import time
from contextlib import contextmanager

import mlx.core as mx
from mlx import nn
from mflux.models.common.lora.layer.linear_lora_layer import LoRALinear
from profiles import OMNI_PROFILES
from prompt_shared import TARGETS, heretic_bytes, korean_instruction, korean_text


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
    raw, sha = heretic_bytes(expected)
    return mx.load(io.BytesIO(raw), format="safetensors"), sha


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
            q8 = (isinstance(base, nn.QuantizedLinear) and base.bits == 8
                  and base.weight.shape == (4096, size // 4))
            bf16 = (isinstance(base, nn.Linear) and base.weight.dtype == mx.bfloat16
                    and base.weight.shape == (4096, size))
            if (
                not (q8 or bf16)
                or down.dtype != mx.float32
                or up.dtype != mx.float32
                or down.shape != (1, size)
                or up.shape != (4096, 1)
            ):
                raise ValueError(f"Unexpected text projection/rank-one shapes at {prefix}")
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

    def korean(self, model, prompt):
        # Translate the final rewrite only. Never send the reference images or
        # let translation reads change the rewrite cache's hit flag.
        with scoped(model, [], self.caches.setdefault("ko", {})):
            return korean_text(model._vision_reply(korean_instruction(prompt), [], 1024))

    def rewrite(self, model, req, paths):
        start = time.monotonic()
        kind = req.get("enhancer", "auto")
        if kind == "auto":
            kind = "heretic" if req["profile"] in OMNI_PROFILES else "builtin"
        pairs = []
        key = kind
        if kind == "heretic" and req["profile"] in OMNI_PROFILES:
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
