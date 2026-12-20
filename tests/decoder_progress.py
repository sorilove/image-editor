"""Exercise decoder notifications without requiring weights or a GPU."""

import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "worker"))
from image_progress import decode_progress


class Decoder:
    @staticmethod
    def _in_strips(x, fn, rows, halo, scale, axis):
        size = x.shape[axis]
        if size <= rows + 2 * halo:
            return [fn(0)]
        return [fn(row) for row in range(0, size, rows)]


decoder = Decoder()
original = vars(Decoder)["_in_strips"]
events = []


def emit(event, **fields):
    events.append((event, fields))


def run(height, rows, halo=16):
    x = SimpleNamespace(shape=(1, height, 360, 8))
    return decoder._in_strips(x, lambda row: row + 1, rows, halo, 4, 1)


for index in range(2):
    events.clear()
    with decode_progress(decoder, index, emit):
        assert run(48, 16) == [1]  # exactly at the single-pass threshold
        assert run(272, 32) == list(range(1, 273, 32))  # a short final strip
    assert events == [
        ("decoding", dict(index=index, stage=stage, strip=n, strips=count))
        for stage, count in (("base", 1), ("detail", 9))
        for n in range(1, count + 1)
    ]
    assert vars(Decoder)["_in_strips"] is original

try:
    with decode_progress(decoder, 0, emit):
        raise RuntimeError("interrupted")
except RuntimeError:
    pass
assert vars(Decoder)["_in_strips"] is original
with decode_progress(object(), 0, emit):
    pass  # a decoder without strip support
