"""GPU integration probe. Exercise Qwen's actual next-token head and adapter rollback."""

import fcntl
import json
from pathlib import Path
import sys
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "worker"))
from engine import Engine, mx
from mlx import nn
from rewriter import _Projection, _bindings, _weights, scoped


def main():
    dest = ROOT / "data/validation/heretic"
    dest.mkdir(parents=True, exist_ok=True)
    with (ROOT / "data/gpu.lock").open("a") as lease:
        fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        engine = Engine()
        engine.load("omni")
        model = engine.model
        encoder = model.text_encoder
        weights, digest = _weights(None)
        pairs = _bindings(model, weights)
        assert len(pairs) == 59
        try:
            _bindings(model, dict(list(weights.items())[1:]))
        except ValueError:
            pass
        else:
            raise AssertionError("incomplete LoRA was accepted")
        tokens = mx.array(
            [
                model.processor.tokenizer.encode(
                    "안개 낀 숲, 한국어로 적힌 간판을 그려 주세요."
                )
            ]
        )
        original = encoder.lm_head
        logits, calls = [], set()
        forward = _Projection.__call__

        class Capture(nn.Module):
            def __call__(self, x):
                prediction = original(x)
                logits.append(prediction.astype(mx.float32))
                return prediction

        def track(self, x):
            calls.add(id(self))
            return forward(self, x)

        def probe():
            logits.clear()
            encoder.generate(tokens, max_new_tokens=1)
            (result,) = logits
            mx.eval(result)
            assert mx.isfinite(result).all().item()
            return result

        previous_cache = model.__dict__.setdefault("_vision_cache", {})
        try:
            encoder.lm_head = Capture()
            before = probe()
            with patch.object(_Projection, "__call__", track):
                for scale in (0.0, 1.0):
                    calls.clear()
                    for _, _, _, adapter in pairs:
                        adapter.scale = scale
                    with scoped(model, pairs, {}):
                        prediction = probe()
                        assert len(calls) == 59
                    if not scale:
                        zero = prediction
                    else:
                        changed = prediction
            try:
                with scoped(model, pairs, {}):
                    raise ValueError("forced rewrite failure")
            except ValueError as e:
                assert str(e) == "forced rewrite failure"
            assert model.__dict__["_vision_cache"] is previous_cache
            assert all(getattr(p, n) is base for p, n, base, _ in pairs)
            after = probe()
        finally:
            encoder.lm_head = original

        def delta(prediction):
            return mx.max(mx.abs(prediction - before)).item()

        result = dict(
            sha256=digest,
            visited_layers=len(calls),
            logits_count=before.size,
            max_delta_scale0=delta(zero),
            max_delta_scale1=delta(changed),
            mean_delta_scale1=mx.mean(mx.abs(changed - before)).item(),
            max_delta_restored=delta(after),
            restored_after_exception=True,
        )
        assert result["max_delta_scale0"] == result["max_delta_restored"] == 0
        assert result["max_delta_scale1"] > 0
        (dest / "probe.json").write_text(json.dumps(result, indent=2) + "\n")
        print(result, file=sys.stderr)


if __name__ == "__main__":
    main()
