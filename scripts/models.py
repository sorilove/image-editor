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
TURBO_LOCK = ROOT / "omni-turbo.lock.json"
UPSCALER_LOCK = ROOT / "upscaler.lock.json"
DIFFUSERS_LOCK = ROOT / "diffusers.lock.json"
Q8_LOCK = ROOT / "pytorch-q8.lock.json"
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
    if group.startswith("loras/omni-"):
        lines = (MODELS / "loras/omni-v0.1/SHA256SUMS").read_text(encoding="utf-8").splitlines()
        for sha, path in verified:
            if path.name != "SHA256SUMS" and not any(
                row.split() == [sha, path.name] for row in lines
            ):
                raise ValueError(f"Publisher checksum mismatch {path}")
    # An engine can install just the shared part of another inventory.
    # Retain prior stamps only for the exact same pinned inventory. Readers
    # still check the current size and mtime of each file they need.
    previous = {}
    receipt_path = folder / ".verified.json"
    if receipt_path.is_file():
        try:
            saved = json.loads(receipt_path.read_bytes())
            if saved.get("lock") == digest(manifest) and isinstance(saved.get("files"), dict):
                previous = saved["files"]
        except (ValueError, AttributeError):
            pass
    previous.update({
        p.relative_to(folder).as_posix(): str(p.stat().st_mtime_ns)
        for _, p in verified
    })
    receipt = {"lock": digest(manifest), "files": previous}
    if group in ("base-q8", "turbo-q8"):
        for name in ("vae/0.safetensors", "vae/model.safetensors.index.json"):
            receipt["files"].pop(name, None)
    with tempfile.NamedTemporaryFile(dir=folder, delete=False) as tmp:
        tmp.write(json.dumps(receipt).encode())
    os.replace(tmp.name, receipt_path)
    print(f"{group}: verified {len(verified)} files", flush=True)


def select_files(manifest, group, files, args):
    # Use one physical VAE and one checkpoint per text precision. MFLUX
    # still reads each profile's small config files during initialization.
    if manifest == DIFFUSERS_LOCK:
        if group != "diffusers/qwen21":
            return []
        includes_bf16 = args.text_bf16 or (MODELS / group / "text_encoder/model.safetensors.index.json").exists()
        return [f for f in files if (
            (f["path"].startswith("text_encoder/") and includes_bf16)
            or (not f["path"].startswith("text_encoder/") and not args.text_bf16
                and (args.pytorch or f["path"].startswith("vae/")))
        )]
    if manifest == LOCK and group in ("base-q8", "turbo-q8"):
        if args.pytorch or args.text_q8:
            return [f for f in files if group == "base-q8" and f["path"].startswith("text_encoder/")]
        return [f for f in files if (
            not f["path"].startswith("vae/") or f["path"] == "vae/config.json"
        ) and (
            group != "turbo-q8" or not f["path"].startswith("text_encoder/") or f["path"] == "text_encoder/config.json"
        )]
    return files


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--verify", action="store_true")
    selection = parser.add_mutually_exclusive_group()
    selection.add_argument("--pytorch", "--pytorch-q8", action="store_true", help="Diffusers Q8 and shared components")
    selection.add_argument("--text-q8", action="store_true", help="Shared Qwen3-VL Q8 text model")
    selection.add_argument("--text-bf16", action="store_true", help="Optional shared Qwen3-VL BF16 text model")
    selection.add_argument("--omni-turbo", action="store_true", help="Only the Omni accelerators")
    selection.add_argument("--upscaler", action="store_true", help="Only the Real-ESRGAN upscaler")
    selection.add_argument(
        "--rewriters", action="store_true", help="Only the prompt adapter and notices"
    )
    args = parser.parse_args()
    manifests = [LOCK, DIFFUSERS_LOCK, TURBO_LOCK, UPSCALER_LOCK]
    if args.rewriters:
        manifests = [ROOT / "rewriters.lock.json"]
    elif args.text_q8:
        manifests = [LOCK]
    elif args.text_bf16:
        manifests = [DIFFUSERS_LOCK]
    elif args.pytorch:
        manifests = [DIFFUSERS_LOCK, Q8_LOCK, LOCK, TURBO_LOCK, UPSCALER_LOCK, ROOT / "rewriters.lock.json"]
    elif args.omni_turbo:
        manifests = [TURBO_LOCK]
    elif args.upscaler:
        manifests = [UPSCALER_LOCK]
    known = {}
    for manifest in manifests:
        for group, info in json.loads(manifest.read_bytes()).items():
            if args.text_q8 and group != "base-q8":
                continue
            files = select_files(manifest, group, info["files"], args)
            if files:
                install_group(group, {**info, "files": files}, known, manifest, args.verify)


if __name__ == "__main__":
    main()
