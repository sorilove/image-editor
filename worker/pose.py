"""CPU-only DWPose. Reads normalized local assets and emits COCO WholeBody landmarks."""

import contextlib
import json
import os
import sys
from pathlib import Path

os.environ["OMP_NUM_THREADS"] = "4"


def offline(event, _args):
    if event in ("socket.connect", "socket.getaddrinfo", "socket.sendto"):
        raise PermissionError("Pose analysis is local")


sys.addaudithook(offline)


def analyze(path):
    import cv2
    import numpy as np
    from rtmlib import Wholebody

    base = Path(__file__).resolve().parents[1] / "models" / "dwpose"
    detector = base / "yolox_l.onnx"
    pose = base / "dw-ll_ucoco_384.onnx"
    if not (detector.is_file() and pose.is_file()):
        raise FileNotFoundError("Install DWPose first")
    cv2.setNumThreads(4)
    frame = cv2.imdecode(np.fromfile(path, dtype=np.uint8), cv2.IMREAD_COLOR)
    h, w = frame.shape[:2]
    engine = Wholebody(
        det=str(detector), pose=str(pose), device="cpu", det_input_size=(640, 640), pose_input_size=(288, 384)
    )
    boxes = engine.det_model(frame)
    people = []
    if len(boxes):
        points, scores = engine.pose_model(frame, bboxes=boxes[:10])
        for xy, conf in zip(points, scores, strict=True):
            data = np.column_stack((xy / [w, h], conf))
            data[(data[:, :2] < 0).any(1) | (data[:, :2] > 1).any(1), 2] = 0
            if len(data) == 133 and np.count_nonzero(data[:17, 2] >= 0.3) >= 3:
                people.append(np.nan_to_num(data).clip(0, 1).round(5).tolist())
    return {"model": "DWPose-384", "format": "coco-wholebody", "width": w, "height": h, "people": people}


if __name__ == "__main__":
    with contextlib.redirect_stdout(sys.stderr):
        result = analyze(sys.argv[1])
    print(json.dumps(result, allow_nan=False))
