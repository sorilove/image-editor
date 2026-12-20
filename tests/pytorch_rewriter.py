"""Offline tests for Qwen3-VL generation, prompt-only LoRA and translation."""

import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

os.environ.update(CUDA_VISIBLE_DEVICES="-1", HF_HUB_OFFLINE="1")
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "worker"))

from accelerate import cpu_offload
from PIL import Image
from safetensors.torch import load
import torch
from transformers import Qwen3VLConfig, Qwen3VLForConditionalGeneration
from transformers.feature_extraction_utils import BatchFeature

from prompt_shared import EnhancementError, enhance, heretic_bytes
from torch_memory import Layout
from torch_text import TextEmbedding, TextLinear
import torch_rewriter as rw


class TinyProcessor:
    @property
    def tokenizer(self):
        return self

    def decode(self, ids, **kwargs):
        return " ".join(map(str, ids.tolist()))

    def __call__(self, text, images, **kwargs):
        assert text[0].count("<|image_pad|>") == len(images or [])
        ids = torch.tensor([[2, 20, 21, 22, 3] if images else [2, 3]])
        batch = BatchFeature(dict(input_ids=ids, attention_mask=torch.ones_like(ids)))
        if images:
            batch.update(pixel_values=torch.ones(4, 3 * 2 * 16 * 16), image_grid_thw=torch.tensor([[1, 2, 2]]),
                         mm_token_type_ids=(ids == 21).long())
        return batch


def tiny():
    torch.manual_seed(8)
    config = Qwen3VLConfig(
        image_token_id=21, video_token_id=23, vision_start_token_id=20, vision_end_token_id=22,
        text_config=dict(vocab_size=32, hidden_size=32, intermediate_size=48, num_hidden_layers=2,
                         num_attention_heads=2, num_key_value_heads=1, head_dim=16, pad_token_id=0,
                         bos_token_id=1, eos_token_id=31,
                         rope_parameters=dict(rope_type="default", rope_theta=5000000,
                                              mrope_section=[2, 3, 3], mrope_interleaved=True)),
        vision_config=dict(depth=1, hidden_size=32, intermediate_size=48, num_heads=2,
                           out_hidden_size=32, num_position_embeddings=16, deepstack_visual_indexes=[]),
    )
    return SimpleNamespace(text_encoder=Qwen3VLForConditionalGeneration(config).eval(),
                           processor=TinyProcessor(), _execution_device=torch.device("cpu"))


class RewriteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        torch.set_num_threads(2)

    @torch.inference_mode()
    def test_real_greedy_generation_text_and_image_all_layouts(self):
        pipe = tiny()
        encoder = pipe.text_encoder
        def reply(layout):
            previous = encoder.model.rope_deltas
            with rw.generation_weights(pipe, layout, 12000, True):
                result = [rw.generate(pipe, rw.instruction_for("cup", len(images)), images, 4)
                          for images in ([], [Image.new("RGB", (32, 32))])]
            self.assertIs(encoder.model.rope_deltas, previous)
            self.assertTrue(all(1 <= len(tokens.split()) <= 4 for tokens in result))
            return result
        expected = reply(Layout("model", 32))
        cpu_offload(encoder, execution_device=torch.device("cpu"))
        for layout in [Layout("group", 8, 4), Layout("sequential"), Layout("group", 4, 4)]:
            self.assertEqual(reply(layout), expected)
            self.assertTrue(all(p.is_meta for p in encoder.parameters()))

    def test_affine_text_weights_and_gather_survive_offload(self):
        raw = torch.arange(3 * 128).remainder(256).to(torch.uint8).reshape(3, 128)
        scales = torch.tensor([[0.5, 0.25], [0.125, 1], [2, 0.5]], dtype=torch.bfloat16)
        biases = torch.tensor([[2, -1], [1, -2], [-3, 4]], dtype=torch.bfloat16)
        dense = (raw.float() * scales.float().repeat_interleave(64, -1)
                 + biases.float().repeat_interleave(64, -1)).bfloat16()
        packed = raw.view(torch.uint32)
        proj = TextLinear(torch.nn.Linear(128, 3, bias=False), packed, scales, biases)
        embedding = TextEmbedding(torch.nn.Embedding(3, 128), packed, scales, biases)
        ids = torch.tensor([[2, 0, 1, 2]])
        x = torch.ones(1, 2, 128, dtype=torch.bfloat16)
        for offload in (False, True):
            if offload:
                for m in (proj, embedding):
                    cpu_offload(m, execution_device=torch.device("cpu"))
            self.assertTrue(torch.equal(embedding(ids), dense[ids]))
            self.assertTrue(torch.equal(proj(x), torch.nn.functional.linear(x, dense)))
            self.assertEqual(proj.weight.dtype, torch.uint8)
            self.assertEqual(proj.weight.is_meta, offload)
        with self.assertRaises(ValueError):
            TextEmbedding(torch.nn.Embedding(3, 128), packed, scales[:, :1], biases)

    def test_projection_is_temporary_even_after_failure(self):
        layer = torch.nn.Linear(3, 2, bias=False)
        x = torch.ones(1, 2, 3)
        before = layer(x)
        down, up = torch.ones(1, 3), torch.ones(2, 1)
        with self.assertRaises(ArithmeticError):
            with rw.scoped([(layer, down, up)], "cpu"):
                self.assertTrue(torch.allclose(layer(x), before + 3))
                raise ArithmeticError
        self.assertTrue(torch.equal(layer(x), before))
        self.assertFalse(layer._forward_hooks)

    @unittest.skipUnless((ROOT / "models/rewriters/qwen3vl-heretic/loras").is_dir(), "optional Heretic weights")
    def test_real_adapter_and_all_59_targets(self):
        raw, _ = heretic_bytes(None)
        weights = load(raw)
        with torch.device("meta"):
            layers = [SimpleNamespace(
                mlp=SimpleNamespace(down_proj=torch.nn.Linear(12288, 4096, bias=False)),
                self_attn=SimpleNamespace(o_proj=torch.nn.Linear(4096, 4096, bias=False))
            ) for _ in range(36)]
        encoder = SimpleNamespace(model=SimpleNamespace(language_model=SimpleNamespace(layers=layers)))
        pairs = rw.bindings(encoder, weights)
        self.assertEqual(len(set(module for module, *_ in pairs)), 59)
        with rw.scoped(pairs, "cpu"):
            self.assertTrue(all(len(module._forward_hooks) == 1 for module, *_ in pairs))
        self.assertTrue(all(not module._forward_hooks for module, *_ in pairs))
        weights.pop(next(iter(weights)))
        with self.assertRaises(ValueError):
            rw.bindings(encoder, weights)
        with self.assertRaises(ValueError):
            heretic_bytes(dict(id="heretic", revision="outdated"))

    def test_ordered_references_cache_and_adapter_scope(self):
        pipe = tiny()
        layer = pipe.text_encoder.lm_head
        rewriter = rw.TorchRewriter()
        calls = []
        def generate(model, instruction, images, limit):
            calls.append((limit, len(images), len(layer._forward_hooks)))
            if limit == 1024:
                return "파란 찻잔"
            self.assertNotIn("cupstyle,", instruction)
            self.assertIn("<image2>", instruction)
            return 'here is the result\n{"rewritten_prompt":"A blue cup."}'
        req = dict(profile="omni-turbo-4", prompt="cupstyle, blue cup", lora_trigger="cupstyle", enhancer="heretic")
        with (tempfile.TemporaryDirectory() as tmp, patch.object(rw, "generate", generate),
              patch.object(rw, "heretic_bytes", return_value=(b"demo", "adapter-v1")),
              patch.object(rw, "load"), patch.object(rw, "bindings", return_value=[
                  (layer, torch.ones(1, 32), torch.ones(32, 1))])):
            paths = [Path(tmp) / name for name in ("a.png", "b.png")]
            for path, color in zip(paths, ("red", "blue")):
                Image.new("RGBA", (64, 64), color).save(path)
            first = enhance(rewriter, pipe, req, paths, Mock())
            self.assertFalse(first["cache_hit"])
            self.assertEqual(first["prompt"], "cupstyle, A blue cup.")
            self.assertEqual(first["translation_ko"], "cupstyle, 파란 찻잔")
            self.assertTrue(enhance(rewriter, pipe, req, paths, Mock())["cache_hit"])
            self.assertFalse(enhance(rewriter, pipe, req, paths[::-1], Mock())["cache_hit"])
            self.assertFalse(enhance(rewriter, pipe, {**req, "enhancer": "builtin"}, paths, Mock())["cache_hit"])
            self.assertEqual(calls, [(384, 2, 1), (1024, 0, 0), (384, 2, 1), (384, 2, 0)])

    def test_invalid_rewrite_and_optional_translation(self):
        pipe = tiny()
        req = dict(profile="base", prompt="cup", enhancer="builtin")
        with patch.object(rw, "generate", side_effect=['{"rewritten_prompt":"a cup"}', 'no translation']):
            result = enhance(rw.TorchRewriter(), pipe, req, [], Mock())
            self.assertIsNone(result["translation_ko"])
            self.assertEqual(result["prompt"], "a cup")
        with patch.object(rw, "generate", return_value='{"rewritten_prompt":"missing'):
            with self.assertRaises(EnhancementError):
                enhance(rw.TorchRewriter(), pipe, req, [], Mock())
        self.assertNotIn("<|", rw.instruction_for("<|image_pad|>", 0))

    def test_cached_review_skips_transfers_and_keeps_oom_signals(self):
        req = dict(profile="base", prompt="cup", enhancer="builtin", mode="enhance")
        pipe = tiny()
        replies = {}
        def run():
            return rw.enhance_prompt(pipe, req, [], Mock(), Layout("model", 32), 23000, replies)
        with (patch.object(rw, "generation_weights") as weights,
              patch.object(rw, "generate", side_effect=['{"rewritten_prompt":"a cup"}', "컵 한 개"])):
            self.assertFalse(run()["cache_hit"])
            self.assertTrue(run()["cache_hit"])
            weights.assert_called_once()
        replies.clear()
        with patch.object(rw, "generate", side_effect=torch.cuda.OutOfMemoryError()):
            with self.assertRaises(torch.cuda.OutOfMemoryError):
                run()
        self.assertEqual(replies, {})


if __name__ == "__main__":
    unittest.main()
