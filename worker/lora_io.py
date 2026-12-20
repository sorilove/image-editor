"""Atelier-owned training artifacts. Paths come from the server, never the HTTP client."""

import hashlib
import json
import math
import os
import subprocess
import sys
from importlib import metadata
import shutil
from pathlib import Path
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
RECIPE = ROOT / "docs/lora-qwen21.json"
MIB = 1024**2


def digest(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def environment():
    # A successful calibration is local to this installation and GPU family.
    mflux = json.loads(metadata.distribution("mflux").read_text("direct_url.json"))
    cmd = (
        ["/usr/sbin/sysctl", "-n", "machdep.cpu.brand_string"]
        if sys.platform == "darwin"
        else ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"]
    )
    gpu = subprocess.check_output(cmd, text=True, timeout=10).strip()
    return dict(
        python=sys.executable,
        platform=sys.platform,
        gpu=gpu,
        visible=os.getenv("CUDA_VISIBLE_DEVICES") if sys.platform == "linux" else None,
        engine="mflux@" + mflux["vcs_info"]["commit_id"],
        mlx=metadata.version("mlx"),
        recipe=digest(RECIPE),
        dependencies=digest(ROOT / "uv.lock"),
        revision=json.loads((ROOT / "models.lock.json").read_text("utf8"))["base-q8"]["revision"],
    )


def training_config(req):
    config = json.loads(RECIPE.read_text("utf-8"))
    config.update(
        data=str(Path(req["images"]).resolve()),
        model_path=str(ROOT / "models/base-q8"),
        max_resolution=req["resolution"],
        cache_limit_gb=0.5,
        seed=req["seed"],
    )
    config["training_loop"]["num_epochs"] = req["epochs"]
    config["checkpoint"] = dict(output_path="staging", save_frequency=req["frequency"])
    return config


def targets():
    for block in range(32):
        for layer in (
            "attn.to_q",
            "attn.to_k",
            "attn.to_v",
            "attn.to_out.0",
            "img_mlp.gate_layer",
            "img_mlp.proj",
            "img_mlp.out",
        ):
            yield f"transformer_blocks.{block}.{layer}"


def check_adapter(path):
    import numpy as np
    from safetensors import safe_open

    shapes = {}
    for name in targets():
        if name.endswith("img_mlp.proj"):
            continue
        name = name.replace("gate_layer", "gate_up")
        rank = 32 if name.endswith("gate_up") else 16
        key = "diffusion_model." + name
        shapes[key + ".lora_A.weight"] = (rank, 12288 if name.endswith("img_mlp.out") else 4096)
        shapes[key + ".lora_B.weight"] = (24576 if rank == 32 else 4096, rank)
    changed = 0
    with safe_open(str(path), framework="numpy") as weights:
        meta = weights.metadata() or {}
        if (
            meta.get("model") != "qwen-image-2.1"
            or set(weights.keys()) != shapes.keys()
            or json.loads(meta.get("mflux_lora_ranks", "{}")) != dict.fromkeys(targets(), 16)
            or json.loads(meta.get("mflux_lora_scales", "{}")) != dict.fromkeys(targets(), 1.0)
        ):
            raise ValueError("invalid_adapter")
        for key, shape in shapes.items():
            value = weights.get_tensor(key)
            if value.shape != shape or value.dtype != np.float32 or not np.isfinite(value).all():
                raise ValueError("invalid_adapter")
            if key.endswith("lora_B.weight"):
                for part in np.split(value, 2 if shape[1] == 32 else 1):
                    changed += int(np.any(part))
    if not changed:
        raise ValueError("empty_adapter")
    return changed


def zip_names(step):
    prefix = f"{step:07d}_"
    return dict(
        config=prefix + "config.json",
        iterator=prefix + "iterator.json",
        loss=prefix + "loss.json",
        optimizer=prefix + "optimizer.safetensors",
        lora_adapter=prefix + "adapter.safetensors",
    )


def check_optimizer(path, step):
    import numpy as np
    from safetensors import safe_open

    expected = {"learning_rate": (), "step": ()}
    for name in targets():
        rows = 12288 if name.endswith("img_mlp.out") else 4096
        cols = 12288 if name.endswith(("gate_layer", "img_mlp.proj")) else 4096
        for factor, shape in (("A", (rows, 16)), ("B", (16, cols))):
            for moment in ("m", "v"):
                expected[f"transformer.{name}.lora_{factor}.{moment}"] = shape
    with safe_open(str(path), framework="numpy") as state:
        if set(state.keys()) != expected.keys() or state.get_tensor("step").item() != step:
            raise ValueError("invalid_checkpoint")
        for name, shape in expected.items():
            param = state.get_tensor(name)
            dtype = np.uint64 if name == "step" else np.float32
            if param.shape != shape or param.dtype != dtype or not np.isfinite(param).all():
                raise ValueError("invalid_checkpoint")


def verify_checkpoint(path, step, config, dest):
    names = zip_names(step)
    with ZipFile(path) as archive:
        entries = archive.infolist()
        if (
            len(entries) != 7
            or {e.filename for e in entries} != {"run.json", "checkpoint.json", *names.values()}
            or sum(e.file_size for e in entries) > 600 * MIB
            or any(e.file_size > 4 * MIB for e in entries if e.filename.endswith(".json"))
        ):
            raise ValueError("invalid_checkpoint")
        if (
            json.loads(archive.read("checkpoint.json"))["files"] != names
            or json.loads(archive.read(names["config"])) != config
            or json.loads(archive.read("run.json"))["data_root"] != config["data"]
            or json.loads(archive.read(names["iterator"]))["num_iterations"] != step
            or archive.getinfo(names["optimizer"]).file_size < 320 * MIB
        ):
            raise ValueError("invalid_checkpoint")
        # Reading each entry to EOF also checks the ZIP CRCs.
        losses = json.loads(archive.read(names["loss"]))["step_loss"]
        if len(losses) != step or any(
            item["step"] != i or not math.isfinite(item["loss"]) for i, item in enumerate(losses, 1)
        ):
            raise ValueError("invalid_checkpoint")
        optimization = dest.with_suffix(".optimizer")
        try:
            with archive.open(names["optimizer"]) as src, optimization.open("xb") as dst:
                shutil.copyfileobj(src, dst, length=MIB)
            check_optimizer(optimization, step)
        finally:
            optimization.unlink(missing_ok=True)
        with archive.open(names["lora_adapter"]) as src, dest.open("xb") as dst:
            shutil.copyfileobj(src, dst, length=MIB)
    return check_adapter(dest)


def extract_adapter(src, dest, step, simulated):
    if simulated:
        with ZipFile(src) as z:
            dest.write_bytes(z.read("preview.json"))
    else:
        with ZipFile(src) as z, z.open(zip_names(step)["lora_adapter"]) as stream, dest.open("xb") as out:
            shutil.copyfileobj(stream, out, length=MIB)
        check_adapter(dest)
    return digest(dest)
