"""Deterministic synthetic icons for a local training test. No user inputs."""

import json
import math
from pathlib import Path
import sys

from PIL import Image, ImageDraw


def icon(index):
    mask = Image.new("L", (512, 512))
    d = ImageDraw.Draw(mask)
    if index == 0:
        for i in range(10):
            a = 2 * math.pi * i / 10
            x, y = 245 + 105 * math.cos(a), 242 + 105 * math.sin(a)
            d.ellipse((x - 49, y - 49, x + 49, y + 49), fill=255)
        d.ellipse((175, 172, 315, 312), fill=255)
        d.ellipse((206, 203, 284, 281), fill=0)
    elif index == 1:
        d.ellipse((91, 86, 401, 396), fill=255)
        d.ellipse((192, 35, 425, 323), fill=0)
    elif index == 2:
        d.polygon(
            [(85, 226), (242, 80), (402, 226), (359, 226), (359, 390), (133, 390), (133, 226)], fill=255
        )
        d.rectangle((217, 290, 275, 391), fill=0)
        d.rectangle((286, 145, 322, 204), fill=255)
    elif index == 3:
        d.ellipse((103, 100, 316, 313), fill=255)
        d.ellipse((154, 151, 265, 262), fill=0)
        d.polygon([(235, 280), (283, 233), (406, 355), (361, 400)], fill=255)
    elif index == 4:
        for x, y, r in [(158, 265, 79), (244, 219, 101), (339, 268, 76)]:
            d.ellipse((x - r, y - r, x + r, y + r), fill=255)
        d.rectangle((155, 225, 344, 344), fill=255)
    elif index == 5:
        d.rounded_rectangle((70, 142, 419, 359), radius=25, fill=255)
        d.line([(81, 152), (245, 279), (411, 152)], fill=0, width=19)
    elif index == 6:
        d.ellipse((149, 116, 371, 338), outline=255, width=38)
        d.rounded_rectangle((104, 214, 392, 391), radius=25, fill=255)
        d.ellipse((218, 257, 276, 315), fill=0)
        d.rectangle((234, 294, 260, 345), fill=0)
    elif index == 7:
        d.polygon([(89, 266), (409, 266), (340, 354), (156, 354)], fill=255)
        d.polygon([(229, 63), (229, 248), (105, 248)], fill=255)
        d.polygon([(252, 94), (252, 248), (385, 248)], fill=255)
    elif index == 8:
        d.rounded_rectangle((75, 144, 420, 360), radius=30, fill=255)
        d.rectangle((188, 109, 303, 172), fill=255)
        d.ellipse((164, 164, 330, 330), outline=0, width=20)
        d.ellipse((346, 168, 380, 202), fill=0)
    elif index == 9:
        d.ellipse((255, 151, 408, 298), outline=255, width=28)
        d.pieslice((90, 30, 332, 352), start=0, end=180, fill=255)
        d.rectangle((90, 145, 332, 204), fill=255)
        d.rounded_rectangle((81, 369, 393, 388), radius=8, fill=255)
    elif index == 10:
        d.ellipse((79, 86, 280, 287), fill=255)
        d.ellipse((137, 145, 219, 227), fill=0)
        d.polygon(
            [
                (204, 255),
                (250, 209),
                (403, 361),
                (360, 404),
                (326, 371),
                (299, 397),
                (273, 371),
                (299, 345),
                (277, 323),
                (251, 349),
                (227, 325),
                (252, 300),
            ],
            fill=255,
        )
    elif index == 11:
        d.polygon([(87, 192), (238, 192), (319, 119), (319, 366), (238, 293), (87, 293)], fill=255)
        d.arc((116, 100, 406, 380), -44, 44, fill=255, width=29)
    elif index == 12:
        d.ellipse((83, 104, 267, 288), fill=255)
        d.ellipse((221, 104, 405, 288), fill=255)
        d.polygon([(99, 248), (390, 248), (245, 408)], fill=255)
    elif index == 13:
        points = []
        for i in range(10):
            angle = math.pi * i / 5 - math.pi / 2
            r = 174 if i % 2 == 0 else 78
            points.append((245 + r * math.cos(angle), 242 + r * math.sin(angle)))
        d.polygon(points, fill=255)
    else:
        d.pieslice((85, 97, 402, 386), 180, 360, fill=255)
        d.rectangle((230, 221, 254, 352), fill=255)
        d.arc((157, 305, 254, 395), 0, 180, fill=255, width=24)
    result = Image.new("RGB", mask.size, "#e95425")
    result.paste("#192749", (18, 24, 530, 536), mask)
    result.paste("#fff0bf", (0, 0, 512, 512), mask)
    return result


def main(folder):
    folder.mkdir(parents=True)
    objects = [
        "a daisy flower",
        "a crescent moon",
        "a house",
        "a magnifying glass",
        "a cloud",
        "an envelope",
        "a closed padlock",
        "a sailboat",
        "a camera",
        "a coffee cup",
        "a key",
        "a loudspeaker",
        "a heart",
        "a five-pointed star",
        "an umbrella",
    ]
    records = []
    for i, subject in enumerate(objects):
        name = f"{i:02d}.png"
        icon(i).save(folder / name)
        records.append(
            dict(
                file=name,
                caption="taviko, a centered icon of " + subject,
                split="train" if i < 12 else "holdout",
            )
        )
    (folder / "items.json").write_text(json.dumps(records, indent=2), encoding="utf8")
    mask = Image.new("L", (1024, 1024))
    mask.paste(255, (128, 128, 896, 896))
    mask.save(folder / "mask.png")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
