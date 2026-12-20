"""Report actual Qwen image decoder strips without changing their computation."""

from contextlib import contextmanager


@contextmanager
def decode_progress(decoder, index, emit):
    # MFLUX has a callback after denoising, but none inside its two strip passes.
    # The single-image worker is serial. Wrap only this call and always restore
    # the original static method, including on errors. No tensor is copied.
    cls = type(decoder)
    original = vars(cls).get("_in_strips")
    if not isinstance(original, staticmethod):
        # Other decoders still get the generic call_after_loop notification.
        yield
        return
    passes = iter(("base", "detail"))

    def observe(x, fn, rows, halo, scale, axis):
        stage = next(passes, "detail")
        height = x.shape[axis]
        # The decoder runs a single full pass if the context rows would cover it.
        count = 1 if height <= rows + 2 * halo else (height + rows - 1) // rows
        current = 0

        def run_strip(value):
            nonlocal current
            current += 1
            emit("decoding", index=index, stage=stage, strip=current, strips=count)
            return fn(value)

        return original.__func__(x, run_strip, rows, halo, scale, axis)

    cls._in_strips = staticmethod(observe)
    try:
        yield
    finally:
        cls._in_strips = original
