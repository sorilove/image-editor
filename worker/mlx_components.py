"""Route the serial MFLUX initializer to the shared encoder and VAE."""

from contextlib import contextmanager
import sys
from unittest.mock import patch

import mlx.core as mx
from mlx.utils import tree_flatten
from mflux.models.common.weights.loading.weight_loader import WeightLoader

from shared_models import BASE, text_root, verify_components


@contextmanager
def shared_components(text_model="q8"):
    # MFLUX accepts one checkpoint directory. Redirect only its per-component
    # reads while constructing a model. Never modify the installed package.
    files = verify_components(text_model)
    original = WeightLoader.load_single_local
    loaded = set()

    def load(component, root_path):
        if component.name == "vae":
            result = original(component, BASE)
            tensors = tree_flatten(result.components["vae"])
            if not tensors or any(value.dtype != mx.float32 for _, value in tensors):
                raise ValueError("Expected the original FP32 VAE for every MLX profile")
            loaded.add("vae")
            return result
        if component.name != "text_encoder":
            return original(component, root_path)
        loaded.add("text_encoder")
        if text_model != "bf16" or sys.platform != "win32":
            return original(component, text_root(text_model))
        # The Windows MLX path reader truncates large shard sizes. Python
        # file streams support 64-bit offsets. Skip the extra metadata pass
        # for this known, verified Hugging Face checkpoint.
        def read_shards(_path, _mode, _weight_files):
            weights = {}
            for file in files:
                with file.open("rb") as stream:
                    weights.update(mx.load(stream, format="safetensors"))
            return weights

        with (patch.object(WeightLoader, "_try_load_mflux_format", return_value=(None, None, None)),
              patch.object(WeightLoader, "_load_safetensors", staticmethod(read_shards))):
            return original(component, BASE)

    with patch.object(WeightLoader, "load_single_local", staticmethod(load)):
        yield
    if loaded != {"vae", "text_encoder"}:
        raise ValueError("Shared MFLUX components were not loaded")
