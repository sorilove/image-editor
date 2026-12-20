"""Inspect external Qwen Image 2.1 LoRA data on CPU, without executing model code."""

import json
import math
import re
import struct
import sys
from pathlib import Path

from lora_io import digest, targets

try:
    import numpy as np
    from safetensors import safe_open
except ImportError:
    np = safe_open = None  # The Pillow-only preview environment.

KEY = re.compile(
    r"(?:(?:transformer|diffusion_model|base_model\.model)\.)?"
    r"(transformer_blocks\.\d{1,2}\.(?:attn\.to_(?:q|k|v|out\.0)|img_mlp\.(?:gate_layer|proj|out|gate_up)))"
    r"\.(?:((?:lora_[AB]|lora[_.](?:down|up)))(?:\.default)?\.weight|(alpha))"
)
DTYPES = {"F16": 2, "BF16": 2, "F32": 4}


def unique(pairs):
    obj = dict(pairs)
    if len(pairs) != len(obj):
        raise ValueError("duplicate")
    return obj


def check_metadata(meta):
    if not isinstance(meta, dict) or not all(isinstance(v, str) for v in meta.values()):
        raise ValueError("header")
    for field in ("model", "ss_base_model_version", "modelspec.architecture"):
        value = re.sub("[^a-z0-9]", "", meta.get(field, "").lower())
        if value and "qwenimage21" not in value:
            raise ValueError("model")
    # The engine evaluates per-layer alpha patterns as regular expressions. Only
    # accept ordinary numeric PEFT scales from uploaded metadata.
    config = json.loads(meta.get("lora_adapter_metadata", "{}"), object_pairs_hook=unique)
    if not isinstance(config, dict):
        raise ValueError("metadata")
    for key, value in config.items():
        if key.endswith("alpha_pattern") and value:
            raise ValueError("metadata")
        if key.endswith("lora_alpha") and not 0 < float(value) <= 65504:
            raise ValueError("metadata")
    if "alpha" in meta and "rank" in meta:
        if not all(0 < float(meta[k]) <= 65504 for k in ("alpha", "rank")):
            raise ValueError("metadata")


def layout(header):
    check_metadata(header.pop("__metadata__", {}))
    valid = set(targets())
    pairs, offsets = {}, []
    for key, tensor in header.items():
        match = KEY.fullmatch(key)
        if not match:
            raise ValueError("model")
        name, suffix, alpha = match.groups()
        part = "alpha" if alpha else ("A" if suffix.endswith(("A", "down")) else "B")
        shape, dtype = tensor["shape"], tensor["dtype"]
        start, end = tensor["data_offsets"]
        if (
            not isinstance(shape, list)
            or len(shape) > 2
            or not all(type(d) is int and d > 0 for d in shape)
            or type(start) is not int
            or type(end) is not int
            or dtype not in DTYPES
            or end - start != math.prod(shape) * DTYPES[dtype]
        ):
            raise ValueError("shape")
        if part in pairs.setdefault(name, {}):
            raise ValueError("duplicate")
        pairs[name][part] = shape
        offsets.append((start, end, dtype, name, part))
    layers = set()
    for name, parts in pairs.items():
        fused = name.endswith(".gate_up")
        names = (
            {name.replace(".gate_up", "." + k) for k in ("gate_layer", "proj")} if fused else {name}
        )
        if not names <= valid or layers & names:
            raise ValueError("model")
        layers.update(names)
        a, b = parts.get("A"), parts.get("B")
        if not a or not b or len(a) != 2 or len(b) != 2 or parts.get("alpha", []) not in ([], [1]):
            raise ValueError("pair")
        inputs = 12288 if name.endswith("img_mlp.out") else 4096
        outputs = 24576 if fused else 12288 if name.endswith((".proj", ".gate_layer")) else 4096
        if a[1] != inputs or b != [outputs, a[0]] or a[0] > 512:
            raise ValueError("shape")
    if not layers:
        raise ValueError("model")
    return len(layers), sorted(offsets)


def values_ok(stream, size, dtype, scalar):
    # Read bounded chunks. BF16 and F16 need different exponent checks.
    nonzero = False
    while size:
        chunk = stream.read(min(size, 1024 * 1024))
        if not chunk:
            raise ValueError("size")
        size -= len(chunk)
        if np is not None and not scalar:
            if dtype == "BF16":
                values = np.frombuffer(chunk, "<u2").astype("uint32")
                values = (values << 16).view("<f4")
            else:
                values = np.frombuffer(chunk, "<f2" if dtype == "F16" else "<f4")
            if not np.isfinite(values).all() or np.max(np.abs(values)) > 65504:
                raise ValueError("values")
            nonzero |= bool(np.any(values))
        else:
            fmt = {"F16": "<e", "F32": "<f", "BF16": "<H"}[dtype]
            for (value,) in struct.iter_unpack(fmt, chunk):
                if dtype == "BF16":
                    value = struct.unpack("<f", struct.pack("<I", value << 16))[0]
                if not abs(value) <= 65504 or (scalar and value <= 0):
                    raise ValueError("values")
                nonzero |= value != 0
    return nonzero


def inspect(path):
    size = path.stat().st_size
    with path.open("rb") as stream:
        length = int.from_bytes(stream.read(8), "little")
        if not 2 <= length <= min(4 * 1024**2, size - 8):
            raise ValueError("header")
        raw = stream.read(length)
        if not raw.startswith(b"{"):
            raise ValueError("header")
        header = json.loads(raw.decode("utf-8"), object_pairs_hook=unique)
        count, offsets = layout(header)
        pos, nonzero = 0, set()
        for start, end, dtype, name, part in offsets:
            if start != pos or end > size - length - 8:
                raise ValueError("size")
            if values_ok(stream, end - start, dtype, part == "alpha"):
                nonzero.add((name, part))
            pos = end
        if stream.tell() != size:
            raise ValueError("size")
        if not any((name, "A") in nonzero and (name, "B") in nonzero for name, _ in nonzero):
            raise ValueError("values")
    if safe_open is not None:
        # The production reader must also accept the file and see exactly these keys.
        with safe_open(str(path), framework="numpy") as tensors:
            if set(tensors.keys()) != header.keys():
                raise ValueError("header")
    return {"sha256": digest(path), "bytes": size, "layers": count}


if __name__ == "__main__":
    try:
        print(json.dumps(inspect(Path(sys.argv[1]))))
    except Exception as error:
        print(json.dumps({"error": str(error)[:32]}))
