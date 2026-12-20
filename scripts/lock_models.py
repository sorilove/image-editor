"""Refresh the pinned, data-only model inventory. Never import code from a model repo."""

import concurrent.futures
import hashlib
import json
import urllib.request
from pathlib import Path

SOURCES = {
    "turbo-q8": (
        "mflux-community/qwen-image-2-1-turbo-mflux-q8",
        "1995ec1590115ef6d27c9e8b3930afa6412a5fb2",
    ),
    "base-q8": (
        "mflux-community/qwen-image-2-1-mflux-q8",
        "f5c8cc79a6741026a6057546012fba3b0a4b5b25",
    ),
    "loras/omni-v0.1": (
        "chatrlabs/Qwen-Image-2.1-Uncensored-Omni-LoRA-v0.1",
        "63a5339deed64c829baef5600c8c199c64d18a58",
    ),
    "licenses/turbo": (
        "Qwen/Qwen-Image-2.1-Turbo",
        "fc13ba1986fcb905854dc8de2f52eee395f49b5b",
    ),
    "licenses/base": (
        "Qwen/Qwen-Image-2.1",
        "d26bb61231c349cf6b7896fa83353113880e1ba3",
    ),
}


def read(url):
    with urllib.request.urlopen(url, timeout=40) as f:
        return f.read(2_000_000)


TURBO = {f"loras/omni-turbo-{n}": f"chatrlabs-omni-turbo-{n}step-fp32.safetensors" for n in (8, 4)}


def source(name):
    repo, revision = SOURCES["loras/omni-v0.1" if name in TURBO else name]
    obj = json.loads(
        read(f"https://huggingface.co/api/models/{repo}/revision/{revision}?blobs=true")
    )
    assert obj["sha"] == revision

    def entry(i):
        path = i["rfilename"]
        assert ".." not in path and not path.startswith("/")
        if name in TURBO:
            if path != TURBO[name]:
                return
        elif name.startswith("licenses"):
            if path != "LICENSE":
                return
        elif name.startswith("loras"):
            if path not in (
                "chatrlabs-omni-lora-v0.1-bf16.safetensors",
                "SHA256SUMS",
                "LICENSE",
                "Notice",
            ):
                return
        elif not (
            path in ("model_index.json", "manifest.json")
            or (
                path.startswith(
                    (
                        "vae/",
                        "scheduler/",
                        "processor/",
                        "text_encoder/",
                        "transformer/",
                    )
                )
                and path.endswith((".safetensors", ".json", ".jinja"))
            )
        ):
            return
        digest = i.get("lfs", {}).get("sha256")
        if not digest:
            assert i["size"] < 1_000_000
            content = read(f"https://huggingface.co/{repo}/raw/{revision}/{path}")
            assert len(content) == i["size"]
            digest = hashlib.sha256(content).hexdigest()
        return dict(path=path, size=i["size"], sha256=digest)

    with concurrent.futures.ThreadPoolExecutor(5) as pool:
        files = list(filter(None, pool.map(entry, obj["siblings"])))
    assert len(files) == (
        1 if name in TURBO or name.startswith("licenses") else 4 if name.startswith("loras") else 23
    )
    return dict(repo=repo, revision=revision, files=files)


if __name__ == "__main__":
    with concurrent.futures.ThreadPoolExecutor(3) as pool:
        inventory = dict(zip(SOURCES, pool.map(source, SOURCES), strict=True))
        accelerators = dict(zip(TURBO, pool.map(source, TURBO), strict=True))
    Path("models.lock.json").write_text(json.dumps(inventory, indent=2) + "\n")
    Path("omni-turbo.lock.json").write_text(json.dumps(accelerators, indent=2) + "\n")
