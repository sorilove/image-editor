"""Pinned local components used by both workers, including MLX training."""

import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MODELS = ROOT / "models"
BASE = MODELS / "diffusers/qwen21"
TEXT_Q8 = MODELS / "base-q8"


def text_root(choice):
    if choice == "q8":
        return TEXT_Q8
    if choice == "bf16":
        return BASE
    raise ValueError("Unsupported text model")


def verified_component(root, component):
    # Full checksums are verified at installation. Check the receipt again
    # before loading and reject untracked shards picked up by glob loaders.
    group = root.relative_to(MODELS).as_posix()
    inventory = "models.lock.json" if root == TEXT_Q8 else "diffusers.lock.json"
    lock = (ROOT / inventory).read_bytes()
    receipt = json.loads((root / ".verified.json").read_bytes())
    if receipt["lock"] != hashlib.sha256(lock).hexdigest():
        raise ValueError("Unverified component inventory")
    files = set()
    for entry in json.loads(lock)[group]["files"]:
        name = entry["path"]
        if not name.startswith(component + "/"):
            continue
        path = root / name
        stat = path.lstat()
        if (path.is_symlink() or not path.is_file() or stat.st_size != entry["size"]
                or receipt["files"].get(name) != str(stat.st_mtime_ns)):
            raise ValueError("Unverified component file: " + name)
        if name.endswith(".safetensors"):
            files.add(path)
    if not files or files != set((root / component).glob("*.safetensors")):
        raise ValueError("Unexpected component shards: " + component)
    return sorted(files)


def verify_components(choice):
    verified_component(BASE, "vae")
    return verified_component(text_root(choice), "text_encoder")
