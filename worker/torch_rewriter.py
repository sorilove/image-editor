"""Offline greedy Qwen3-VL prompt generation on the image pipeline's own encoder."""

from contextlib import contextmanager, ExitStack
from functools import cache
import hashlib
import json
import time

from accelerate.utils.modeling import align_module_device, has_offloaded_params
from PIL import Image
from safetensors.torch import load
import torch
from torch.nn.functional import linear

from edit_size import canvas_size, read
from profiles import OMNI_PROFILES
from prompt_shared import TARGETS, enhance, heretic_bytes, korean_instruction, korean_text


def instruction_for(prompt, count):
    # Qwen's raw chat delimiters belong to the template, never to user text.
    prompt = prompt.replace("<|", "< |")
    if count:
        refs = ", ".join(f"<image{i}>" for i in range(2, count + 1))
        task = (
            "The first picture <image1> is the image to edit. "
            + (f"Use {refs} as references in that order. " if refs else "")
            + "Examine the pictures and expand the edit into one paragraph of 40-120 words in the "
            "language of the instruction. Describe the visible result, including location, color, "
            "material and style. Identify what should stay the same, including people, poses, "
            "lighting and background, except where explicitly changed. "
        )
    else:
        task = (
            "Write a single English paragraph of 120-200 words describing the finished image. "
            "Start with medium, style, main subject and setting. Describe composition, placement, "
            "materials, color, scale, lighting, reflections and shadows. Retain all specified objects, "
            "counts and details. Fill gaps with coherent concrete visual details. Do not mention "
            "resolution or aspect ratio in the paragraph. "
        )
    return (
        task + "Copy text intended for the image exactly in its original script, enclosed in double quotes. "
        'Return only a valid JSON object with a single string field "rewritten_prompt". '
        "Escape quotes within the JSON string. No commentary or alternatives.\n\nRequest:\n" + prompt
    )


def parse_reply(reply):
    decoder = json.JSONDecoder()
    for start in reversed([i for i, char in enumerate(reply) if char == "{"]):
        try:
            obj, _ = decoder.raw_decode(reply, start)
        except json.JSONDecodeError:
            continue
        prompt = obj.get("rewritten_prompt") or obj.get("rewrited_prompt")
        if isinstance(prompt, str) and prompt.strip() and "<|" not in prompt and len(prompt.encode("utf-16-le")) <= 8000:
            return prompt.strip()
    raise ValueError("Invalid prompt rewrite")


def vision_feed(path):
    image = read(path, "RGBA")
    white = Image.new("RGB", image.size, "white")
    white.paste(image, mask=image.getchannel("A"))
    return white.resize(canvas_size(image.size, 512), Image.Resampling.BICUBIC)


def bindings(encoder, weights):
    layers = encoder.model.language_model.layers
    if len(layers) != 36 or len(weights) != 118:
        raise ValueError("Expected Qwen3-VL-8B and 59 Heretic pairs")
    pairs = []
    for group, name, first, size in TARGETS:
        for i in range(first, len(layers)):
            projection = getattr(getattr(layers[i], group), name)
            prefix = f"text_encoders.transformer.model.layers.{i}.{group}.{name}"
            down = weights[prefix + ".lora_down.weight"]
            up = weights[prefix + ".lora_up.weight"]
            if (not isinstance(projection, torch.nn.Linear) or projection.weight.shape != (4096, size)
                    or down.shape != (1, size) or up.shape != (4096, 1)
                    or down.dtype != torch.float32 or up.dtype != torch.float32
                    or not torch.isfinite(down).all() or not torch.isfinite(up).all()):
                raise ValueError(f"Invalid Heretic projection at {prefix}")
            pairs.append((projection, down, up))
    return pairs


@contextmanager
def scoped(pairs, device):
    # Add the rank-one delta to the result, never to the BF16 base weight.
    # This also works when Accelerate keeps the linear's actual weight on CPU.
    with ExitStack() as stack:
        for projection, down, up in pairs:
            def delta(module, args, result, a=down.to(device), b=up.to(device)):
                return result + linear(linear(args[0].float(), a), b).to(result.dtype)

            stack.callback(projection.register_forward_hook(delta).remove)
        yield


@contextmanager
def generation_weights(pipe, layout, free_mib, standalone):
    """Reuse the current offload plan and restore it before image encoding."""
    encoder = pipe.text_encoder
    device = pipe._execution_device
    original_delta = encoder.model.rope_deltas
    try:
        with ExitStack() as stack:
            if layout.offload == "model":
                # generate() checks the device before the first forward hook.
                encoder.to(device)
            elif layout.offload == "group":
                # Decoding visits the same language weights for every token.
                # Retain as many as fit, reserving space for the vision pass,
                # attention cache, and an offloaded layer. Leave vision streamed.
                remaining = max(0, free_mib - 4096) * 2**20
                for part in (encoder.lm_head, encoder.model.language_model):
                    for layer in part.modules():
                        cost = sum(p.numel() * p.element_size() for p in layer.parameters(recurse=False))
                        if not cost or cost > remaining or not has_offloaded_params(layer):
                            continue
                        stack.enter_context(align_module_device(layer))
                        hook = layer._hf_hook
                        hook.offload = False
                        stack.callback(setattr, hook, "offload", True)
                        remaining -= cost
            yield
    finally:
        encoder.model.rope_deltas = original_delta
        if standalone and layout.offload == "model":
            encoder.to("cpu")
        if device.type == "cuda":
            torch.cuda.empty_cache()


def generate(pipe, instruction, images, limit):
    slots = "<|vision_start|><|image_pad|><|vision_end|>" * len(images)
    text = f"<|im_start|>user\n{slots}{instruction}<|im_end|>\n<|im_start|>assistant\n"
    inputs = pipe.processor(text=[text], images=images or None, return_tensors="pt").to(pipe._execution_device)
    tokens = pipe.text_encoder.generate(
        **inputs, max_new_tokens=limit, use_cache=True, do_sample=False,
        top_p=None, top_k=None, temperature=None, return_dict_in_generate=False,
    )
    answer = tokens[0, inputs.input_ids.shape[1]:]
    return pipe.processor.tokenizer.decode(answer, skip_special_tokens=True).strip()


def enhance_prompt(pipe, req, paths, emit, layout, free_mib, replies):
    with ExitStack() as stack:
        # Keep weights for both calls, but skip the GPU transfer entirely
        # if the rewrite and its translation were already cached.
        @cache
        def prepare():
            stack.enter_context(generation_weights(pipe, layout, free_mib, req["mode"] == "enhance"))

        return enhance(TorchRewriter(replies, prepare), pipe, req, paths, emit,
                       propagate=(torch.cuda.OutOfMemoryError,))


class TorchRewriter:
    def __init__(self, replies=None, prepare=lambda: None):
        self.cache = {} if replies is None else replies
        self.prepare = prepare

    def _remember(self, key, text):
        if len(self.cache) >= 32:
            self.cache.pop(next(iter(self.cache)))
        self.cache[key] = text
        return text

    def rewrite(self, pipe, req, paths):
        start = time.monotonic()
        kind = req["enhancer"]
        version = kind
        raw = None
        if kind == "heretic" and req["profile"] in OMNI_PROFILES:
            raw, version = heretic_bytes(req.get("enhancer_spec"))
        elif kind != "builtin":
            raise ValueError("Invalid prompt enhancer for profile")
        images = [vision_feed(path) for path in paths]
        digests = tuple((im.size, hashlib.sha256(im.tobytes()).digest()) for im in images)
        key = (version, req["prompt"], digests)
        hit = key in self.cache
        if not hit:
            pairs = bindings(pipe.text_encoder, load(raw)) if raw else []
            self.prepare()
            with scoped(pairs, pipe._execution_device):
                reply = generate(pipe, instruction_for(req["prompt"], len(images)), images, 384 if images else 512)
            self._remember(key, parse_reply(reply))
        return dict(id=kind, prompt=self.cache[key], layers=59 if raw else 0,
                    cache_hit=hit, seconds=round(time.monotonic() - start, 4))

    def korean(self, pipe, prompt):
        key = ("ko", prompt)
        if key not in self.cache:
            self.prepare()
            text = generate(pipe, korean_instruction(prompt), [], 1024)
            self._remember(key, korean_text(text))
        return self.cache[key]
