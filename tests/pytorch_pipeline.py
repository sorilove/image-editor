"""Run the actual Qwen 2.1 denoiser, scheduler and VAE on CPU with tiny random weights."""

import os
from importlib.util import find_spec
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

os.environ.update(CUDA_VISIBLE_DEVICES="-1", HF_HUB_OFFLINE="1")
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "worker"))

import torch_engine as engine
from torch_memory import GroupedDenoiser, Layout
from accelerate import cpu_offload
from diffusers import AutoencoderKLQwenImage21
from PIL import Image, ImageChops
import torch


class Tokens:
    # The text model is deliberately omitted. The template needs these two
    # methods only during initialization, before encode_prompt is substituted.
    @property
    def tokenizer(self):
        return self

    def encode(self, text):
        return [1]

    def apply_chat_template(self, *args, **kwargs):
        return [[1]]


class SmallPipeline(engine.AtelierPipeline):
    def encode_prompt(self, image, device, **kwargs):
        self.reference_dimensions = [im.size for im in image or []]
        # Four image latents per image slot. Both axes are multiples of 32.
        slots = sum((im.width // 32) * (im.height // 32) for im in image or [])
        mask = torch.tensor([[False] * 4 + [True] * slots], device=device)
        text = torch.zeros((1, 4 + slots, 16), dtype=engine.DTYPE, device=device)
        return text, None, mask


class TextPlaceholder(torch.nn.Linear):
    @property
    def device(self):
        return self.weight.device


class PipelineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        torch.set_num_threads(2)
        cls.pipe = cls.small_pipeline(1)

    @staticmethod
    def small_pipeline(layers, heads=1):
        torch.manual_seed(10)
        pipe = SmallPipeline(
            scheduler=engine.FlowMatchEulerDiscreteScheduler(),
            processor=Tokens(), text_encoder=TextPlaceholder(1, 1),
            vae=AutoencoderKLQwenImage21(base_dim=8, decoder_base_dim=8, num_res_blocks=1).to(engine.VAE_DTYPE),
            transformer=engine.QwenImage21Transformer2DModel(
                num_layers=layers, num_attention_heads=heads, attention_head_dim=16, context_in_dim=16,
                in_channels=64, out_channels=64, patch_size=1, axes_dims_rope=(4, 6, 6),
                causal_condition=True,
            ).to(engine.DTYPE),
        )
        engine.monitor_vae(pipe)
        pipe.set_progress_bar_config(disable=True)
        return pipe

    @torch.inference_mode()
    def render(self, steps, cfg=1, images=None, mask=None, strength=1, turbo=False, reference=64):
        self.pipe.scheduler = engine.FlowMatchEulerDiscreteScheduler(
            use_dynamic_shifting=not turbo, shift_terminal=0.02 if cfg > 1 else None,
        )
        with patch.object(engine, "emit") as events:
            result = engine.draw(self.pipe, "cup", images or [], mask, (96, 64), reference, 17, 0, steps, cfg, strength, turbo)
        self.assertEqual(result.size, (96, 64))
        self.assertEqual(result.mode, "RGBA")
        self.assertEqual(events.call_args.args[0], "decoding")
        return result, [item.kwargs["step"] for item in events.call_args_list if item.args[0] == "step"]

    def test_fp32_vae_preserves_pixel_inputs_and_bf16_denoiser_noise(self):
        pipe = self.small_pipeline(1)
        pixels = torch.full((1, 4, 1, 64, 64), 0.2037, dtype=torch.float32)
        inputs = []
        pipe.vae.encoder.register_forward_pre_hook(lambda m, args: inputs.append(args[0].clone()))
        def prepare(images):
            return pipe.prepare_latents(images, 1, 64, 64, 64, engine.DTYPE, torch.device("cpu"),
                                        torch.Generator().manual_seed(17))
        expected, none = prepare(None)
        self.assertIsNone(none)
        noise, refs = prepare([pixels, pixels])
        self.assertTrue(torch.equal(noise, expected))
        self.assertEqual(noise.dtype, torch.bfloat16)
        self.assertEqual(refs.dtype, torch.bfloat16)
        self.assertEqual(len(inputs), 2)
        for image in inputs:
            self.assertEqual(image.dtype, torch.float32)
            self.assertTrue(torch.equal(image, pixels))
        self.assertEqual(pipe._vae_metrics, {"vae_encode_precision": "float32"})
        self.pipe = pipe
        pipe._vae_metrics.clear()
        self.render(2)
        self.assertEqual(pipe._vae_metrics, {"vae_decode_precision": "float32"})
        self.render(2, images=[Image.new("RGBA", (64, 64), "red")], mask=Image.new("L", (64, 64), 255))
        self.assertEqual(pipe._vae_metrics, {"vae_decode_precision": "float32", "vae_encode_precision": "float32"})
        self.assertTrue(all(p.dtype == torch.float32 for p in pipe.vae.parameters()))

    def test_seed_and_schedule(self):
        first, ticks = self.render(8, turbo=True)
        self.assertEqual(ticks, list(range(9)))
        self.assertEqual(first.tobytes(), self.render(8, turbo=True)[0].tobytes())
        self.assertEqual(self.render(35, cfg=5)[1], list(range(36)))

    def test_cuda_failure_only_retries_auto_once(self):
        for mode, free, retry, event in [
            ("auto", 22528, False, "memory_retry"),
            ("auto", 15360, False, "memory_retry"),
            ("auto", 6144, False, "error"),
            ("auto", 22528, True, "error"),
            ("speed", 22528, False, "error"),
            ("memory", 22528, False, "error"),
        ]:
            req = dict(profile="base", mode="generate", width=1024, height=1024,
                       gpu_memory_mode=mode, memory_retry=retry, edit_available_mib=15000)
            with (self.subTest(mode=mode, free=free, retry=retry), patch.object(engine, "emit") as events,
                  patch.object(engine.traceback, "print_exc"),
                  patch.object(torch.cuda, "reset_peak_memory_stats"),
                  patch.object(torch.cuda, "mem_get_info", return_value=(free * 2**20, 24 * 2**30)),
                  patch.object(engine, "pipeline", side_effect=torch.cuda.OutOfMemoryError())):
                self.assertFalse(engine.Engine().process(req))
                if event == "memory_retry":
                    events.assert_called_with("memory_retry", edit_available_mib=15000)
                else:
                    events.assert_called_with("error", reason="gpu_memory", loading=True)

    def test_review_and_inline_edit_share_the_rewrite_but_never_draw_the_translation(self):
        pipe = self.small_pipeline(1)
        pipe.text_encoder.model = SimpleNamespace(rope_deltas=None)
        pipe.scheduler = engine.FlowMatchEulerDiscreteScheduler(use_dynamic_shifting=False, shift_terminal=None)
        worker = engine.Engine()
        with (TemporaryDirectory() as tmp, patch.object(engine, "emit") as events,
              patch.object(torch.cuda, "reset_peak_memory_stats"),
              patch.object(torch.cuda, "mem_get_info", return_value=(22 * 2**30, 24 * 2**30)),
              patch.object(engine, "pipeline", return_value=(pipe, 0)) as load,
              patch("torch_rewriter.generate", side_effect=['{"rewritten_prompt":"Blue cup."}', "파란 컵."]) as reply,
              patch.object(engine, "draw", wraps=engine.draw) as draw):
            src = Path(tmp, "source.png")
            Image.new("RGB", (64, 64), "red").save(src)
            req = dict(profile="turbo", width=96, height=64, seed=17, enhancer="builtin",
                       reference_paths=[str(src)], reference_size=64, prompt="Change the cup.", lora_trigger="cupstyle")
            self.assertTrue(worker.run(dict(req, mode="enhance", output_paths=[]), complete=events))
            review = events.call_args.kwargs
            self.assertEqual(review["outputs"], [])
            self.assertEqual(review["applied_prompt"], "cupstyle, Blue cup.")
            self.assertEqual(review["enhancement"]["translation_ko"], "cupstyle, 파란 컵.")
            draw.assert_not_called()
            paths = [str(Path(tmp, name)) for name in ("first.png", "second.png")]
            self.assertTrue(worker.run(dict(req, mode="edit", prompt_mode="enhance", output_paths=paths), complete=events))
            combined = events.call_args.kwargs
            self.assertEqual([x["seed"] for x in combined["outputs"]], [17, 18])
            self.assertTrue(combined["enhancement"]["cache_hit"])
            direct = str(Path(tmp, "reviewed.png"))
            self.assertTrue(worker.run(dict(req, mode="edit", prompt=review["applied_prompt"], output_paths=[direct]),
                                       complete=events))
            self.assertNotIn("enhancement", events.call_args.kwargs)
            self.assertEqual(Path(paths[0]).read_bytes(), Path(direct).read_bytes())
            self.assertEqual([call.args[1] for call in draw.call_args_list], [review["applied_prompt"]] * 3)
            self.assertEqual(reply.call_count, 2)
            load.assert_called_once()

    def test_composite_with_two_references_uses_real_small_network(self):
        pipe = self.small_pipeline(1)
        pipe.scheduler = engine.FlowMatchEulerDiscreteScheduler(use_dynamic_shifting=False, shift_terminal=None)
        with (TemporaryDirectory() as tmp, patch.object(engine, "emit") as events,
              patch.object(torch.cuda, "reset_peak_memory_stats"),
              patch.object(torch.cuda, "mem_get_info", return_value=(22 * 2**30, 24 * 2**30)),
              patch.object(engine, "pipeline", return_value=(pipe, 0))):
            files = [str(Path(tmp, f"{name}.png")) for name in ("source","top","mask","result")]
            Image.new("RGBA", (96,64), "navy").save(files[0])
            Image.new("RGBA", (64,64), "orange").save(files[1])
            mask = Image.new("L", (96,64))
            mask.paste(255, (48,0,96,64))
            mask.save(files[2])
            elements = [dict(role="top", method="blend", target_mask="region", source="shirt")]
            req = dict(mode="edit",profile="turbo",width=96,height=64,seed=17,reference_size=64,
                       references=["dst","shirt"],reference_paths=files[:2],prompt="Blue top",
                       output_paths=[files[3]],composition=dict(target="dst",elements=elements),
                       composition_step=dict(elements=elements,enabled=False,part=0,parts=1,masks={"region":files[2]}))
            self.assertTrue(engine.Engine().process(req))
            self.assertEqual(events.call_args.args[0],"done")
            self.assertEqual(events.call_args.kwargs["applied_engine"],"pytorch")
            with Image.open(files[3]) as image:
                self.assertEqual(image.getpixel((20,32)),(0,0,128,255))
                self.assertNotEqual(image.getpixel((80,32)),(0,0,128,255))

    def test_mask_and_multiple_reference_sizes(self):
        red = Image.new("RGBA", (96, 64), "red")
        mask = Image.new("L", red.size)
        mask.paste(255, (48, 0, 96, 64))
        result, ticks = self.render(4, images=[red, red.resize((64, 64))], mask=mask, strength=0.75)
        diff = ImageChops.difference(result, red).getbbox(alpha_only=False)
        self.assertEqual(diff, (48, 0, 96, 64))
        self.assertEqual(ticks, [0, 1, 2, 3])

    def test_original_grids_with_same_ratio_and_different_sizes(self):
        images = [Image.new("RGBA", size, "red") for size in [(64, 64), (96, 96), (64, 96)]]
        original = engine.pipeline_qwenimage21.calculate_dimensions
        self.render(4, images=images, reference=None)
        self.assertEqual(self.pipe.reference_dimensions, [i.size for i in images])
        self.assertIs(engine.pipeline_qwenimage21.calculate_dimensions, original)

    @unittest.skipUnless(find_spec("gguf"), "GGUF not installed")
    @torch.inference_mode()
    def test_q8_draw_all_layouts(self):
        import gguf
        from lora_io import targets

        def build(profile, adapters, layout, text_model):
            self.assertEqual(text_model, "q8")
            pipe = self.small_pipeline(32, heads=2)
            paths = list(targets()) + ["modulation.1", "proj_out",
                "time_text_embed.timestep_embedder.linear_1", "time_text_embed.timestep_embedder.linear_2"]
            for name in paths:
                original = pipe.transformer.get_submodule(name)
                packed = gguf.quants.quantize(original.weight.float().numpy(), gguf.GGMLQuantizationType.Q8_0)
                weight = torch.from_numpy(packed).reshape(original.out_features, -1, 34)
                pipe.transformer.set_submodule(name, engine.torch_q8.Q8Linear(
                    original.in_features, original.out_features, weight))
            if layout.offload == "sequential":
                for component in (pipe.transformer, pipe.vae, pipe.text_encoder):
                    cpu_offload(component, execution_device=torch.device("cpu"))
            elif layout.offload == "group":
                pipe._groups = GroupedDenoiser(pipe, layout, torch.device("cpu"))
            return pipe, 0

        with patch.object(engine, "pipeline", side_effect=build), patch.object(engine, "emit") as events:
            req = dict(profile="base")
            pixels = []
            for plan in [Layout("model", 32), Layout("group", 8, 4), Layout("sequential")]:
                worker = engine.Engine()
                worker.edit_available_mib = 23000
                self.assertIsNotNone(worker.load(req, plan))
                self.assertEqual(worker.metrics["pytorch_precision"], "q8")
                self.assertEqual(worker.metrics["q8_layers"], 228)
                self.pipe = worker.model
                pixels.append(self.render(2, images=[Image.new("RGBA", (64, 64), "red")])[0].tobytes())
                self.assertEqual(worker.load(req, plan), 0)
                other = Layout("sequential") if plan.offload == "model" else Layout("model", 32)
                self.assertIsNone(worker.load(req, other))
                events.assert_called_with("recycle", edit_available_mib=23000)
            self.assertEqual(pixels[0], pixels[1])
            self.assertEqual(pixels[0], pixels[2])

    def test_retired_bf16_image_request_is_rejected_before_loading(self):
        with self.assertRaisesRegex(ValueError, "Only Q8"):
            engine.Engine().run(dict(profile="base", mode="generate", pytorch_precision="bf16"))

    def test_group_offload_reuses_prefix_and_releases_before_decode(self):
        self.pipe = self.small_pipeline(4)
        images = [Image.new("RGBA", (64, 64), "red")]
        expected = self.render(4, cfg=5, images=images)[0].tobytes()
        groups = self.pipe._groups = GroupedDenoiser(self.pipe, Layout("group", 1, 2), torch.device("cpu"))
        for _ in range(2):
            with patch.object(groups.resident.hook, "pre_forward", wraps=groups.resident.hook.pre_forward) as load:
                self.assertEqual(self.render(4, cfg=5, images=images)[0].tobytes(), expected)
                self.assertEqual(load.call_count, 1)
            self.assertTrue(all(p.is_meta for p in self.pipe.transformer.parameters()))

    def test_sequential_offload_with_reference(self):
        red = Image.new("RGBA", (64, 64), "red")
        expected = self.render(4, images=[red])[0]
        # Diffusers appends an accelerator index (cpu:0) if asked to manage
        # CPU-only execution. Use the same Accelerate hooks on unindexed CPU.
        for module in (self.pipe.transformer, self.pipe.vae, self.pipe.text_encoder):
            cpu_offload(module, execution_device=torch.device("cpu"))
        self.addCleanup(self.pipe.remove_all_hooks)
        self.assertTrue(any(p.is_meta for p in self.pipe.transformer.parameters()))
        self.assertEqual(self.render(4, images=[red])[0].tobytes(), expected.tobytes())


if __name__ == "__main__":
    unittest.main()
