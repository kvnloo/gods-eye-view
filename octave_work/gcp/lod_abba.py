"""Run the zoom-dive panel against one prebuilt bench-key dist on Spot L4.

Start a loopback static server and set GEV_BENCH_STATIC_PORT when Vite is absent.
Each entry uses a fresh Chrome process. Stop at a guard failure or eight blocks.
"""
import argparse
import base64
import json
from pathlib import Path
import statistics
import subprocess

BENCH = Path(__file__).resolve().parents[1] / "bench_photoreal.mjs"
ORDER = ("control", "tpu", "tpu", "control")


def validate(row, arm):
    dive = row["zoom_dive"]
    renderer = row["gl_renderer"] or ""
    if "NVIDIA" not in renderer or "L4" not in renderer or "SwiftShader" in renderer:
        raise ValueError("No hardware L4 proof")
    if dive["arm"] != arm or dive["skipLevels"] != (1 if arm == "control" else 2):
        raise ValueError("Wrong LOD arm")
    if abs(dive["height"] - 250) > 1 or not dive["visible"] or not all(
        "/glb/9/" in path for path in dive["visible"]
    ):
        raise ValueError("Missing settled view")
    if not 0 < row["tile_miss_stall_ms"] <= dive["duration_ms"]:
        raise ValueError("Invalid stall timing")
    pixels = base64.b64decode(dive["rgba"], validate=True)
    if len(pixels) != 128 * 72 * 4 or len(set(pixels[::4])) < 4:
        raise ValueError("Blank frame")
    return pixels


def compare(a, b):
    left, right = a["zoom_dive"], b["zoom_dive"]
    x, y = validate(a, "control"), validate(b, "tpu")
    if any(left[k] != right[k] for k in ("visible", "width", "height_px")):
        raise ValueError("Settled geometry or resolution changed")
    if right["sse"] > left["sse"] or right["blank"] > left["blank"]:
        raise ValueError("Coarser detail or more blank frames")
    # Downsampling to RGBA8 can round the same scene one code point apart.
    if any(abs(a - b) > 1 for a, b in zip(x, y)):
        raise ValueError("Settled scene thumbnail changed")


def run(dist, out):
    def measure(arm):
        result = subprocess.run(
            ["node", str(BENCH), "--scenario", "8k", "--dist", str(dist), "--lod-arm", arm],
            capture_output=True, text=True, timeout=260,
        )
        if result.returncode:
            raise RuntimeError(result.stderr[-1000:])
        row = json.loads(result.stdout.splitlines()[-1])["runs"][0]
        print(json.dumps(row), file=out, flush=True)
        validate(row, arm)
        return row

    def stall(rows):
        return statistics.mean(r["tile_miss_stall_ms"] for r in rows)

    aa = [measure("control") for _ in range(2)]
    if abs(stall(aa[:1]) - stall(aa[1:])) / stall(aa) > 0.03:
        raise ValueError("A/A drift exceeds 3%")
    blocks = []
    for _ in range(8):
        a, b = (measure(arm) for arm in ORDER[:2])
        compare(a, b)
        c, d = (measure(arm) for arm in ORDER[2:])
        compare(d, c)
        blocks.append((stall([a, d]), stall([b, c])))
    control, tpu = map(statistics.mean, zip(*blocks))
    reduction = 100 * (1 - tpu / control)
    return {"blocks": blocks, "control_ms": control, "tpu_ms": tpu,
            "reduction_pct": reduction, "verdict": "keep" if reduction >= 12 else "discard"}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    with args.out.open("x") as output:
        print(json.dumps(run(args.dist, output)))
