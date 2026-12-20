"""Shared offline protocol and PNG writer for the two isolated worker processes."""

import json
import os
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MODELS = ROOT / "models"
CACHE = ROOT / ".cache"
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


LOCK = json.loads((ROOT / "models.lock.json").read_text())
ADAPTER = "loras/omni-v0.1"
OMNI = next(i for i in LOCK[ADAPTER]["files"] if i["path"].endswith(".safetensors"))
ACCELERATORS = json.loads((ROOT / "omni-turbo.lock.json").read_text())


def save_png(image, name, seed, tick, transparent):
    alpha = image.getchannel("A")
    low, high = alpha.getextrema()
    clear = sum(alpha.histogram()[:16])
    temp = Path(name + ".part")
    image.save(temp, format="PNG", compress_level=4)
    temp.replace(name)
    return dict(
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
        if transparent
        else None,
    )
