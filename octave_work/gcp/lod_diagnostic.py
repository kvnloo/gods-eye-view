"""Measure all eight blocks after a noisy A/A. This panel cannot award KEEP."""
import argparse
import json
from pathlib import Path
from statistics import mean
import subprocess
import sys

from lod_abba import BENCH, ORDER, compare, validate


def measure(dist, arm):
    cmd = ["node", str(BENCH), "--scenario", "8k", "--dist", str(dist), "--lod-arm", arm]
    result = subprocess.run(cmd, text=True, stdout=subprocess.PIPE, timeout=260, check=True,
                            stderr=subprocess.DEVNULL)
    return json.loads(result.stdout.splitlines()[-1])["runs"][0]


def diagnostic(dist, output):
    blocks = []
    for index in range(8):
        block = []
        for arm in ORDER:
            row = measure(dist, arm)
            print(json.dumps(row), file=output, flush=True)
            validate(row, arm)
            block.append(row)
            if len(block) == 2:
                compare(*block)
        compare(block[3], block[2])
        a, b, c, d = (r["tile_miss_stall_ms"] for r in block)
        blocks.append((mean([a, d]), mean([b, c])))
        print("block", index + 1, a, b, c, d, flush=True, file=sys.stderr)
    control, tpu = map(mean, zip(*blocks))
    return {"blocks": blocks, "control_ms": control, "tpu_ms": tpu,
            "reduction_pct": 100 * (1 - tpu / control), "verdict": "diagnostic"}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    with args.out.open("x") as output:
        print(json.dumps(diagnostic(args.dist, output)))
