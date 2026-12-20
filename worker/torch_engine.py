"""Offline Qwen Image 2.1 Q8 worker. Never import MLX into this process."""

from contextlib import nullcontext
import gc
from importlib.metadata import distribution
import json
from pathlib import Path
import sys
import time
import traceback

from image_worker import ROOT, MODELS, ADAPTER, ACCELERATORS, OMNI, emit, save_png
from edit_size import EditPlan, PaddingTooSmall, UpscaleError, read, reference_budget
from native_reference import dimensions, prepare_originals, torch_originals
from lora_io import digest
from lora_prompt import with_trigger
from profiles import OMNI_PROFILES, OMNI_TURBO, STEPS

import numpy as np
import psutil
import torch
import diffusers
from accelerate import init_empty_weights
from diffusers import AutoencoderKLQwenImage21, FlowMatchEulerDiscreteScheduler, QwenImage21Pipeline, QwenImage21Transformer2DModel
from diffusers.pipelines.qwenimage21.pipeline_qwenimage21 import calculate_shift
from diffusers.pipelines.qwenimage21 import pipeline_qwenimage21
from filelock import FileLock, Timeout
from PIL import Image
from torch_lora import apply_adapters
from torch_memory import GroupedDenoiser, memory_plan
from torch_rewriter import enhance_prompt
import torch_q8
from shared_models import BASE, text_root, verify_components
from torch_text import TextEmbedding, TextLinear, load_q8

# Qwen/Qwen-Image-2.1-Turbo model_index.json. The scheduler appends the final zero.
SIGMAS = [1.0, 0.978453, 0.95418, 0.926626, 0.89508, 0.845148, 0.704534, 0.414568]
DTYPE = torch.bfloat16
VAE_DTYPE = torch.float32


def check():
    import peft
    from transformers import Qwen3VLForConditionalGeneration, Qwen3VLProcessor  # noqa: F401

    if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported(including_emulation=False):
        raise RuntimeError("BF16 CUDA GPU required")
    x = torch.ones((32, 32), device="cuda", dtype=DTYPE)
    if (x @ x)[0, 0].item() != 32:
        raise RuntimeError("CUDA calculation failed")
    pixels = torch.ones((1, 8, 16, 16), device="cuda", dtype=DTYPE)
    if torch.nn.functional.conv2d(pixels, pixels[:, :, :3, :3])[0, 0, 0, 0].item() != 72:
        raise RuntimeError("CUDA convolution failed")
    from gguf import GGUFReader  # noqa: F401
    packed = torch.ones((32, 1, 34), device="cuda", dtype=torch.uint8)
    packed[..., :2].view(torch.float16).fill_(0.5)
    if torch_q8.Q8Linear(32, 32, packed)(x)[0, 0].item() != 16:
        raise RuntimeError("Q8 CUDA calculation failed")
    metadata = json.loads(distribution("diffusers").read_text("direct_url.json") or "{}")
    return dict(engine="pytorch", backend="cuda", device=torch.cuda.get_device_name(),
                vram_mib=torch.cuda.get_device_properties(0).total_memory // 2**20,
                source=metadata.get("url"), q8=True,
                torch=torch.__version__, diffusers=diffusers.__version__, peft=peft.__version__)


def custom_transformer(turbo):
    config = json.loads((BASE / "transformer/config.json").read_bytes())
    with init_empty_weights():
        model = QwenImage21Transformer2DModel.from_config(config)
    return torch_q8.transformer(model, turbo)


def adapters_for(req):
    profile = req["profile"]
    adapters, metrics = [], {}
    if profile in OMNI_PROFILES:
        scale = req.get("omni_scale", 1.0)
        fixed = [("omni", ADAPTER, OMNI, scale)]
        metrics.update(omni_scale=scale, omni_sha256=OMNI["sha256"])
        if profile in OMNI_TURBO:
            group = "loras/" + profile
            accelerator = ACCELERATORS[group]["files"][0]
            fixed.append(("accelerator", group, accelerator, 1.0))
            metrics.update(turbo_scale=1.0, turbo_sha256=accelerator["sha256"])
        sums = (MODELS / ADAPTER / "SHA256SUMS").read_text().splitlines()
        for name, group, file, factor in fixed:
            path = MODELS / group / file["path"]
            if digest(path) != file["sha256"] or not any(
                row.split() == [file["sha256"], file["path"]] for row in sums
            ):
                raise ValueError("Omni checksum mismatch")
            adapters.append((name, path, factor, 224))
    if req.get("lora_id"):
        path, sha, layers = req["lora_path"], req["lora_sha256"], req["personal_layers"]
        if digest(path) != sha:
            raise ValueError("lora_corrupt")
        adapters.append(("personal", path, req["lora_scale"], layers))
        metrics.update(lora_sha256=sha, personal_layers=layers)
    if any(not 0 < factor <= 1 or not 1 <= count <= 224 for _, _, factor, count in adapters):
        raise ValueError("LoRA profile mismatch")
    metrics["lora_scale"] = req.get("lora_scale", metrics.get("omni_scale"))
    return adapters, metrics


class AtelierPipeline(QwenImage21Pipeline):
    _groups = None

    @property
    def _execution_device(self):
        return self._groups.device if self._groups else super()._execution_device

    def prepare_latents(self, images, batch_size, num_channels_latents, height, width, dtype, device,
                        generator, latents=None):
        # Diffusers normally releases the encoder on the first transformer call.
        # Editing also encodes references with the VAE before that call. Make
        # room for those images as soon as both prompt embeddings are ready.
        if images and next(self.text_encoder.parameters()).is_cuda:
            self.text_encoder.to("cpu")
            torch.cuda.empty_cache()
        # Diffusers otherwise casts both the noise and source pixels to the
        # denoiser's dtype before encoding. Keep the seeded noise in BF16.
        args = batch_size, num_channels_latents, height, width
        noise, _ = super().prepare_latents(None, *args, dtype, device, generator, latents)
        if not images:
            return noise, None
        _, references = super().prepare_latents(images, *args, VAE_DTYPE, device, generator, noise)
        if images and next(self.vae.parameters()).is_cuda:
            self.vae.to("cpu")
            torch.cuda.empty_cache()
        return noise, references.to(dtype)


def monitor_vae(pipe):
    """Measure the actual passes, including tiled and offloaded execution."""
    pipe._vae_metrics = {}

    def record(phase):
        def check(module, args, output):
            if args[0].dtype != VAE_DTYPE or output.dtype != VAE_DTYPE:
                raise RuntimeError("Unexpected VAE precision: " + phase)
            pipe._vae_metrics[phase] = "float32"
        return check

    pipe.vae.encoder.register_forward_hook(record("vae_encode_precision"))
    pipe.vae.decoder.register_forward_hook(record("vae_decode_precision"))


def pipeline(profile, adapters, layout, text_model="q8"):
    shards = verify_components(text_model)
    # The RTX 30 series defaults to TF32 for FP32 convolutions. This
    # dedicated worker keeps FP32 operations at IEEE precision throughout.
    torch.backends.cudnn.conv.fp32_precision = "ieee"
    torch.backends.cuda.matmul.fp32_precision = "ieee"
    vae = AutoencoderKLQwenImage21.from_pretrained(
        str(BASE / "vae"), dtype=VAE_DTYPE, local_files_only=True, use_safetensors=True,
    )
    components = {"text_encoder": load_q8(text_root(text_model), shards)} if text_model == "q8" else {}
    pipe = AtelierPipeline.from_pretrained(
        str(BASE), dtype=DTYPE, use_safetensors=True, local_files_only=True,
        low_cpu_mem_usage=True, vae=vae, transformer=custom_transformer(profile == "turbo"), **components,
    )
    if any(p.dtype != VAE_DTYPE for p in pipe.vae.parameters()):
        raise ValueError("Expected original FP32 VAE weights")
    monitor_vae(pipe)
    text_layers = sum(isinstance(m, (TextEmbedding, TextLinear)) for m in pipe.text_encoder.modules())
    if text_layers != (344 if text_model == "q8" else 0) or pipe.text_encoder.dtype != DTYPE:
        raise ValueError("Loaded text encoder differs from the request")
    if profile == "turbo" or profile in OMNI_TURBO:
        # Omni accelerators run on the regular model with resolution-dependent shift.
        pipe.scheduler = FlowMatchEulerDiscreteScheduler.from_config(
            pipe.scheduler.config, shift_terminal=None, use_dynamic_shifting=profile != "turbo"
        )
    layers = apply_adapters(pipe, adapters)
    if sum(isinstance(m, torch_q8.Q8Linear) for m in pipe.transformer.modules()) != 228:
        raise ValueError("Incomplete Q8 transformer after applying adapters")
    # The default 256 px tiles can leave colored seams on smooth backgrounds.
    # Keep ordinary canvases whole and tile larger ones with a broad overlap.
    tile = 1024 if layout.offload == "model" else 512
    pipe.vae.enable_tiling(tile, tile, 3 * tile // 4, 3 * tile // 4)
    pipe.set_progress_bar_config(disable=True)
    if layout.offload == "group":
        pipe._groups = GroupedDenoiser(pipe, layout, torch.device("cuda:0"))
    elif layout.offload == "sequential":
        pipe.enable_sequential_cpu_offload()
    else:
        pipe.enable_model_cpu_offload()
    return pipe, layers


class Engine:
    model = identity = None
    can_retry = False

    def process(self, req):
        try:
            if "composition_step" in req:
                from composition import run_step
                return run_step(req, self.run, emit)
            return self.run(req)
        except torch.cuda.OutOfMemoryError:
            traceback.print_exc(file=sys.stderr)
            if self.can_retry:
                emit("memory_retry", edit_available_mib=self.edit_available_mib)
            else:
                emit("error", reason="gpu_memory", loading=self.model is None)
            return False

    def load(self, req, layout):
        profile = req["profile"]
        text_model = req.get("text_model", "q8")
        identity = (profile, text_model, layout, req.get("omni_scale"), req.get("lora_id"), req.get("lora_sha256"),
                    req.get("lora_scale"), req.get("personal_layers"))
        if self.identity == identity:
            if req.get("lora_id") and digest(req["lora_path"]) != req["lora_sha256"]:
                raise ValueError("lora_corrupt")
            return 0
        if self.model is not None:
            # Release mapped tensors and hooks in a fresh process before loading
            # another layout. Never keep two sets of BF16 weights in host RAM.
            emit("recycle", edit_available_mib=self.edit_available_mib)
            return None
        start = time.monotonic()
        emit("loading", profile=profile)
        gc.collect()
        torch.cuda.empty_cache()
        adapters, metrics = adapters_for(req)
        self.model, metrics["lora_layers"] = pipeline(profile, adapters, layout, text_model)
        q8_layers = sum(isinstance(m, torch_q8.Q8Linear) for m in self.model.transformer.modules())
        metrics.update(pytorch_precision="q8", q8_layers=q8_layers, text_model=text_model)
        if profile in OMNI_TURBO:
            metrics["sigma_shift_terminal"] = self.model.scheduler.config.shift_terminal
        if layout.offload != "model":
            metrics["offload_bytes"] = sum(
                p.numel() * p.element_size()
                for component in (self.model.text_encoder, self.model.transformer, self.model.vae)
                for p in component.parameters() if p.is_meta
            )
        self.identity, self.metrics = identity, metrics
        self.replies = {}
        return round(time.monotonic() - start, 3)

    @torch.inference_mode()
    def run(self, req, complete=emit):
        self.can_retry = False
        if req.get("pytorch_precision", "q8") != "q8":
            raise ValueError("Only Q8 image weights are supported")
        profile = req["profile"]
        standalone = req["mode"] == "enhance"
        rewriting = standalone or req.get("prompt_mode") == "enhance"
        if (profile not in STEPS or req["mode"] not in ("generate", "edit", "enhance")
                or req.get("prompt_mode", "direct") not in ("direct", "enhance")):
            raise ValueError("Unsupported PyTorch request")
        torch.cuda.empty_cache()
        torch.cuda.reset_peak_memory_stats()
        free_mib = torch.cuda.mem_get_info()[0] // 2**20
        self.edit_available_mib = req.get("edit_available_mib", free_mib)
        start = time.monotonic()
        paths = req.get("reference_paths", [])
        plan = None
        if req.get("edit_size", "off") != "off":
            emit("optimizing")
            plan = EditPlan(req, self.edit_available_mib, progress=emit)
        ref_size = reference_budget(req, plan)
        blend_source = None
        if standalone:
            # The rewriter uses its own small, ordered views of the originals.
            images = []
        elif ref_size is None:
            images = prepare_originals(paths, plan)
            if req.get("mask_path") or req.get("strength", 1) < 1:
                blend_source = plan.image if plan else read(paths[0], "RGBA")
        else:
            images = ([plan.model_input(ref_size)] if plan else []) + [
                read(path, "RGBA") for path in paths[1 if plan else 0:]
            ]
        if req.get("blend_path"):
            blend_source = read(req["blend_path"], "RGBA")
        mask = plan.mask if plan else read(req["mask_path"], "L") if req.get("mask_path") else None
        size = plan.canvas if plan else (req["width"], req["height"])
        ref_pixels = len(paths) * 512**2 if standalone else 0
        for image in images:
            w, h = image.size
            if ref_size is not None:
                w, h, _ = pipeline_qwenimage21.calculate_dimensions(ref_size**2, w / h)
            ref_pixels += w * h
        mode = req.get("gpu_memory_mode", "auto")
        # An already-running server can still submit its legacy boolean.
        if "gpu_memory_mode" not in req and "gpu_memory_saver" in req:
            small_gpu = torch.cuda.get_device_properties(0).total_memory < 20 * 1024**3
            mode = "memory" if req["gpu_memory_saver"] or small_gpu else "speed"
        personal_bytes = Path(req["lora_path"]).stat().st_size if req.get("lora_id") else 0
        layout, memory = memory_plan(mode, profile, size, ref_pixels, personal_bytes, free_mib,
                                     psutil.virtual_memory().available // 2**20, req.get("memory_retry", False),
                                     text_model=req.get("text_model", "q8"))
        self.can_retry = mode == "auto" and layout.offload != "sequential"
        emit("memory_plan", offload=layout.offload, memory_retry=memory["memory_retry"])
        load_s = self.load(req, layout)
        if load_s is None:
            return False
        pipe = self.model
        vae_metrics = getattr(pipe, "_vae_metrics", {})
        vae_metrics.clear()
        emit("ready", load_s=load_s, lora_layers=self.metrics["lora_layers"], applied_engine="pytorch")
        steps = STEPS[profile]
        cfg = 5 if steps == 35 else 1
        prompt = with_trigger(req["prompt"], req.get("lora_trigger", ""))
        details = {}
        if rewriting:
            details["enhancement"] = enhance_prompt(pipe, req, paths, emit, layout, free_mib, self.replies)
            prompt = details["enhancement"]["prompt"]
        if req.get("transparent"):
            prompt = ("This is an RGBA image with transparency. " + prompt
                      + " The image has alpha channel and the background is transparent.")
        results = []
        for i, name in enumerate([] if standalone else req["output_paths"]):
            tick = time.monotonic()
            seed = req["seed"] + i
            emit("encoding", index=i)
            image = draw(pipe, prompt, images, mask, size, ref_size, seed, i, steps, cfg,
                         req.get("strength", 1), profile == "turbo", blend_source)
            emit("finalizing", index=i)
            if image.size != size:
                raise ValueError("Unexpected output size")
            if plan:
                if plan.restore_ai:
                    emit("restoring", index=i)
                image = plan.finish(image)
            emit("saving", index=i)
            results.append(save_png(image, name, seed, tick, req.get("transparent")))
        complete(
            "done", applied_engine="pytorch", applied_prompt=prompt, outputs=results,
            **({} if standalone else dict(steps=steps, cfg=cfg, negative_prompt=" " if cfg > 1 else None)),
            load_s=load_s, seconds=round(time.monotonic() - start - load_s, 3),
            peak_bytes=torch.cuda.max_memory_allocated(), compute_precision="bfloat16",
            torch_version=torch.__version__, diffusers_version=diffusers.__version__,
            reference_size=ref_size if images else None,
            **({"reference_dimensions": dimensions(images)} if ref_size is None and images else {}),
            **details, **memory, **vae_metrics, **self.metrics, **(plan.metrics() if plan else {}),
        )
        return True


def draw(pipe, prompt, images, mask, size, reference, seed, index, steps, cfg, strength, turbo, blend_source=None):
    width, height = size
    device = pipe._execution_device
    generator = torch.Generator(device="cpu").manual_seed(seed)
    skip = max(1, int(steps * (1 - strength))) if strength < 1 else 0
    sigmas = (SIGMAS if turbo else np.linspace(1.0, 1 / steps, steps).tolist())[skip:]
    latents = grid = None
    if mask is not None or skip:
        # Match the editor's first-reference trajectory on the output grid. The
        # conditioning images still use their own independent reference budget.
        source = (blend_source or images[0]).resize(size, Image.Resampling.LANCZOS)
        pixels = pipe.image_processor.preprocess(source, width=width, height=height)
        encoded = pipe._encode_vae_image(pixels.unsqueeze(2).to(device, VAE_DTYPE), generator).to(DTYPE)
        if next(pipe.vae.parameters()).is_cuda:
            pipe.vae.to("cpu")
            torch.cuda.empty_cache()
        original = pipe._pack_latents(encoded, 1, encoded.shape[1], *encoded.shape[-2:])
        noise, _ = pipe.prepare_latents(None, 1, original.shape[-1], height, width, DTYPE, device, generator)
        config = pipe.scheduler.config
        mu = calculate_shift(noise.shape[1], config.base_image_seq_len, config.max_image_seq_len,
                             config.base_shift, config.max_shift)
        pipe.scheduler.set_timesteps(sigmas=sigmas, mu=mu)
        latents = torch.lerp(original, noise, pipe.scheduler.sigmas[0].item()) if skip else noise
        if mask is not None:
            mask = mask.resize(size, Image.Resampling.BILINEAR)
            small = mask.resize((encoded.shape[-1], encoded.shape[-2]), Image.Resampling.BOX)
            grid = torch.tensor(np.asarray(small), device=device, dtype=DTYPE).reshape(1, -1, 1) / 255

    def after_step(model, step, timestep, values):
        current = values["latents"]
        if not torch.isfinite(current).all().item():
            raise ValueError("Non-finite image latents")
        if grid is not None:
            noised = torch.lerp(original, noise, model.scheduler.sigmas[step + 1].item())
            values["latents"] = torch.lerp(noised, current, grid)
        emit("step", step=step + 1, steps=len(sigmas), index=index, peak_bytes=torch.cuda.max_memory_allocated())
        if step + 1 == len(sigmas):
            if pipe._groups:
                pipe._groups.release()
            emit("decoding", index=index)
        return values

    emit("step", step=0, steps=len(sigmas), index=index)
    grids = torch_originals(pipeline_qwenimage21, images) if reference is None else nullcontext()
    with grids:
        output = pipe(
            prompt=prompt, image=images or None, width=width, height=height, output_resolution=reference or 1024,
            generator=generator, latents=latents, sigmas=sigmas, num_inference_steps=len(sigmas),
            true_cfg_scale=cfg, negative_prompt=" " if cfg > 1 else None, use_kv_cache=True,
            callback_on_step_end=after_step,
        ).images[0].convert("RGBA")
    return Image.composite(output, source, mask) if mask is not None else output


if __name__ == "__main__":
    torch.set_num_threads(6)
    device = check()
    if sys.argv[1:] == ["--check"]:
        emit("gpu_ok", **device)
        sys.exit(0)
    (ROOT / "data").mkdir(exist_ok=True)
    lease = FileLock(ROOT / "data" / "gpu.lock", timeout=0)
    engine = Engine()
    for line in sys.stdin:
        try:
            if not lease.is_locked:
                lease.acquire()
            if not engine.process(json.loads(line)):
                break
        except Timeout:
            emit("error", reason="gpu_busy", loading=False)
            break
        except Exception as exc:
            traceback.print_exc(file=sys.stderr)
            reason = ("padding_too_small" if isinstance(exc, PaddingTooSmall) else
                      "upscale_failed" if isinstance(exc, UpscaleError) else
                      str(exc)[:512])
            emit("error", reason=reason, loading=engine.model is None)
            break
