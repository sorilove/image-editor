"""Install the optional CPU pose detector separately from both image engines."""

import hashlib
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.request import urlopen

root = Path(__file__).resolve().parents[1]
environment = root / ".runtime" / "pose"
weights = root / "models" / "dwpose"
revision = "1a7144101628d69ee7a3768d1ee3a094070dc388"
files = {
    "yolox_l.onnx": "7860ae79de6c89a3c1eb72ae9a2756c0ccfbe04b7791bb5880afabd97855a411",
    "dw-ll_ucoco_384.onnx": "724f4ff2439ed61afb86fb8a1951ec39c6220682803b4a8bd4f598cd913b1843",
}


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def setup():
    python = environment / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if not python.is_file():
        subprocess.run(["uv", "venv", "--python", sys.executable, str(environment)], check=True)
    # Only the headless OpenCV distribution should own cv2 in this environment.
    install = ["uv", "pip", "install", "--python", str(python)]
    subprocess.run(
        install
        + ["numpy==2.2.6", "onnxruntime==1.23.2", "opencv-python-headless==4.12.0.88", "tqdm==4.67.1"],
        check=True,
    )
    subprocess.run(install + ["--no-deps", "rtmlib==0.0.16"], check=True)
    weights.mkdir(parents=True, exist_ok=True)
    for name, expected in files.items():
        destination = weights / name
        if destination.exists() and digest(destination) == expected:
            continue
        print("Downloading", name, flush=True)
        with tempfile.NamedTemporaryFile(dir=weights, delete=False, suffix=".part") as f:
            tmp = Path(f.name)
        try:
            url = f"https://huggingface.co/yzd-v/DWPose/resolve/{revision}/{name}"
            with urlopen(url, timeout=120) as response, tmp.open("wb") as out:
                while chunk := response.read(1048576):
                    out.write(chunk)
            if digest(tmp) != expected:
                raise RuntimeError("Unexpected detector weights " + name)
            tmp.replace(destination)
        finally:
            tmp.unlink(missing_ok=True)
    print("DWPose ready")


if __name__ == "__main__":
    setup()
