"""Use the development worker with one controlled failure for lifecycle tests."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "worker"))
from preview import serve

serve(fail_prompt="simulate enhancer failure")
