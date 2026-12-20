"""Single local GPU. One JSON command per line on stdin, events on the original stdout."""

import atexit
from contextlib import nullcontext
from copy import copy
import gc
import json
import os
import re
import subprocess
import sys
import time
import traceback
from pathlib import Path

from filelock import FileLock, Timeout

from image_worker import ROOT, MODELS, OMNI, ADAPTER, ACCELERATORS, emit, save_png

if sys.platform == "win32":
    # cuDNN loads optional engines by DLL name after the first convolution.
    # Use the selected interpreter's packages even without conda activate.
    nvidia = Path(sys.prefix) / "Lib/site-packages/nvidia"
    bins = [nvidia / "cudnn/bin", nvidia / "cu13/bin/x86_64"]
    dll_handles = [os.add_dll_directory(str(path)) for path in bins if path.is_dir()]
    os.environ["PATH"] = os.pathsep.join([*(str(path) for path in bins), os.environ["PATH"]])


def swap_mb():
    if sys.platform != "darwin":
        return None
    info = subprocess.check_output(
        ["/usr/sbin/sysctl", "-n", "vm.swapusage"], text=True
    )
    found = re.search(r"used\s*=\s*([0-9.]+)M", info)
    return float(found.group(1)) if found else None


# Different edit grids and mask passes churn the default 128 convolution plans.
# MLX reads this setting when initializing CUDA, before the first convolution.
if sys.platform != "darwin":
    os.environ.setdefault("MLX_CUDA_CONV_CACHE_SIZE", "1024")

import mlx.core as mx

if not mx.is_available(mx.gpu):
    raise RuntimeError(
        "MLX GPU를 찾지 못했습니다. 드라이버를 확인하거나 npm run dev를 사용하세요."
    )
mx.set_default_device(mx.gpu)
if sys.platform == "win32":
    # Release CUDA streams before Windows unloads the MLX runtime.
    atexit.register(mx.clear_streams)

from mflux.models.common.config import ModelConfig
from mflux.models.common.lora.layer.fused_linear_lora_layer import FusedLoRALinear
from mflux.models.common.lora.layer.linear_lora_layer import LoRALinear
from mflux.models.qwen21.variants.edit.qwen_image_21_edit import QwenImage21Edit
from mflux.models.qwen21.variants.edit import qwen_image_21_edit
from PIL import Image, ImageOps
from image_progress import decode_progress
from edit_size import EditPlan, PaddingTooSmall, UpscaleError, read, reference_budget
from native_reference import dimensions, mlx_originals, prepare_originals
from ram_offload import OffloadError, RamOffload
from rewriter import Rewriter
from mlx_components import shared_components
from prompt_shared import enhance
from lora_io import digest, targets
from lora_prompt import with_trigger
from profiles import OMNI_PROFILES, OMNI_TURBO, STEPS

vram = mx.device_info(mx.gpu).get("total_memory", 0) if sys.platform != "darwin" else 0
compact = 0 < vram <= 24 * 1024**3
mx.set_cache_limit((512 if compact else 2048) * 1024**2)


def free_gpu_mib():
    if sys.platform == "darwin":
        return None
    try:
        return int(subprocess.check_output(
            ["nvidia-smi", "--id=0", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
            timeout=3, stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        ).strip())
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


class Progress:
    index = 0
    offload = None

    def switch(self, phase):
        if self.offload is not None:
            emit("offloading", phase=phase, index=self.index)
            self.offload.switch(phase)

    def call_before_loop(self, config, **kwargs):
        self.switch("draw")
        emit(
            "step",
            step=0,
            steps=int(config.num_inference_steps - config.init_time_step),
            index=self.index,
        )

    def call_after_loop(self, **kwargs):
        self.switch("decode")
        emit("decoding", index=self.index)

    def call_in_loop(self, t, config, **kwargs):
        # Avoid continuing a very large job if macOS reports critical pressure.
        if sys.platform == "darwin" and (
            subprocess.check_output(
                ["/usr/sbin/sysctl", "-n", "kern.memorystatus_vm_pressure_level"]
            ).strip()
            == b"4"
        ):
            raise MemoryError("critical_pressure")
        emit(
            "step",
            step=int(t + 1 - config.init_time_step),
            steps=int(config.num_inference_steps - config.init_time_step),
            index=self.index,
            peak_bytes=mx.get_peak_memory(),
        )


def adapter_groups(model, paths, scales, personal_layers):
    """Both Omni files cover every target. Only the last (personal) file may be sparse."""
    if model.lora_paths != paths or model.lora_scales != scales:
        raise ValueError("Unexpected LoRA files or scales")
    modules = dict(model.transformer.named_modules())
    groups = []
    fixed = len(paths) - int(bool(personal_layers))
    expected = set(targets())
    for name in expected:
        layer = modules.get(name)
        group = layer.loras if isinstance(layer, FusedLoRALinear) else (
            [layer] if isinstance(layer, LoRALinear) else []
        )
        if (not fixed <= len(group) <= len(paths)
                or not all(isinstance(item, LoRALinear) for item in group)
                or [item.scale for item in group] != scales[:len(group)]):
            raise ValueError("LoRA layer count or scale mismatch")
        if group:
            groups.append(group)
    total = fixed * len(expected) + personal_layers
    if sum(map(len, groups)) != total or sum(
        isinstance(layer, LoRALinear) for layer in modules.values()
    ) != total:
        raise ValueError("Incomplete or unexpected LoRA targets")
    return groups


class Engine:
    profile = model = precision = personal = groups = text_model = None

    def __init__(self):
        self.progress = Progress()

    def load(self, profile, precision="float16", personal=None, omni_scale=1.0, personal_layers=224,
             text_model="q8"):
        paths, scales = [], []
        fixed = []
        if profile in OMNI_PROFILES:
            if not 0 < omni_scale <= 1:
                raise ValueError("Invalid Omni scale")
            fixed.append((ADAPTER, OMNI, omni_scale))
        if profile in OMNI_TURBO:
            group = "loras/" + profile
            fixed.append((group, ACCELERATORS[group]["files"][0], 1.0))
        for group, file, factor in fixed:
            paths.append(str(MODELS / group / file["path"]))
            scales.append(factor)
        if personal:
            _, path, sha, scale = personal
            if profile not in STEPS or not 0 < scale <= 1 or not 1 <= personal_layers <= 224:
                raise ValueError("LoRA profile mismatch")
            if digest(path) != sha:
                raise ValueError("lora_corrupt")
            paths.append(str(path))
            scales.append(scale)
        identity = personal[:3] if personal else None
        if (self.profile == profile and self.precision == precision and self.personal == identity
                and self.text_model == text_model):
            # The worker is serial. MFLUX clears compiled projections after each image.
            # Adjust existing factors without reloading the base or accumulating deltas.
            if self.model.lora_scales != scales:
                for group in self.groups:
                    for layer, scale in zip(group, scales[:len(group)], strict=True):
                        layer.scale = scale
                self.model.lora_scales = scales
            return 0
        start = time.monotonic()
        emit("loading", profile=profile)
        self.progress.offload = None
        self.profile = self.model = self.personal = self.rewriter = self.groups = None
        gc.collect()
        mx.clear_cache()
        turbo = profile == "turbo"
        group = "turbo-q8" if turbo else "base-q8"
        if fixed:
            sums = (MODELS / ADAPTER / "SHA256SUMS").read_text().splitlines()
            for path, (_, file, _) in zip(paths[:len(fixed)], fixed, strict=True):
                if digest(path) != file["sha256"] or not any(
                    line.split() == [file["sha256"], file["path"]] for line in sums
                ):
                    raise ValueError("Omni checksum mismatch")
        config = (
            ModelConfig.qwen_image_21_turbo() if turbo else ModelConfig.qwen_image_21()
        )
        if profile in OMNI_TURBO:
            # Keep the base model's resolution shift. Never mutate the cached 35-step config.
            config = copy(config)
            config.sigma_shift_terminal = None
        with shared_components(text_model):
            model = QwenImage21Edit(
                model_path=str(MODELS / group),
                model_config=config,
                compute_precision=mx.float16 if precision == "float16" else None,
                lora_paths=paths,
                lora_scales=scales,
                bake_lora=False,
            )
        if model.bits != 8:
            raise ValueError(f"Expected prequantized Q8, got {model.bits}")
        projection = model.text_encoder.language_model.layers[0].self_attn.q_proj
        if (text_model == "q8" and getattr(projection, "bits", None) != 8 or
                text_model == "bf16" and projection.weight.dtype != mx.bfloat16):
            raise ValueError("Loaded text encoder differs from the request")
        self.groups = adapter_groups(model, paths, scales, personal_layers if personal else 0)
        self.personal = identity
        self.profile = profile
        self.precision = precision
        self.text_model = text_model
        self.model = model
        self.rewriter = Rewriter()
        model.callbacks.register(self.progress)
        return round(time.monotonic() - start, 3)

    def run(self, req, complete=emit):
        if "composition_step" in req:
            from composition import run_step
            return run_step(req, self.run, emit)
        profile = req["profile"]
        if profile not in STEPS:
            raise ValueError("Unknown profile")
        before = swap_mb()
        memory = {}
        saver = req.get("gpu_memory_saver", False)
        self.progress.index = 0
        if not saver and self.progress.offload is not None:
            # Parked modules must never be reused by a normal request.
            self.profile = None
        optimized = req["mode"] == "edit" and req.get("edit_size", "off") != "off"
        if optimized:
            emit("optimizing")
            gc.collect()
            mx.clear_cache()
            free = free_gpu_mib()
            if self.model is not None and free is not None and free < 512:
                # CUDA allocations can remain resident across a model reload on Windows.
                # No outputs have been started. The queue keeps the same job and seed.
                emit("recycle", free_before_mib=free)
                return
            memory = dict(free_before_mib=req.get("reloaded_from_mib", free),
                          memory_reloaded="reloaded_from_mib" in req)
        mx.reset_peak_memory()
        personal = None
        if req.get("lora_id"):
            personal = (req["lora_id"], req["lora_path"], req["lora_sha256"], req["lora_scale"])
        personal_layers = req.get("personal_layers", 224)
        load_s = self.load(
            profile, req.get("compute_precision", "float16"), personal, req.get("omni_scale", 1.0),
            personal_layers, req.get("text_model", "q8"),
        )
        steps = STEPS[profile]
        turbo = steps < 35
        model = self.model
        if saver:
            if self.progress.offload is None:
                self.progress.offload = RamOffload(model, req.get("available_ram_bytes"), fresh=load_s > 0)
            self.progress.offload.seconds = 0.0
            self.progress.switch("encode")
        cfg = 1.0 if turbo else 5.0
        paths = req.get("reference_paths", [])
        plan = None
        if optimized:
            mx.clear_cache()
            memory["free_loaded_mib"] = free_gpu_mib()
            plan = EditPlan(req, memory["free_loaded_mib"], progress=emit)
        ref_size = reference_budget(req, plan, 512 if compact else 1024)
        blend_source = None
        if ref_size is None:
            model_paths = prepare_originals(paths, plan)
            memory["reference_dimensions"] = dimensions(model_paths)
            if req.get("mask_path") or req.get("strength", 1) < 1:
                blend_source = plan.image if plan else read(paths[0], "RGBA")
        else:
            model_paths = [plan.model_input(ref_size), *paths[1:]] if plan else paths
        if req.get("blend_path"):
            blend_source = read(req["blend_path"], "RGBA")
            if ref_size is not None:
                # MFLUX reuses the first reference for masked edits. The work
                # image can have independent padding, resizing and prior stages.
                model_paths = [read(path, "RGBA") for path in paths]
        if compact and paths:
            mx.clear_cache()
        # Count distinct targets, even when several adapters overlap.
        lora = dict(
            text_model=self.text_model,
            lora_layers=len(self.groups),
            lora_scale=model.lora_scales[-1 if personal else 0] if self.groups else None,
            lora_sha256=personal[2] if personal else None,
        )
        if personal:
            lora.update(personal_layers=personal_layers)
        if profile in OMNI_PROFILES:
            lora.update(omni_scale=model.lora_scales[0], omni_sha256=OMNI["sha256"])
        if profile in OMNI_TURBO:
            lora.update(
                turbo_scale=model.lora_scales[1],
                turbo_sha256=ACCELERATORS["loras/" + profile]["files"][0]["sha256"],
                sigma_shift_terminal=model.model_config.sigma_shift_terminal,
            )
        emit("ready", load_s=load_s, lora_layers=len(self.groups))
        trigger = req.get("lora_trigger", "")
        prompt = with_trigger(req["prompt"], trigger)
        details = memory
        start = time.monotonic()
        if req.get("prompt_mode") == "enhance" or req["mode"] == "enhance":
            if req.get("locate"):
                from mflux.models.qwen21.model.qwen21_text_encoder.grounding import QwenImage21Grounding
                query = req["prompt"].replace("<|", "< |")
                response = model._vision_reply(QwenImage21Grounding.GROUNDING_PROMPT.format(query=query),
                                               [read(paths[0], "RGBA")], 64)
                box = QwenImage21Grounding.parse_bbox(response)
                if not box:
                    raise ValueError("location_missing")
                details["located"] = box
                enhancement = dict(prompt=query, layers=0, id="builtin", cache_hit=False,
                                   seconds=time.monotonic() - start)
            else:
                enhancement = enhance(self.rewriter, model, req, paths, emit)
            prompt = enhancement["prompt"]
            details["enhancement"] = enhancement
            if req["mode"] == "enhance":
                if self.progress.offload:
                    self.progress.switch("idle")
                    details.update(self.progress.offload.metrics())
                emit(
                    "done",
                    **details,
                    applied_prompt=prompt,
                    load_s=load_s,
                    seconds=round(time.monotonic() - start, 3),
                    peak_bytes=mx.get_peak_memory(),
                    swap_before_mb=before,
                    swap_after_mb=swap_mb(),
                    compute_precision=self.precision,
                    applied_engine="mlx",
                    **lora,
                    outputs=[],
                )
                return
        if req.get("transparent"):
            prompt = (
                "This is an RGBA image with transparency. "
                + prompt
                + " The image has alpha channel and the background is transparent."
            )
        results = []
        for i, name in enumerate(req["output_paths"]):
            tick = time.monotonic()
            self.progress.index = i
            if i:
                self.progress.switch("encode")
            seed = req["seed"] + i
            emit("encoding", index=i)
            mask = plan.mask if plan else req.get("mask_path")
            w, h = plan.canvas if plan else (req["width"], req["height"])
            grids = (mlx_originals(qwen_image_21_edit, model_paths, blend_source, native=ref_size is None)
                     if ref_size is None or req.get("blend_path") else nullcontext())
            with grids, decode_progress(model.vae.decoder, i, emit):
                result = model.generate_image(
                    prompt=prompt,
                    seed=seed,
                    width=w,
                    height=h,
                    num_inference_steps=steps,
                    guidance=cfg,
                    negative_prompt=None if turbo else " ",
                    image_paths=model_paths,
                    output_resolution=ref_size or 1024,
                    use_kv_cache=True,
                    mask_image=mask,
                    strength=req.get("strength", 1.0),
                    enhance_prompt=False,
                    verify=False,
                )
            emit("finalizing", index=i)
            image = result.image.convert("RGBA")
            del result
            if image.size != (w, h):
                raise ValueError(f"Unexpected image size {image.size}")
            if plan:
                if plan.restore_ai:
                    mx.clear_cache()
                    emit("restoring", index=i)
                image = plan.finish(image)
                mx.clear_cache()
            elif mask:
                # Lock exactly-black pixels even if a floating point conversion rounds down.
                original = (
                    ImageOps.exif_transpose(Image.open(req.get("blend_path", paths[0])))
                    .convert("RGBA")
                    .resize((w, h), Image.Resampling.LANCZOS)
                )
                matte = (
                    ImageOps.exif_transpose(Image.open(mask))
                    .convert("L")
                    .resize((w, h), Image.Resampling.BILINEAR)
                )
                image.paste(original, (0, 0), matte.point(lambda x: 0 if x else 255))
            emit("saving", index=i)
            results.append(save_png(image, name, seed, tick, req.get("transparent")))
        if plan:
            details.update(plan.metrics())
        if self.progress.offload:
            details.update(self.progress.offload.metrics())
        after = swap_mb()
        complete(
            "done",
            **details,
            applied_prompt=prompt,
            outputs=results,
            steps=steps,
            cfg=cfg,
            negative_prompt=None if turbo else " ",
            load_s=load_s,
            seconds=round(time.monotonic() - start, 3),
            peak_bytes=mx.get_peak_memory(),
            compute_precision=self.precision,
            applied_engine="mlx",
            swap_before_mb=before,
            swap_after_mb=after,
            reference_size=ref_size if paths else None,
            **lora,
        )


if __name__ == "__main__":
    if sys.argv[1:] == ["--check"]:
        # Exercise the actual MLX backend without reading or fetching weights.
        x = mx.ones((32, 32), dtype=mx.float16)
        if (x @ x)[0, 0].item() != 32:
            raise RuntimeError("MLX GPU 계산을 확인할 수 없습니다.")
        pixels = mx.ones((1, 16, 16, 8), dtype=mx.float16)
        kernel = mx.ones((8, 3, 3, 8), dtype=mx.float16)
        if mx.conv2d(pixels, kernel)[0, 0, 0, 0].item() != 72:
            raise RuntimeError("GPU 이미지 계산을 확인할 수 없습니다.")
        info = mx.device_info(mx.gpu) if sys.platform != "darwin" else {}
        emit("gpu_ok", engine="mlx", backend="metal" if sys.platform == "darwin" else "cuda",
             **({"device": info["device_name"]} if info.get("device_name") else {}),
             **({"vram_mib": vram // 2**20} if vram else {}))
        sys.exit(0)
    (ROOT / "data").mkdir(exist_ok=True)
    lease = FileLock(ROOT / "data" / "gpu.lock", timeout=0)
    engine = Engine()
    for line in sys.stdin:
        try:
            if not lease.is_locked:
                lease.acquire()
        except Timeout:
            emit("error", reason="gpu_busy", loading=False)
            break
        try:
            engine.run(json.loads(line))
        except OffloadError as exc:
            traceback.print_exc(file=sys.stderr)
            reason = "insufficient_ram" if str(exc) == "insufficient_ram" else "offload_failed"
            emit("error", reason=reason, loading=False)
            break
        except (PaddingTooSmall, UpscaleError) as exc:
            traceback.print_exc(file=sys.stderr)
            emit("error", reason="padding_too_small" if isinstance(exc, PaddingTooSmall) else "upscale_failed", loading=False)
            break
        except Exception as exc:
            traceback.print_exc(file=sys.stderr)
            emit("error", reason=str(exc)[:512], loading=engine.model is None)
            break
