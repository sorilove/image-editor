"""Single local GPU. One JSON command per line on stdin, events on the original stdout."""

import atexit
import gc
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import traceback
from pathlib import Path

from filelock import FileLock, Timeout

ROOT = Path(__file__).resolve().parents[1]
MODELS = ROOT / "models"
CACHE = ROOT / ".cache"
if sys.platform == "win32":
    # cuDNN loads optional engines by DLL name after the first convolution.
    # Use the selected interpreter's packages even without conda activate.
    nvidia = Path(sys.prefix) / "Lib/site-packages/nvidia"
    bins = [nvidia / "cudnn/bin", nvidia / "cu13/bin/x86_64"]
    dll_handles = [os.add_dll_directory(str(path)) for path in bins if path.is_dir()]
    os.environ["PATH"] = os.pathsep.join([*(str(path) for path in bins), os.environ["PATH"]])
os.environ.update(
    HF_HOME=str(CACHE / "hf"),
    XDG_CACHE_HOME=str(CACHE),
    HF_HUB_OFFLINE="1",
    HF_HUB_DISABLE_TELEMETRY="1",
    TRANSFORMERS_OFFLINE="1",
    MPLCONFIGDIR=str(CACHE / "matplotlib"),
    TOKENIZERS_PARALLELISM="false",
    TQDM_DISABLE="1",
    DO_NOT_TRACK="1",
)
for key in list(os.environ):
    if key.startswith("MFLUX_"):
        os.environ.pop(key)


def offline(event, args):
    if event in {
        "socket.connect",
        "socket.getaddrinfo",
        "socket.gethostbyname",
        "socket.sendto",
    }:
        raise PermissionError("Offline worker")


sys.addaudithook(offline)
output = os.fdopen(os.dup(1), "w")
os.dup2(2, 1)


def emit(event, **kw):
    print(
        json.dumps(dict(event=event, **kw), ensure_ascii=False, allow_nan=False),
        file=output,
        flush=True,
    )


def swap_mb():
    if sys.platform != "darwin":
        return None
    info = subprocess.check_output(
        ["/usr/sbin/sysctl", "-n", "vm.swapusage"], text=True
    )
    found = re.search(r"used\s*=\s*([0-9.]+)M", info)
    return float(found.group(1)) if found else None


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
from mflux.models.common.lora.layer.linear_lora_layer import LoRALinear
from mflux.models.qwen21.variants.edit.qwen_image_21_edit import QwenImage21Edit
from PIL import Image, ImageOps
from rewriter import EnhancementError, Rewriter

LOCK = json.loads((ROOT / "models.lock.json").read_text())
ADAPTER = "loras/omni-v0.1"
vram = mx.device_info(mx.gpu).get("total_memory", 0) if sys.platform != "darwin" else 0
compact = 0 < vram <= 24 * 1024**3
mx.set_cache_limit((512 if compact else 2048) * 1024**2)


class Progress:
    index = 0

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


class Engine:
    profile = model = precision = None
    progress = Progress()

    def load(self, profile, precision="float16"):
        if self.profile == profile and self.precision == precision:
            return 0
        start = time.monotonic()
        emit("loading", profile=profile)
        self.profile = self.model = None
        gc.collect()
        mx.clear_cache()
        turbo = profile == "turbo"
        group = "turbo-q8" if turbo else "base-q8"
        opts = {}
        if profile == "omni":
            entry = next(
                i for i in LOCK[ADAPTER]["files"] if i["path"].endswith(".safetensors")
            )
            path = MODELS / ADAPTER / entry["path"]
            with path.open("rb") as stream:
                if hashlib.file_digest(stream, "sha256").hexdigest() != entry["sha256"]:
                    raise ValueError("Omni checksum mismatch")
            if entry["sha256"] not in (MODELS / ADAPTER / "SHA256SUMS").read_text():
                raise ValueError("Omni publisher checksum mismatch")
            opts = dict(lora_paths=[str(path)], lora_scales=[1.0], bake_lora=False)
        config = (
            ModelConfig.qwen_image_21_turbo() if turbo else ModelConfig.qwen_image_21()
        )
        model = QwenImage21Edit(
            model_path=str(MODELS / group),
            model_config=config,
            compute_precision=mx.float16 if precision == "float16" else None,
            **opts,
        )
        if model.bits != 8:
            raise ValueError(f"Expected prequantized Q8, got {model.bits}")
        layers = [
            name
            for name, layer in model.transformer.named_modules()
            if isinstance(layer, LoRALinear)
        ]
        if len(layers) != (224 if profile == "omni" else 0):
            raise ValueError(f"LoRA layer mismatch ({len(layers)})")
        self.layers = len(layers)
        self.profile = profile
        self.precision = precision
        self.model = model
        self.rewriter = Rewriter()
        model.callbacks.register(self.progress)
        return round(time.monotonic() - start, 3)

    def run(self, req):
        profile = req["profile"]
        if profile not in ("turbo", "omni", "base"):
            raise ValueError("Unknown profile")
        before = swap_mb()
        mx.reset_peak_memory()
        load_s = self.load(profile, req.get("compute_precision", "float16"))
        turbo = profile == "turbo"
        model = self.model
        steps, cfg = (8, 1.0) if turbo else (35, 5.0)
        paths = req.get("reference_paths", [])
        ref_size = req.get("reference_size", 512 if compact or len(paths) > 1 else 1024)
        if compact and paths:
            mx.clear_cache()
        emit("ready", load_s=load_s, lora_layers=self.layers)
        prompt = req["prompt"]
        details = {}
        start = time.monotonic()
        if req.get("prompt_mode") == "enhance" or req["mode"] == "enhance":
            emit("enhancing")
            try:
                enhancement = self.rewriter.rewrite(model, req, paths)
            except Exception as exc:
                raise EnhancementError("enhancement_failed") from exc
            prompt = enhancement["prompt"]
            details["enhancement"] = enhancement
            if req["mode"] == "enhance":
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
            seed = req["seed"] + i
            emit("encoding", index=i)
            mask = req.get("mask_path")
            w, h = req["width"], req["height"]
            image = model.generate_image(
                prompt=prompt,
                seed=seed,
                width=w,
                height=h,
                num_inference_steps=steps,
                guidance=cfg,
                negative_prompt=None if turbo else " ",
                image_paths=paths,
                output_resolution=ref_size,
                use_kv_cache=True,
                mask_image=mask,
                strength=req.get("strength", 1.0),
                enhance_prompt=False,
                verify=False,
            ).image.convert("RGBA")
            if image.size != (w, h):
                raise ValueError(f"Unexpected image size {image.size}")
            if mask:
                # Lock exactly-black pixels even if a floating point conversion rounds down.
                original = (
                    ImageOps.exif_transpose(Image.open(paths[0]))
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
            alpha = image.getchannel("A")
            low, high = alpha.getextrema()
            clear = sum(alpha.histogram()[:16])
            temp = Path(name + ".part")
            image.save(temp, format="PNG", compress_level=4)
            temp.replace(name)
            results.append(
                dict(
                    seed=seed,
                    seconds=round(time.monotonic() - tick, 3),
                    alpha_min=low,
                    alpha_max=high,
                    clear_pixels=clear,
                    warning=(
                        "opaque"
                        if low == 255
                        else "almost_opaque"
                        if clear == 0
                        else None
                    )
                    if req.get("transparent")
                    else None,
                )
            )
        after = swap_mb()
        emit(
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
            swap_before_mb=before,
            swap_after_mb=after,
            reference_size=ref_size if paths else None,
            lora_layers=self.layers,
            lora_scale=1 if profile == "omni" else None,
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
        emit("gpu_ok", backend="metal" if sys.platform == "darwin" else "cuda")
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
        except Exception as exc:
            traceback.print_exc(file=sys.stderr)
            emit("error", reason=str(exc)[:512], loading=engine.model is None)
            break
