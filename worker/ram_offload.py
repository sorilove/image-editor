"""Phase-local residency for the CUDA image engine. No re-quantization or disk swap."""

import gc
import io
import time

import mlx.core as mx


class OffloadError(RuntimeError):
    pass


class HostWeights:
    """Keep one owned CPU copy per immutable tensor, including tied LoRA weights."""

    def __init__(self, module):
        self.bindings = []
        self.buffers = []
        self.parked = False
        self.nbytes = 0
        seen = set()
        indices = {}
        for _, layer in module.named_modules():
            if id(layer) in seen:
                continue
            seen.add(id(layer))
            for key, value in layer.items():
                # Tiny constants and private runtime caches are not model weights.
                if key.startswith("_") or not isinstance(value, mx.array) or value.nbytes < 65536:
                    continue
                if id(value) not in indices:
                    indices[id(value)] = len(self.bindings)
                    self.bindings.append([])
                    self.nbytes += value.nbytes
                self.bindings[indices[id(value)]].append((layer, key))
        if not self.bindings:
            raise OffloadError("No swappable weights found")

    def park(self):
        if self.parked:
            return
        empty = mx.array([], dtype=mx.uint8)
        snapshot = not self.buffers
        for aliases in self.bindings:
            if snapshot:
                layer, key = aliases[0]
                weight = layer[key]
                # NPY keeps the bit pattern, dtype (including BF16), shape
                # and column-major layout of transposed adapter weights.
                host = io.BytesIO()
                mx.save(host, weight)
                if host.tell() < weight.nbytes:
                    raise OffloadError("Incomplete RAM copy")
                self.buffers.append(host)
                del weight
            # Release each allocation immediately, including every tied alias.
            for layer, key in aliases:
                layer[key] = empty
        self.parked = True

    def activate(self):
        if not self.parked:
            return
        # Explicit GPU loads avoid running the denoiser against host-backed
        # arrays on Windows. Each buffer holds one tensor, never a disk file.
        weights = []
        for host in self.buffers:
            host.seek(0)
            weights.append(mx.load(host, format="npy", stream=mx.gpu))
        mx.eval(weights)
        for aliases, weight in zip(self.bindings, weights, strict=True):
            for layer, key in aliases:
                layer[key] = weight
        self.parked = False


class RamOffload:
    def __init__(self, model, available_bytes=None, *, fresh=False):
        self.encoder = HostWeights(model.text_encoder)
        self.denoiser = HostWeights(model.transformer)
        # A fresh MFLUX denoiser is lazy. Do not force it into memory just
        # to park it before its first use (or during text-only enhancement).
        self.denoiser_used = not fresh
        self.seconds = 0.0
        if available_bytes is not None and available_bytes < self.encoder.nbytes + self.denoiser.nbytes + 2**31:
            raise OffloadError("insufficient_ram")

    def switch(self, stage):
        start = time.perf_counter()
        try:
            # The caller has evaluated the previous stage's outputs. Wait for
            # queued kernels before dropping parameters they may still read.
            mx.synchronize()
            if stage != "encode":
                self.encoder.park()
            if stage != "draw" and self.denoiser_used:
                self.denoiser.park()
            gc.collect()
            mx.clear_cache()
            if stage == "encode":
                self.encoder.activate()
            elif stage == "draw":
                self.denoiser.activate()
                self.denoiser_used = True
        except MemoryError as exc:
            raise OffloadError("insufficient_ram") from exc
        except (RuntimeError, ValueError, TypeError) as exc:
            raise OffloadError("offload_failed") from exc
        self.seconds += time.perf_counter() - start

    def metrics(self):
        return {
            "gpu_memory_saver": True,
            "offload_bytes": sum(w.nbytes for w in (self.encoder, self.denoiser) if w.buffers),
            "offload_s": round(self.seconds, 3),
        }
