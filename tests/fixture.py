"""Use the development worker with controlled lifecycle scenarios."""

import json
import sys
from threading import Event
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "worker"))
from preview import serve

def fixture_commands(stream):
    for line in stream:
        job = json.loads(line)
        if job.get("prompt") == "simulate pending interrupt":
            # Keep the running job active until the queue cancels the worker.
            # A slow HTTP request must not let the next job take its place.
            Event().wait(timeout=30)
            raise TimeoutError("Expected an interrupt from the queue")
        if job.get("prompt") == "simulate low memory" and "reloaded_from_mib" not in job:
            print(json.dumps({"event": "recycle", "free_before_mib": 100}), flush=True)
            continue
        yield line


sys.stdin = fixture_commands(sys.stdin)
serve(fail_prompt="simulate enhancer failure")
