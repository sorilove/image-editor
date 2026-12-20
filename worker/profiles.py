"""Sampling presets shared by the GPU worker and the model-free preview."""

OMNI_TURBO = {"omni-turbo-8": 8, "omni-turbo-4": 4}
OMNI_PROFILES = {"omni", *OMNI_TURBO}
STEPS = {"turbo": 8, "base": 35, "omni": 35, **OMNI_TURBO}
