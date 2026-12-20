"""No CUDA installation needed for the Qwen memory policy tests."""

from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "worker"))

from torch_memory import Layout, memory_plan


def choose(free, *, profile="omni", references=0, side=1024, personal=0, mode="auto", ram=32768, retry=False):
    return memory_plan(mode, profile, (side, side), references, personal, free, ram, retry)


class MemoryPolicyTests(unittest.TestCase):
    def test_auto_and_manual(self):
        self.assertEqual(choose(22528)[0], Layout("model", 32))
        self.assertEqual(choose(15360)[0].offload, "model")
        self.assertEqual(choose(12288)[0].offload, "group")
        self.assertEqual(choose(6144)[0], Layout("sequential"))
        self.assertEqual(choose(12288, mode="speed")[0].offload, "model")
        self.assertEqual(choose(24576, mode="memory")[0].offload, "sequential")
        with self.assertRaises(ValueError):
            choose(24576, mode="other")

    def test_cfg_and_reference_cache(self):
        pixels = 2 * 1536 * 1024
        group, stats = choose(22528, references=pixels, personal=256 * 2**20)
        self.assertEqual(group.offload, "group")
        self.assertTrue(0 < group.resident_blocks <= 32 - group.group_size)
        self.assertGreater(stats["model_budget_mib"], stats["free_gpu_mib"])
        self.assertEqual(choose(22528, references=pixels, profile="turbo")[0].offload, "model")
        self.assertEqual(choose(22528, references=pixels * 2)[0].offload, "sequential")

    def test_q8_retains_encoder_and_cache_budget(self):
        args = ("auto", "omni", (1536, 1024), 1536 * 1024, 256 * 2**20, 23254, 32768)
        layout, stats = memory_plan(*args)
        self.assertEqual(layout.offload, "model")
        self.assertGreaterEqual(stats["model_budget_mib"], 14 * 1024 + 576)
        bf16 = memory_plan(*args, text_model="bf16")[1]
        self.assertGreaterEqual(bf16["model_budget_mib"], 20 * 1024 + 576)
        self.assertLess(stats["model_budget_mib"], bf16["model_budget_mib"])
        with self.assertRaises(ValueError):
            memory_plan(*args, text_model="q4")
        self.assertEqual(memory_plan(*args, retry=True)[0].offload, "sequential")

    def test_headroom_for_output_adapters_and_host(self):
        baseline = choose(21504)[1]["model_budget_mib"]
        large = dict(side=2048, profile="omni-turbo-8", references=2560 * 1024)
        self.assertGreater(choose(21504, **large, personal=1024**3)[1]["model_budget_mib"],
                           choose(21504, **large)[1]["model_budget_mib"])
        self.assertGreater(choose(21504, ram=4096)[1]["model_budget_mib"], baseline)
        self.assertEqual(choose(15000, ram=4096)[0].offload, "group")
        self.assertEqual(choose(15000, ram=32768)[0].offload, "model")

    def test_oom_retry_keeps_auto_but_forces_smallest_layout(self):
        layout, stats = choose(24576, retry=True)
        self.assertEqual(layout, Layout("sequential"))
        self.assertTrue(stats["memory_retry"])
        self.assertEqual(stats["gpu_memory_mode"], "auto")
        with self.assertRaises(ValueError):
            choose(24576, mode="speed", retry=True)


if __name__ == "__main__":
    unittest.main()
