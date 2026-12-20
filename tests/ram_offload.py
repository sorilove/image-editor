"""Check offload lifecycle and tied weights without MLX or a GPU."""

import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace


class Tensor(bytes):
    def __new__(cls, data, dtype=None):
        return super().__new__(cls, data)

    @property
    def nbytes(self):
        return len(self)


class Module(dict):
    def named_modules(self):
        return [("first", self), ("shared", self)]


def load(buffer, *, format, stream):
    assert format == "npy" and stream == "gpu"
    return Tensor(buffer.read())


def save(buffer, value):
    buffer.write(value)


mlx = ModuleType("mlx")
mlx.core = SimpleNamespace(
    array=Tensor, uint8="uint8", gpu="gpu", save=save, load=load,
    eval=lambda tensors: None, clear_cache=lambda: None, synchronize=lambda: None,
)
sys.modules.update({"mlx": mlx, "mlx.core": mlx.core})
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "worker"))
from ram_offload import OffloadError, RamOffload

text = Tensor(bytes(range(256)) * 300)
image = Tensor(text[::-1])
encoder = Module(weight=text, tied=text, tiny=Tensor([1]), _cache=image)
denoiser = Module(weight=image)
model = SimpleNamespace(text_encoder=encoder, transformer=denoiser)
try:
    RamOffload(model, available_bytes=1)
    raise AssertionError("Missing free RAM check")
except OffloadError as exc:
    assert str(exc) == "insufficient_ram"

manager = RamOffload(model, fresh=True)
manager.switch("encode")
manager.switch("idle")
assert manager.metrics()["offload_bytes"] == len(text)
assert not encoder["weight"] and denoiser["weight"] is image
for _ in range(2):
    manager.switch("encode")
    assert encoder["weight"] == text and encoder["tied"] is encoder["weight"]
    manager.switch("draw")
    assert denoiser["weight"] == image and not encoder["tied"]
    manager.switch("decode")
    assert not denoiser["weight"] and not encoder["weight"]
    assert encoder["_cache"] is image and encoder["tiny"] == bytes([1])
    assert manager.metrics()["offload_bytes"] == len(text) + len(image)
assert len(manager.denoiser.buffers) == len(manager.encoder.buffers) == 1
