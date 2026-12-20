"""Qwen3-VL from the shared MFLUX 8-bit affine checkpoint on PyTorch."""

import torch
from torch import nn
from torch.nn import functional as F

GROUP = 64


def unpack(codes, scales, biases):
    # Each uint32 from the file holds four unsigned bytes in little-endian order.
    packed = codes.reshape(*scales.shape, GROUP)
    return torch.addcmul(biases.unsqueeze(-1), scales.unsqueeze(-1), packed).flatten(-2)


def install(layer, weight, scales, biases):
    rows, columns = layer.weight.shape
    if (columns % GROUP or weight.dtype != torch.uint32 or weight.shape != (rows, columns // 4)
            or scales.shape != (rows, columns // GROUP) or biases.shape != scales.shape
            or scales.dtype != torch.bfloat16 or biases.dtype != torch.bfloat16):
        raise ValueError("Invalid affine Q8 matrix")
    # Parameters follow the same device and offload hooks as ordinary weights.
    layer.weight = nn.Parameter(weight.view(torch.uint8), requires_grad=False)
    layer.scales = nn.Parameter(scales, requires_grad=False)
    layer.biases = nn.Parameter(biases, requires_grad=False)


class TextLinear(nn.Linear):
    def __init__(self, original, weight, scales, biases):
        super().__init__(original.in_features, original.out_features, bias=False, device="meta")
        install(self, weight, scales, biases)
        self.bias = original.bias

    def forward(self, x):
        return F.linear(x, unpack(self.weight, self.scales, self.biases), self.bias)


class TextEmbedding(nn.Embedding):
    def __init__(self, original, weight, scales, biases):
        super().__init__(original.num_embeddings, original.embedding_dim, original.padding_idx, device="meta")
        install(self, weight, scales, biases)

    def forward(self, ids):
        # Gather first to avoid unpacking the entire vocabulary for one token.
        return unpack(self.weight[ids], self.scales[ids], self.biases[ids])


def load_q8(root, files):
    from accelerate import init_empty_weights
    from safetensors import safe_open
    from transformers import Qwen3VLConfig, Qwen3VLForConditionalGeneration

    config = Qwen3VLConfig.from_pretrained(root / "text_encoder", local_files_only=True)
    with init_empty_weights():
        model = Qwen3VLForConditionalGeneration(config)
    weights = {}
    for path in files:
        with safe_open(str(path), framework="pt", device="cpu") as shard:
            if shard.metadata().get("quantization_level") != "8":
                raise ValueError("Expected a Q8 text encoder")
            for name in shard.keys():
                if name in weights:
                    raise ValueError("Duplicate Q8 text tensor")
                weights[name] = shard.get_tensor(name)

    quantized = 0
    for key, expected in list(model.named_parameters()):
        name = key.removeprefix("model.")
        value = weights.pop(name)
        path, parameter = key.rsplit(".", 1)
        layer = model.get_submodule(path)
        if value.dtype == torch.uint32:
            if parameter != "weight" or not isinstance(layer, (nn.Linear, nn.Embedding)):
                raise ValueError("Unsupported Q8 text projection: " + name)
            prefix = name.removesuffix("weight")
            cls = TextLinear if isinstance(layer, nn.Linear) else TextEmbedding
            model.set_submodule(path, cls(layer, value, weights.pop(prefix + "scales"), weights.pop(prefix + "biases")))
            quantized += 1
        else:
            if name == "visual.patch_embed.proj.weight":
                value = value.permute(0, 4, 1, 2, 3).contiguous()
            if value.shape != expected.shape or value.dtype != torch.bfloat16:
                raise ValueError("Unexpected text tensor: " + name)
            setattr(layer, parameter, nn.Parameter(value, requires_grad=False))
    # Transformers builds the two rotary frequency buffers from config.
    if (quantized != 344 or set(weights) != {"language_model.rotary_emb.inv_freq", "visual.rotary_pos_emb.inv_freq"}
            or any(p.is_meta for p in model.parameters())):
        raise ValueError("Incomplete Q8 text encoder")
    return model.eval()
