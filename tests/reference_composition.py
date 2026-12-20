"""File and pixel invariants for the shared compositor. No model, GPU or private data."""

import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from PIL import Image, ImageChops

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "worker"))
from composition import run_step, skeleton


class Composition(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.original = Image.new("RGBA", (640, 480), (10, 44, 120, 173))
        self.original.paste((250, 123, 11, 255), (0, 0, 75, 90))
        self.original.save(self.root / "target.png")
        Image.new("RGBA", (150, 120), "red").save(self.root / "red.png")
        for key, rect, size in [
            ("source", (20, 20, 100, 60), (150, 120)),
            ("where", (110, 55, 620, 462), (640, 480)),
            ("protect", (300, 100, 334, 400), (640, 480)),
            ("blank", (0, 0, 0, 0), (640, 480)),
        ]:
            mask = Image.new("L", size)
            mask.paste(255, rect)
            mask.save(self.root / (key + ".png"))
        self.masks = {k: str(self.root / (k + ".png")) for k in ["source", "where", "protect", "blank"]}
        self.file = self.root / "out.png"
        self.e = {
            "role": "top",
            "source": "src",
            "source_mask": "source",
            "target_mask": "where",
            "method": "blend",
        }
        self.base = {
            "profile": "turbo",
            "mode": "edit",
            "references": ["dst", "src"],
            "reference_paths": [str(self.root / "target.png"), str(self.root / "red.png")],
            "output_paths": [str(self.file)],
            "width": 640,
            "height": 480,
            "seed": 2,
            "prompt": "sample",
            "reference_override": "auto",
            "reference_size": 512,
        }
        self.done = {}
        self.inner = []

    def emit(self, event, **info):
        if event == "done":
            self.done = info

    def render(self, req, done):
        self.inner.append(req)
        with Image.open(req["reference_paths"][1]) as im:
            self.assertEqual(im.size, (80, 40))
        # Simulate an engine ignoring the mask. The compositor must still protect pixels.
        Image.new("RGBA", (req["width"], req["height"]), "yellow").save(req["output_paths"][0])
        done("done", applied_prompt=req["prompt"], outputs=[{}])

    def run_stage(self, **kw):
        plan = {"target": "dst", "elements": [self.e], "protect": "protect", "mode": "staged"}
        stage = {"part": 0, "parts": 1, "enabled": False, "elements": [self.e], "masks": self.masks}
        job = dict(self.base, composition=plan, composition_step=stage)
        job.update(kw)
        return run_step(job, self.render, self.emit, True)

    def test_mask_and_protection_survive_restore_and_padding(self):
        for method, quality in [("lanczos", "fast"), ("pad", "quality"), ("ai", "quality")]:
            self.run_stage(edit_size=quality, edit_method=method, restore_size=True)
            with Image.open(self.file) as result:
                self.assertEqual(result.size, self.original.size)
                self.assertEqual(result.getpixel((230, 200)), (255, 255, 0, 255))
                diff = ImageChops.difference(self.original, result)
                for box in [(300, 100, 334, 400), (0, 0, 110, 480), (0, 462, 640, 480)]:
                    self.assertIsNone(diff.crop(box).getbbox(alpha_only=False))

    def test_paste_no_model_preserves_original_and_source_crop(self):
        self.e.update(method="paste", placement={"x": 0.5, "y": 0.5, "width": 0.25, "angle": 0})
        self.run_stage()
        self.assertFalse(self.inner)
        with Image.open(self.file) as result:
            self.assertEqual(result.getpixel((270, 230)), (255, 0, 0, 255))
            self.assertEqual(result.getpixel((310, 210)), self.original.getpixel((310, 210)))
            self.assertEqual(result.getpixel((270, 180)), self.original.getpixel((270, 180)))
        self.e["placement"]["angle"] = 90
        self.run_stage()
        with Image.open(self.file) as result:
            self.assertEqual(result.getpixel((290, 180)), (255, 0, 0, 255))

    def test_paste_with_restore_keeps_original_outside_footprint(self):
        self.e.pop("target_mask")
        self.e.update(method="paste", placement={"x": 0.5, "y": 0.5, "width": 0.25, "angle": 0})
        self.run_stage(edit_size="fast", edit_method="lanczos", restore_size=True)
        with Image.open(self.file) as result:
            diff = ImageChops.difference(self.original, result)
            self.assertIsNone(diff.crop((0, 0, 200, 480)).getbbox(alpha_only=False))
            self.assertEqual(result.getpixel((270, 230)), (255, 0, 0, 255))

    def test_stage_lora_and_references(self):
        self.run_stage(lora_id="dummy", lora_trigger="abc", lora_scale=0.4, prompt="abc, test")
        self.assertNotIn("lora_id", self.inner[0])
        self.assertNotIn("abc,", self.inner[0]["prompt"])
        self.assertIn("Image 2", self.inner[0]["prompt"])
        self.run_stage(
            lora_id="dummy",
            lora_trigger="abc",
            lora_scale=0.4,
            composition_step={
                "enabled": True,
                "scale": 0.87,
                "masks": self.masks,
                "elements": [self.e],
                "part": 0,
                "parts": 1,
            },
        )
        self.assertEqual(self.inner[-1]["lora_scale"], 0.87)
        self.assertEqual(self.inner[-1]["lora_trigger"], "abc")
        self.e.update(target_mask="blank")
        with self.assertRaisesRegex(ValueError, "empty_selection"):
            self.run_stage()

    def test_skeleton_is_only_a_guide(self):
        pts = [[0.35, 0.2, 0.9] for _ in range(17)]
        pts[6] = [0.65, 0.2, 0.9]
        pic = skeleton({"joints": pts}, (500, 500))
        self.assertEqual(pic.getpixel((0, 0)), (0, 0, 0, 255))
        self.assertNotEqual(pic.getpixel((250, 100)), (0, 0, 0, 255))


if __name__ == "__main__":
    unittest.main()
