"""Reproducible local CUDA/Metal checks using the same worker as the queue."""

import argparse
import json
from pathlib import Path
import subprocess
import sys
import time
from zipfile import ZipFile

from PIL import Image, ImageOps

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "worker"))
from lora_io import digest, environment, zip_names, extract_adapter


def tiny():
    from filelock import FileLock

    with FileLock(ROOT / "data/gpu.lock", timeout=600):
        from engine import mx, LoRALinear, emit
        from mlx import nn
        from mlx.utils import tree_flatten

        mx.random.seed(42)
        base = nn.QuantizedLinear(128, 128, bits=8, group_size=64, bias=False)
        layer = LoRALinear.from_linear(base)
        layer.freeze()
        layer.unfreeze(keys=["lora_A", "lora_B"], strict=False)
        fixed = [(k, v) for k, v in tree_flatten(base.parameters())]
        previous = layer.lora_B
        x = mx.random.normal((16, 128)).astype(mx.bfloat16)
        _, grads = nn.value_and_grad(layer, lambda v: layer(v).square().mean())(x)
        dx = mx.grad(lambda v: layer(v).square().mean())(x)
        assert {k for k, _ in tree_flatten(grads)} == {"lora_A", "lora_B"}
        assert mx.isfinite(dx).all().item() and mx.abs(dx).max().item() > 0
        assert mx.isfinite(grads["lora_B"]).all().item() and mx.abs(grads["lora_B"]).max().item() > 0
        from mlx.optimizers import AdamW

        optimizer = AdamW(learning_rate=1e-4)
        optimizer.update(layer, grads)
        mx.eval(layer.trainable_parameters(), optimizer.state)
        assert mx.abs(previous - layer.lora_B).max().item() > 0
        for key, v in fixed:
            assert mx.array_equal(v, dict(tree_flatten(base.parameters()))[key]).item()
        emit("q8_gradient_ok", device=str(mx.default_device()), peak_bytes=mx.get_peak_memory())


def run(folder, **req):
    folder.mkdir()
    req.update(directory=str(folder), simulated=False, lock_timeout=600)
    cmd = [sys.executable, "-u", str(ROOT / "worker/train.py")]
    checkpoints = []
    with subprocess.Popen(
        cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf8"
    ) as p:
        p.stdin.write(json.dumps(req) + "\n")
        p.stdin.close()
        with (folder / "events.jsonl").open("w", encoding="utf8") as log:
            for line in p.stdout:
                print(line, end="", flush=True)
                log.write(line)
                log.flush()
                event = json.loads(line)
                if event["event"] == "checkpoint":
                    checkpoints.append(event["checkpoint"])
        if p.wait() or not checkpoints or event["event"] != "done":
            raise RuntimeError(f"worker failure {p.returncode}")
    return checkpoints


def compare(a, b, folder):
    import numpy as np
    from safetensors import safe_open
    import tempfile

    with tempfile.TemporaryDirectory(dir=folder) as temp:
        paths = []
        for tag, src in zip(("direct", "resumed"), (a, b)):
            with ZipFile(src) as z:
                item = Path(temp) / (tag + ".safetensors")
                item.write_bytes(z.read(zip_names(2)["lora_adapter"]))
                paths.append(str(item))
        peak = 0.0
        with safe_open(paths[0], framework="numpy") as left, safe_open(paths[1], framework="numpy") as right:
            assert left.keys() == right.keys()
            for k in left.keys():
                diff = np.abs(left.get_tensor(k) - right.get_tensor(k))
                peak = max(peak, float(diff.max()))
            stats = dict(tensors=len(left.keys()), max_abs_diff=peak)
            print(stats)
            (folder / "comparison.json").write_text(json.dumps(stats), encoding="utf-8")


def apply_checks(work):
    """Use the production inference process, including its cache and mask compositor."""
    import numpy as np

    source = work / "images/0001.png"
    path = work / "adapter.safetensors"
    path.unlink(missing_ok=True)
    sha = extract_adapter(work / "resumed/checkpoints/0000002_checkpoint.zip", path, 2, False)
    mask = Image.new("L", (512, 512))
    mask.paste(255, (128, 128, 384, 384))
    mask.save(work / "mask.png")
    results = {}
    cmd = [sys.executable, "-u", str(ROOT / "worker/engine.py")]
    with subprocess.Popen(
        cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf8"
    ) as p:
        try:
            for name in ["plain", "applied", "edit", "restored"]:
                active = name in ("applied", "edit")
                target = work / (name + ".png")
                req = dict(
                    mode="generate",
                    profile="base",
                    seed=42,
                    width=512,
                    height=512,
                    prompt="lilyprint, overhead view of a golden koi in a lily pond",
                    output_paths=[str(target)],
                )
                if active:
                    req.update(lora_id="probe", lora_path=str(path), lora_sha256=sha, lora_scale=0.8)
                if name == "edit":
                    req.update(
                        mode="edit",
                        reference_paths=[str(source)],
                        mask_path=str(work / "mask.png"),
                        prompt="lilyprint, replace the middle of this pond with a red water lily",
                    )
                p.stdin.write(json.dumps(req) + "\n")
                p.stdin.flush()
                for line in p.stdout:
                    event = json.loads(line)
                    if event["event"] == "error":
                        raise RuntimeError(event["reason"])
                    if event["event"] == "done":
                        if event["lora_layers"] != (224 if active else 0) or not target.is_file():
                            raise ValueError("LoRA attachment failed")
                        results[name] = {k: event[k] for k in ("lora_layers", "seconds", "peak_bytes")}
                        print(name, results[name], flush=True)
                        break
                else:
                    raise RuntimeError("image worker exited")
        finally:
            p.stdin.close()
    if p.wait():
        raise RuntimeError("image worker failed")

    def pixels(file):
        with Image.open(file) as image:
            return np.array(image.convert("RGBA"))

    plain = pixels(work / "plain.png")
    applied = pixels(work / "applied.png")
    restored = pixels(work / "restored.png")
    edited = np.any(pixels(work / "edit.png") != pixels(source), axis=-1)
    results.update(
        changed_pixels=int(np.any(plain != applied, axis=-1).sum()),
        protected_changes=int(edited[np.array(mask) == 0].sum()),
        edited_pixels=int(edited.sum()),
        restored_changes=int(np.any(plain != restored, axis=-1).sum()),
    )
    (work / "inference.json").write_text(json.dumps(results, indent=2), encoding="utf8")
    if (
        not results["changed_pixels"]
        or results["protected_changes"]
        or not results["edited_pixels"]
        or results["restored_changes"] != 0
    ):
        raise ValueError("LoRA switching or edit failed")
    return results


def verify(work):
    stats = json.loads((work / "comparison.json").read_text("utf8"))
    if stats["tensors"] != 384 or not 0 <= stats["max_abs_diff"] <= 2e-4:
        raise ValueError("resume diverged")

    def steps(name):
        events = [json.loads(s) for s in (work / name / "events.jsonl").read_text("utf8").splitlines()]
        checkpoints = [e["checkpoint"] for e in events if e["event"] == "checkpoint"]
        if not checkpoints or any(c["changed_layers"] != 224 for c in checkpoints):
            raise ValueError("not all LoRA targets updated")
        if events[-1]["event"] != "done" or events[-1]["simulated"]:
            raise ValueError("training did not finish")
        return [e for e in events if e["event"] == "step"]

    a, b = steps("direct"), steps("resumed")
    if (
        [e["updated"] for e in a] != [1, 2]
        or [e["updated"] for e in b] != [2]
        or a[-1]["sample"] != b[-1]["sample"]
        or abs(a[-1]["loss"] - b[-1]["loss"]) > 0.001
    ):
        raise ValueError("training sequence mismatch")
    config = json.loads((work / "direct/config.json").read_text("utf8"))
    if config["max_resolution"] != 512:
        raise ValueError("512px required")
    result = apply_checks(work)
    record = dict(passed=True, **environment(), result=work.name, comparison=stats, inference=result)
    dest = ROOT / ".runtime" / ("training-" + sys.platform + ".json")
    dest.parent.mkdir(exist_ok=True)
    temp = work / "verified.json"
    temp.write_text(json.dumps(record, indent=2), encoding="utf8")
    temp.replace(dest)
    print("LoRA training verified", dest, flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--tiny", action="store_true")
    parser.add_argument("--verify", action="store_true")
    parser.add_argument("--size", type=int, choices=(256, 384, 512), default=256)
    args = parser.parse_args()
    (ROOT / "data").mkdir(exist_ok=True)
    if args.tiny:
        tiny()
        return
    if args.verify:
        if args.size != 512:
            parser.error("--verify requires --size 512")
        print("검사 대상", environment()["gpu"], flush=True)
        subprocess.run([sys.executable, __file__, "--tiny"], check=True)
    work = ROOT / "output" / ("lora-probe-" + time.strftime("%Y%m%d-%H%M%S"))
    folder = work / "images"
    folder.mkdir(parents=True)
    print(work, flush=True)
    with Image.open(ROOT / "dashboard/examples/pond.png") as im:
        ImageOps.fit(im.convert("RGB"), (args.size, args.size)).save(folder / "0001.png")
    (folder / "0001.txt").write_text("lilyprint, a koi fish in a lily pond, overhead", encoding="utf-8")
    req = dict(
        images=str(folder),
        files={p.name: digest(p) for p in folder.iterdir()},
        resolution=args.size,
        epochs=2,
        frequency=1,
        seed=42,
        count=1,
    )
    direct = work / "direct"
    resumed = work / "resumed"
    saved = run(direct, **req)
    run(
        resumed,
        **req,
        resume=str(direct / "checkpoints/0000001_checkpoint.zip"),
        start=1,
        checkpoint_sha256=saved[0]["sha256"],
    )
    compare(
        direct / "checkpoints/0000002_checkpoint.zip", resumed / "checkpoints/0000002_checkpoint.zip", work
    )
    if args.verify:
        verify(work)


if __name__ == "__main__":
    if "--verify" in sys.argv:
        from filelock import FileLock

        with FileLock(ROOT / ".runtime/training-check.lock", timeout=0):
            main()
    else:
        main()
