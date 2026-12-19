"""Run validation cases through the same worker as the server. Do not run alongside an active queue."""

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
os.chdir(ROOT)
out = ROOT / "data" / "validation"
out.mkdir(exist_ok=True, parents=True)


def png(name):
    return str(out / f"{name}.png")


prompts = {
    "pond": "An exquisite luminous vermilion orange and white koi with long flowing translucent silk fins, swimming in a graceful S curve through deep midnight teal water among blooming pale blush pink water lilies and oversized jade lily pads. Top down, the single large fish is the focal point. Flecks of gold leaf and delicate golden ripples, intricate scales. Contemporary Japanese fine art print, hand painted gouache on textured paper, rich saturated color, cinematic contrast, full bleed, no text.",
    "spring": "정면에서 본 따스한 크림색 꽃집, 진한 초록색 차양. 가게 입구 위에 커다란 한글 간판 “봄날”이 정확히 적혀 있다. 글자는 봄날 두 글자뿐. 양옆에는 분홍 튤립 화분, 늦은 오후 햇빛, 정교한 필름 사진.",
    "train": "A tiny scarlet electric tram on a coastal railway bridge above a brilliant turquoise ocean, a mass of enormous sunlit billowing peach and cream cumulus clouds towers above a lighthouse on the headland. Summer, graphic shapes, atmospheric hand-painted animation background, nostalgic Japanese travel illustration, full bleed, no text.",
    "stage": "Moody cinematic concert photograph, a single bright red electric guitar on a stand in an empty dark club stage, violet spotlights and glowing cobalt blue smoke, lens flares, atmospheric, shot on film, no people or lettering.",
    "alpha": "A single glossy ripe mandarin orange with two emerald green leaves and a short stem. A charming detailed 3D clay icon, centered, fully visible with generous empty space. Isolated cutout, no ground plane, no shadow.",
    "poster": "가상의 도시를 위한 시위 포스터. 큰 글씨로 “숲을 지켜요”라고 적혀 있고 여러 손이 작은 소나무 화분을 받치고 있다. 녹색과 흰색 실크스크린.",
    "horror": "A spooky but elegant gothic illustration, an abandoned house in a misty pine forest with one glowing orange window and a large white full moon, black ravens, indigo and silver woodcut. No text.",
    "edit": "Change the red guitar to a glowing golden yellow guitar. Keep the dark purple concert lighting, smoke and the pose exactly the same.",
    "mix": "Put the mandarin orange from the second image on the front step of the shop in the first image. Retain the original Korean shop sign.",
    "many": "Create a balanced collage using elements from all the reference images, the mandarin orange and the koi are in the foreground.",
}
proc = None


def run(
    name, subject, size=1024, profile="turbo", refs=(), mask=False, seed=42, **extra
):
    global proc
    if (out / f"{name}.json").exists() and Path(png(name)).exists():
        return
    if shutil.disk_usage(out).free < 5 * 1024**3:
        raise RuntimeError("Low disk space, pausing before " + name)
    if (out / "pause").exists():
        raise SystemExit("Paused between jobs")
    if any(not Path(png(r)).exists() for r in refs):
        raise RuntimeError("Missing reference for " + name)
    if not (
        ROOT
        / "models"
        / ("turbo-q8" if profile == "turbo" else "loras/omni-v0.1")
        / ".verified.json"
    ).exists():
        raise RuntimeError("Run npm run models before benchmarking")
    if sys.platform == "darwin" and (
        subprocess.check_output(
            ["sysctl", "-n", "kern.memorystatus_vm_pressure_level"]
        ).strip()
        != b"1"
    ):
        raise RuntimeError("Memory pressure. Pause before " + name)
    t = time.monotonic()
    if not proc:
        proc = subprocess.Popen(
            [sys.executable, "-u", "worker/engine.py"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
    req = dict(
        profile=profile,
        prompt=prompts[subject],
        mode="edit" if refs else "generate",
        width=size,
        height=size,
        seed=seed,
        reference_paths=[png(r) for r in refs],
        output_paths=[png(name)],
        **extra,
    )
    if mask:
        img = Image.open(png(refs[0]))
        matte = Image.new("L", img.size, 0)
        w, h = img.size
        ImageDraw.Draw(matte).ellipse((w * 0.2, h * 0.04, w * 0.8, h * 0.96), fill=255)
        matte.save(png("mask"))
        req["mask_path"] = png("mask")
    print(time.strftime("%H:%M:%S"), "START", name, flush=True)
    proc.stdin.write(json.dumps(req) + "\n")
    proc.stdin.flush()
    for line in proc.stdout:
        ev = json.loads(line)
        if ev["event"] == "error":
            raise RuntimeError(ev)
        elapsed = round(time.monotonic() - t, 3)
        if ev["event"] == "done":
            result = dict(
                name=name,
                wall_s=elapsed,
                req={
                    k: v for k, v in req.items() if not k.endswith(("_paths", "_path"))
                },
                refs=refs,
                mask=mask,
                **ev,
            )
            if mask:
                delta = ImageChops.difference(
                    img.convert("RGBA").resize((size, size), Image.Resampling.LANCZOS),
                    Image.open(png(name)),
                )
                delta.paste(
                    0,
                    (0, 0, size, size),
                    matte.resize((size, size), Image.Resampling.BILINEAR).point(
                        lambda x: 255 if x else 0
                    ),
                )
                result["outside_max"] = max(h for l, h in delta.getextrema())
            print(
                time.strftime("%H:%M:%S"),
                "FINISH",
                name,
                elapsed,
                ev.get("peak_bytes"),
                ev["outputs"],
                flush=True,
            )
            (out / f"{name}.json").write_text(
                json.dumps(result, ensure_ascii=False, indent=2) + "\n"
            )
            return
        print(name, elapsed, ev, flush=True)
    raise RuntimeError(f"Worker stopped ({proc.wait()})")


def main():
    for suite in sys.argv[1:] or ["basic", "compare", "limits", "large"]:
        if suite == "baseline":
            run("default-pond", "pond", compute_precision="default")
        elif suite == "basic":
            for key in ["pond", "spring", "train", "stage"]:
                run(key, key)
            run("mask-edit", "edit", refs=["stage"], mask=True)
            run("alpha", "alpha", transparent=True)
            run("pair", "mix", refs=["spring", "alpha"])
        elif suite == "compare":
            for profile in ["base", "omni"]:
                for key in ["spring", "edit", "poster", "horror"]:
                    run(
                        f"{profile}-{key}",
                        key,
                        512,
                        profile,
                        ["stage"] if key == "edit" else [],
                        reference_size=512,
                    )
            run("return", "pond")
        elif suite == "limits":
            refs = [
                "pond",
                "alpha",
                "train",
                "spring",
                "stage",
                "mask-edit",
                "pair",
                "base-horror",
                "base-poster",
                "omni-spring",
            ]
            for n in (4, 10):
                run("refs-" + str(n), "many", refs=refs[:n])
        elif suite == "large":
            for size in (1536, 2048):
                run(f"gen-{size}", "horror", size)
                run(f"edit-{size}", "edit", size, refs=["stage"])
                run(f"pair-{size}", "mix", size, refs=["spring", "alpha"])
        else:
            raise ValueError(suite)


try:
    main()
finally:
    if proc:
        proc.stdin.close()
        proc.wait(timeout=60)
