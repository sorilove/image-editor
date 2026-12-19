"""Fetch exact revisions, share identical weights, and check integrity offline."""

import argparse
import concurrent.futures
import hashlib
import json
import os
import shutil
import stat
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LOCK = ROOT / "models.lock.json"
MODELS = ROOT / "models"


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def fetch(url, part, size, sha):
    curl = shutil.which("curl.exe" if os.name == "nt" else "curl")
    if curl is None:
        raise RuntimeError(
            "모델 다운로드에 curl이 필요합니다. 설치 후 다시 실행하세요."
        )
    for _ in range(2):
        resume = part.exists() and part.stat().st_size > 0
        result = subprocess.run(
            [
                curl,
                "-q",  # Ignore machine-specific curlrc settings.
                "-fsSL",
                "--retry",
                "5",
                "--connect-timeout",
                "15",
                "--speed-limit",
                "4096",
                "--speed-time",
                "50",
                *(["-C", "-"] if resume else []),
                "-o",
                str(part),
                url,
            ],
            check=False,
        )
        if resume and result.returncode == 33:
            # Server does not accept range requests. Retry once from byte zero.
            part.unlink()
            continue
        result.check_returncode()
        if part.stat().st_size == size and digest(part) == sha:
            if os.name != "nt":
                part.chmod(0o444)
            return
        part.unlink()
    raise ValueError(f"Checksum mismatch {part}")


def install_group(group, info, known, manifest, verify):
    folder = MODELS / group

    def ensure(item):
        dest = folder / item["path"]
        sha, size = item["sha256"], item["size"]
        if not dest.resolve().is_relative_to(MODELS) or dest.is_symlink():
            raise ValueError(dest)
        if dest.exists() and dest.stat().st_size == size and digest(dest) == sha:
            return sha, dest
        if verify:
            raise ValueError(f"Corrupt or missing {dest}")
        dest.parent.mkdir(parents=True, exist_ok=True)
        part = dest.with_suffix(dest.suffix + ".part")
        if part.is_symlink():
            raise ValueError(part)
        if sha in known:
            part.unlink(missing_ok=True)
            try:
                os.link(known[sha], part)
            except OSError:
                if shutil.disk_usage(ROOT).free < size + 6 * 1024**3:
                    raise RuntimeError("Not enough space for standalone weights")
                shutil.copy2(known[sha], part)
                if digest(part) != sha:
                    raise ValueError(f"Copied file failed verification: {part}")
        else:
            if part.exists() and (
                part.stat().st_size >= size or part.stat().st_nlink != 1
            ):
                part.unlink()
            url = (
                item.get("url")
                or f"https://huggingface.co/{info['repo']}/resolve/{info['revision']}/{item['path']}"
            )
            print("fetch", group, item["path"], size, flush=True)
            fetch(url, part, size, sha)
        if os.name == "nt" and dest.exists():
            # Windows cannot replace a file with the read-only attribute.
            dest.chmod(stat.S_IWRITE)
        os.replace(part, dest)
        print("ready", group, item["path"], flush=True)
        return sha, dest

    required = sum(
        i["size"]
        for i in info["files"]
        if i["sha256"] not in known and not (folder / i["path"]).exists()
    )
    if not verify and shutil.disk_usage(ROOT).free < required + 6 * 1024**3:
        raise RuntimeError(
            f"Free up disk space first. Need {required} bytes + 6GiB reserve"
        )
    with concurrent.futures.ThreadPoolExecutor(5) as pool:
        verified = list(pool.map(ensure, info["files"]))
    known.update(verified)
    if group == "loras/omni-v0.1":
        lines = (folder / "SHA256SUMS").read_text(encoding="utf-8").splitlines()
        for sha, path in verified:
            if path.name != "SHA256SUMS" and not any(
                row.split() == [sha, path.name] for row in lines
            ):
                raise ValueError(f"Publisher checksum mismatch {path}")
    receipt = {
        "lock": digest(manifest),
        "files": {
            p.relative_to(folder).as_posix(): str(p.stat().st_mtime_ns)
            for _, p in verified
        },
    }
    with tempfile.NamedTemporaryFile(dir=folder, delete=False) as tmp:
        tmp.write(json.dumps(receipt).encode())
    os.replace(tmp.name, folder / ".verified.json")
    print(f"{group}: verified {len(verified)} files", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--verify", action="store_true")
    parser.add_argument(
        "--rewriters", action="store_true", help="Only the prompt adapter and notices"
    )
    args = parser.parse_args()
    manifest = ROOT / "rewriters.lock.json" if args.rewriters else LOCK
    known = {}
    for group, info in json.loads(manifest.read_bytes()).items():
        install_group(group, info, known, manifest, args.verify)


if __name__ == "__main__":
    main()
