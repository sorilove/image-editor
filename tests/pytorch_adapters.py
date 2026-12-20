"""CPU-only checks using a tiny real Diffusers transformer and synthetic LoRA data."""

import json
from importlib.util import find_spec
import os
from pathlib import Path
import sys
import tempfile
import unittest

os.environ.update(CUDA_VISIBLE_DEVICES="-1", HF_HUB_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "worker"))

import torch
from diffusers import DiffusionPipeline, QwenImage21Transformer2DModel
from diffusers.loaders import QwenImageLoraLoaderMixin
from safetensors.torch import save_file

from torch_lora import apply_adapters, normalize
from torch_q8 import Q8Linear, load_weights


class TinyPipeline(DiffusionPipeline, QwenImageLoraLoaderMixin):
    def __init__(self, transformer):
        super().__init__()
        self.register_modules(transformer=transformer)


class AdapterTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "personal.safetensors"
        torch.manual_seed(31)

    @torch.inference_mode()
    def test_q8_peft_and_accelerate(self):
        from accelerate import cpu_offload
        model = QwenImage21Transformer2DModel(
            num_layers=1, num_attention_heads=1, attention_head_dim=32, context_in_dim=32,
            axes_dims_rope=(8, 12, 12),
        )
        attn = model.transformer_blocks[0].attn
        packed = torch.randint(0, 256, (32, 1, 34), dtype=torch.uint8)
        packed[..., :2].view(torch.float16).fill_(0.125)
        attn.to_q = Q8Linear(32, 32, packed)
        x = torch.randn(1, 6, 32)
        expected = x @ (packed[:, 0, 2:].view(torch.int8).float() * 0.125).T
        torch.testing.assert_close(attn.to_q(x), expected)
        name = "diffusion_model.transformer_blocks.0.attn.to_q."
        a, b = torch.randn(4, 32), torch.randn(32, 4)
        save_file({name + "lora_A.weight": a, name + "lora_B.weight": b}, self.path)
        pipe = TinyPipeline(model)
        adapters = [("omni", self.path, 0.75, 1), ("personal", self.path, 0.25, 1)]
        self.assertEqual(apply_adapters(pipe, adapters), 1)
        expected += x @ a.T @ b.T
        torch.testing.assert_close(attn.to_q(x), expected)
        cpu_offload(attn, execution_device=torch.device("cpu"))
        torch.testing.assert_close(attn.to_q(x), expected)
        self.assertEqual(attn.to_q.base_layer.weight.dtype, torch.uint8)
        self.assertTrue(attn.to_q.base_layer.weight.is_meta)

    @unittest.skipUnless(find_spec("gguf"), "GGUF not installed")
    @torch.inference_mode()
    def test_real_gguf_split_and_decode(self):
        import gguf
        import numpy as np
        from torch import nn

        class Projections(nn.Module):
            def __init__(self):
                super().__init__()
                self.block = nn.Module()
                self.block.img_mlp = nn.Module()
                self.block.img_mlp.gate_layer = nn.Linear(64, 32, bias=False, device="meta")
                self.block.img_mlp.proj = nn.Linear(64, 32, bias=False, device="meta")
                self.norm = nn.RMSNorm(32, device="meta")

        path = self.path.with_suffix(".gguf")
        writer = gguf.GGUFWriter(path, "qwen_image")
        qtype = gguf.GGMLQuantizationType.Q8_0
        quant = gguf.quants.quantize(torch.randn(64, 64).numpy(), qtype)
        writer.add_tensor("model.diffusion_model.block.img_mlp.gate_up.weight", quant, raw_dtype=qtype)
        writer.add_tensor("model.diffusion_model.norm.weight", np.ones(32, np.float32))
        writer.write_header_to_file()
        writer.write_kv_data_to_file()
        writer.write_tensors_to_file()
        writer.close()
        data = gguf.GGUFReader(path, mode="c").tensors
        model = Projections()
        self.assertEqual(load_weights(model, data), 2)
        self.assertEqual(model.norm.weight.dtype, torch.bfloat16)
        x = torch.randn(2, 7, 64)
        expected = x @ torch.from_numpy(gguf.quants.dequantize(quant, qtype)).T
        mlp = model.block.img_mlp
        torch.testing.assert_close(torch.cat((mlp.gate_layer(x), mlp.proj(x)), dim=-1), expected)
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            load_weights(Projections(), data[:1])
        with self.assertRaisesRegex(ValueError, "Unexpected GGUF key"):
            load_weights(Projections(), data + data)

    def test_fused_and_sparse(self):
        # A trained MFLUX file uses a fused gate/up pair with a doubled rank.
        name = "diffusion_model.transformer_blocks.0.img_mlp.gate_up."
        a, b = torch.randn(4, 16), torch.randn(96, 4)
        other = "base_model.model.transformer_blocks.0.attn.to_k."
        down, up = torch.randn(2, 16), torch.randn(16, 2)
        save_file({
            name + "lora_A.weight": a, name + "lora_B.weight": b,
            other + "lora_down.weight": down, other + "lora_up.weight": up,
            other + "alpha": torch.tensor(1.),
        }, self.path)
        with self.assertRaisesRegex(ValueError, "layer count"):
            normalize(self.path, 224)
        model = QwenImage21Transformer2DModel(
            num_layers=1, num_attention_heads=1, attention_head_dim=16, context_in_dim=16,
            axes_dims_rope=(4, 6, 6),
        )
        block = model.transformer_blocks[0]
        x = torch.randn(1, 8, 16)
        before = [layer(x) for layer in (block.img_mlp.gate_layer, block.img_mlp.proj, block.attn.to_k)]
        pipe = TinyPipeline(model)
        self.assertEqual(apply_adapters(pipe, [("personal", self.path, 0.65, 3)]), 3)
        delta = (x @ a.T @ b.T * 0.65).chunk(2, dim=-1)
        torch.testing.assert_close(block.img_mlp.gate_layer(x), before[0] + delta[0])
        torch.testing.assert_close(block.img_mlp.proj(x), before[1] + delta[1])
        torch.testing.assert_close(block.attn.to_k(x), before[2] + x @ down.T @ up.T * (0.65 / 2))

    def test_metadata_and_unsupported_targets(self):
        name = "transformer.transformer_blocks.0.attn.to_q."
        a, b = torch.ones(4, 16), torch.ones(16, 4)
        save_file({name + "lora_A.default.weight": a, name + "lora_B.default.weight": b},
                  self.path, metadata={"lora_adapter_metadata": json.dumps({
                      "transformer.lora_alpha": 6, "transformer.use_rslora": True,
                  })})
        torch.testing.assert_close(normalize(self.path, 1)[name + "lora_B.weight"], b * 3)
        save_file({"not_a_target": a}, self.path)
        with self.assertRaisesRegex(ValueError, "Unexpected LoRA"):
            normalize(self.path, 1)


if __name__ == "__main__":
    unittest.main()
