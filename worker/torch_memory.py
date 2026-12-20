"""Per-job memory planning for the Q8 denoiser and selected text encoder."""

from dataclasses import dataclass
from math import ceil

from profiles import OMNI_PROFILES, OMNI_TURBO, STEPS


@dataclass(frozen=True)
class Layout:
    offload: str
    resident_blocks: int = 0
    group_size: int = 0


def memory_plan(mode, profile, size, reference_pixels, personal_bytes, free_mib, ram_mib, retry=False,
                text_model="q8"):
    """Budget peak live tensors, not total bytes read. All estimates are in MiB."""
    if text_model not in ("q8", "bf16"):
        raise ValueError("Invalid text model")
    if mode not in ("auto", "speed", "memory") or (retry and mode != "auto"):
        raise ValueError("Invalid GPU memory mode")
    output_mp = size[0] * size[1] / 2**20
    reference_mp = reference_pixels / 2**20
    # Each 16x16 reference patch keeps K and V for 32 layers, 4096 BF16
    # values per tensor. True CFG keeps two separate reference caches.
    cache = ceil(reference_mp * 2048 * (2 if STEPS[profile] == 35 else 1))
    adapters = (768 if profile in OMNI_PROFILES else 0) + (512 if profile in OMNI_TURBO else 0)
    if personal_bytes:
        adapters += max(256, ceil(personal_bytes * 1.25 / 2**20))
    # Allow room for attention/MLP temporaries, the driver and allocator
    # fragmentation. Avoid committing the entire GPU under host pressure.
    margin = 1024 if ram_mib < 8192 else 0
    work = 2560 + ceil(output_mp * 768 + reference_mp * 384) + cache + margin
    # Q8_0 stays packed between calls. Reserve space for one decoded matrix
    # and its scale factors.
    weights = 7300 + adapters
    work += 512
    # Packed Q8 text is 8.8 GiB. Allow space to unpack the vocabulary head
    # and for vision inputs, attention caches and framework allocations.
    encoder = (14 if text_model == "q8" else 20) * 1024 + ceil(reference_mp * 384) + margin
    required = max(encoder, weights + work)
    if retry or mode == "memory":
        layout = Layout("sequential")
    elif mode == "speed" or free_mib >= required:
        layout = Layout("model", 32)
    else:
        # Fit one transient group alongside the resident prefix. Round down
        # to keep the same layout across small fluctuations between jobs.
        group_size = 4
        blocks = int((free_mib - work - 512) // ceil(weights / 32))
        resident = min(28, (blocks // group_size - 1) * group_size)
        layout = Layout("group", resident, group_size) if resident >= group_size else Layout("sequential")
    return layout, dict(gpu_memory_mode=mode, offload=layout.offload, memory_retry=retry,
                        gpu_memory_saver=layout.offload != "model", free_gpu_mib=free_mib,
                        available_ram_mib=ram_mib, model_budget_mib=required,
                        resident_blocks=layout.resident_blocks, group_size=layout.group_size)


class _Weights:
    """Keep a CPU master copy. Eviction drops the device copy without a round trip."""

    def __init__(self, modules, device):
        from accelerate.hooks import AlignDevicesHook
        from torch.nn import ModuleList

        self.modules = ModuleList(modules)
        self.hook = AlignDevicesHook(execution_device=device, offload=True, place_submodules=True)
        self.hook.init_hook(self.modules)
        self.active = False

    def activate(self, *_):
        if not self.active:
            self.hook.pre_forward(self.modules)
            self.active = True

    def release(self, *_):
        if self.active:
            self.hook.post_forward(self.modules, None)
            self.active = False


class GroupedDenoiser:
    """Keep the prefix across denoising steps. Stream the rest in block order."""

    def __init__(self, pipe, layout, device):
        from accelerate import cpu_offload

        model = pipe.transformer
        blocks = list(model.transformer_blocks)
        if (not 0 < layout.resident_blocks < len(blocks) or layout.group_size < 1
                or any(True for _ in model.parameters(recurse=False))):
            raise ValueError("Unsupported transformer layout")
        for component in (pipe.text_encoder, pipe.vae):
            cpu_offload(component, execution_device=device, offload_buffers=bool(component._parameters))
        other = [child for child in model.children() if child is not model.transformer_blocks]
        self.device = device
        self.resident = _Weights(other + blocks[:layout.resident_blocks], device)
        model.register_forward_pre_hook(self.resident.activate)
        self.groups = []
        for start in range(layout.resident_blocks, len(blocks), layout.group_size):
            chunk = blocks[start:start + layout.group_size]
            group = _Weights(chunk, device)
            self.groups.append(group)
            chunk[0].register_forward_pre_hook(group.activate)
            chunk[-1].register_forward_hook(group.release, always_call=True)

    def release(self):
        for group in self.groups:
            group.release()
        self.resident.release()
