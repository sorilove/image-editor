"""One isolated Qwen 2.1 LoRA run per process. JSON progress on stdout."""

import gc
import hashlib
import io
from dataclasses import replace
import json
import math
import os
import shutil
import sys
import tempfile
import time
import traceback
from pathlib import Path
from zipfile import ZipFile

from lora_io import ROOT, MIB, digest, environment, training_config, targets, verify_checkpoint

started = time.monotonic()


def emit(event, **fields):
    print(
        json.dumps(
            dict(event=event, elapsed=round(time.monotonic() - started, 3), **fields), allow_nan=False
        ),
        file=events,
        flush=True,
    )


def cancelled():
    return Path("cancel").is_file()


def check_space():
    if shutil.disk_usage(".").free < 2 * 1024**3 + 1200 * MIB:
        raise OSError("disk_full")


def check_update(loss, norm):
    if not math.isfinite(loss) or not math.isfinite(norm):
        raise ValueError("nonfinite")


def check_data(req):
    folder = Path(req["images"])
    actual = {p.name: digest(p) for p in folder.iterdir() if p.is_file()}
    if actual != req["files"] or len(actual) != 2 * req["count"]:
        raise ValueError("dataset_changed")
    if req.get("resume") and digest(req["resume"]) != req["checkpoint_sha256"]:
        raise ValueError("invalid_checkpoint")


def publish(source, step, config, simulated=False):
    dest = Path("checkpoints") / f"{step:07d}_checkpoint.zip"
    dest.parent.mkdir(exist_ok=True)
    if simulated:
        with ZipFile(source) as z:
            sha = hashlib.sha256(z.read("preview.json")).hexdigest()
        changed = 0
    else:
        temp = Path("checking.safetensors")
        try:
            changed = verify_checkpoint(source, step, config, temp)
            sha = digest(temp)
        finally:
            temp.unlink(missing_ok=True)
    stamp = dict(
        step=step,
        bytes=source.stat().st_size,
        sha256=digest(source),
        adapter_sha256=sha,
        changed_layers=changed,
    )
    source.replace(dest)
    emit("checkpoint", checkpoint=stamp, step=step)


def simulate(req):
    total = req["count"] * req["epochs"]
    for step in range(req.get("start", 0) + 1, total + 1):
        time.sleep(0.12)
        emit("step", step=step, steps=total, updated=step)
        if step % req["frequency"] == 0 or step == total or cancelled():
            source = Path("preview.part")
            with ZipFile(source, "w") as archive:
                archive.writestr("preview.json", json.dumps(dict(simulated=True, step=step)))
            publish(source, step, None, True)
        if cancelled():
            return
    emit("done", step=total, simulated=True)


def restore_layers(mx, spec, transformer):
    # Read from memory so deferred MLX loads cannot hold temporary files open on Windows.
    # Match the initial row-major matrices after splitting MFLUX's fused gate and projection.
    from mflux.models.common.training.lora.path_util import get_at_path
    from mflux.models.qwen21.training_adapter.qwen21_comfy_lora import Qwen21ComfyLoRA as Layout

    with ZipFile(spec.checkpoint_path) as archive:
        data = io.BytesIO(archive.read(spec.lora_layers.state_path))
    weights, meta = mx.load(data, format="safetensors", return_metadata=True)
    ranks = json.loads(meta[Layout.RANKS_KEY])
    scales = json.loads(meta[Layout.SCALES_KEY])
    split = Layout.split(weights, ranks, scales)
    for name in targets():
        layer = get_at_path(transformer, name)
        if ranks[name] != layer.lora_A.shape[1] or scales[name] != layer.scale:
            raise ValueError("invalid_checkpoint")
        layer.lora_A = mx.contiguous(split[f"transformer.{name}.lora_A.weight"].T)
        layer.lora_B = mx.contiguous(split[f"transformer.{name}.lora_B.weight"].T)
    mx.eval(
        [(get_at_path(transformer, name).lora_A, get_at_path(transformer, name).lora_B) for name in targets()]
    )


def train(req):
    from engine import mx, ModelConfig
    from mlx import nn
    from mlx.optimizers import clip_grad_norm
    from mlx.utils import tree_flatten
    from mflux.models.common.training.dataset.batch import DataItem
    from mflux.models.common.training.dataset.dataset import Dataset
    from mflux.models.common.training.dataset.iterator import Iterator
    from mflux.models.common.training.lora.target_injector import inject_lora_targets
    from mflux.models.common.training.optimization.optimizer import Optimizer
    from mflux.models.common.training.state.training_spec import TrainingSpec
    from mflux.models.common.training.state.training_state import TrainingState
    from mflux.models.common.training.statistics.statistics import Statistics
    from mflux.models.common.training.trainer import TrainingTrainer
    from mflux.models.qwen21.training_adapter.qwen21_training_adapter import Qwen21TrainingAdapter

    if req.get("calibrated"):
        receipt = json.loads((ROOT / ".runtime" / f"training-{sys.platform}.json").read_text("utf8"))
        if not receipt.get("passed") or any(receipt.get(k) != v for k, v in environment().items()):
            raise ValueError("training_changed")
    config = training_config(req)
    Path("config.json").write_text(json.dumps(config, indent=2), encoding="utf-8")
    resume = req.get("resume")
    if resume:
        temp = Path("restoring.safetensors")
        try:
            verify_checkpoint(resume, req["start"], config, temp)
        finally:
            temp.unlink(missing_ok=True)
    spec = TrainingSpec.resolve(None if resume else "config.json", resume)
    n = req["resolution"]
    if spec.is_edit or len(spec.data) != req["count"] or spec.monitoring:
        raise ValueError("dataset_changed")

    mx.set_cache_limit(int(config["cache_limit_gb"] * 1e9))
    mx.random.seed(spec.seed)
    mx.reset_peak_memory()
    emit("loading", device=str(mx.default_device()))
    from mlx_components import shared_components
    with shared_components():
        adapter = Qwen21TrainingAdapter(
            model_config=ModelConfig.qwen_image_21(), quantize=None, model_path=spec.model_path
        )
    model = adapter.model()
    if model.bits != 8:
        raise ValueError("expected_q8")
    inject_lora_targets(adapter.transformer(), spec.lora_layers.targets)
    if resume:
        restore_layers(mx, spec, adapter.transformer())
    items = []
    for i, data in enumerate(spec.data):
        if cancelled():
            return
        emit("encoding", index=i, count=len(spec.data), peak_bytes=mx.get_peak_memory())
        latent, cond = adapter.encode_data(
            data_id=i, image_path=data.image, prompt=data.prompt, width=n, height=n
        )
        items.append(DataItem(i, data.prompt, data.image, latent, cond, n, n))
        mx.clear_cache()
    adapter.release_text_encoder(spec)
    adapter.freeze_base()
    model.vae = None
    gc.collect()
    mx.clear_cache()
    TrainingTrainer._unfreeze_lora_layers(adapter.transformer())
    adapter.set_gradient_checkpointing(True)
    names = {name for name, _ in tree_flatten(model.trainable_parameters())}
    expected = {f"transformer.{t}.lora_{suffix}" for t in targets() for suffix in ("A", "B")}
    if names != expected:
        raise ValueError(f"invalid_trainables {len(names)} {list(names ^ expected)[:3]}")
    iterator = Iterator.from_spec(spec, Dataset(items))
    opt = Optimizer.from_spec(replace(spec, optimizer=replace(spec.optimizer, state_path=None)))
    if resume:
        from mlx.utils import tree_unflatten

        with ZipFile(resume) as archive:
            saved = io.BytesIO(archive.read(spec.optimizer.state_path))
        opt.optimizer.state = tree_unflatten(list(mx.load(saved, format="safetensors").items()))
        del saved
    state = TrainingState(iterator, opt, Statistics.from_spec(spec))
    total = iterator.total_number_of_steps()
    if iterator.num_iterations != req.get("start", 0) or total != req["count"] * req["epochs"]:
        raise ValueError("invalid_checkpoint")
    base = adapter.create_config(spec, width=n, height=n)
    _ = base.scheduler
    value_grad = nn.value_and_grad(
        model, lambda batch: TrainingTrainer.compute_loss(adapter, spec, base, batch)
    )
    emit("training", step=iterator.num_iterations, steps=total, peak_bytes=mx.get_peak_memory())
    last_saved = iterator.num_iterations
    while iterator.num_iterations < total:
        if cancelled():
            break
        tick = time.monotonic()
        batch = next(iterator)
        step = iterator.num_iterations
        loss, grads = value_grad(batch)
        TrainingTrainer._evaluate_backward_in_block_order(loss, grads)
        grads, norm = clip_grad_norm(grads, spec.optimizer.max_grad_norm)
        loss_value, norm_value = float(loss), float(norm)
        check_update(loss_value, norm_value)
        opt.optimizer.update(model, grads)
        mx.eval(model.trainable_parameters(), opt.optimizer.state)
        del grads, loss, norm
        state.statistics.append_values(step=step, loss=loss_value)
        emit(
            "step",
            step=step,
            steps=total,
            loss=loss_value,
            grad_norm=norm_value,
            updated=step,
            sample=batch.data[0].data_id,
            peak_bytes=mx.get_peak_memory(),
            seconds=round(time.monotonic() - tick, 3),
        )
        if state.should_save(spec) or step == total or cancelled():
            check_space()
            emit("saving", step=step, steps=total)
            state.save(adapter, spec)
            source = Path(spec.checkpoint.output_path) / "checkpoints" / f"{step:07d}_checkpoint.zip"
            publish(source, step, config)
            last_saved = step
    if last_saved == total:
        emit("done", step=total, simulated=False, peak_bytes=mx.get_peak_memory())


def main():
    req = json.loads(sys.stdin.readline())
    os.chdir(req["directory"])
    tempfile.tempdir = os.getcwd()
    check_data(req)
    if req["simulated"]:
        simulate(req)
    else:
        from filelock import FileLock, Timeout

        (ROOT / "data").mkdir(exist_ok=True)

        try:
            with FileLock(ROOT / "data/gpu.lock", timeout=req.get("lock_timeout", 0)):
                check_space()
                if not cancelled():
                    train(req)
        except Timeout:
            raise RuntimeError("gpu_busy") from None
    if cancelled():
        emit("cancelled")


if __name__ == "__main__":
    events = os.fdopen(os.dup(1), "w", encoding="utf-8")
    os.dup2(2, 1)
    try:
        main()
    except Exception as exc:
        traceback.print_exc()
        message = str(exc)
        if isinstance(exc, MemoryError) or any(
            tag in message.lower()
            for tag in ("out of memory", "outofmemory", "memory allocation", "critical_pressure")
        ):
            message = "gpu_memory"
        if isinstance(exc, OSError) and (exc.errno == 28 or getattr(exc, "winerror", None) == 112):
            message = "disk_full"
        emit("error", reason=message[:180])
        sys.exit(1)
