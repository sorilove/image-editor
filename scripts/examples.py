"""Publish only curated validation stills to the local, authenticated gallery."""

import json
import shutil
from pathlib import Path

source = Path("data/validation")
dest = Path("dashboard/examples")
dest.mkdir(exist_ok=True, parents=True)
for name in ["pond", "train", "spring", "stage", "alpha", "base-horror"]:
    record = source / (name + ".json")
    if record.exists():
        metadata = json.loads(record.read_text())
        assert not metadata["refs"]
        for ext in [".json", ".png"]:
            shutil.copy2(source / (name + ext), dest / (name + ext))
