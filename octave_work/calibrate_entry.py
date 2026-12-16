#!/usr/bin/env python3
"""Repeated cold same-build calibration for the signed ABBA paired trial."""

import argparse
import json
from pathlib import Path
import statistics
import subprocess

from cert_entry import entry_bytes


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("root", type=Path)
    cli.add_argument("out", type=Path)
    args = cli.parse_args()
    arms = {"A": [], "B": []}
    sizes = []
    for arm in "ABBA" * 4:
        report = json.loads(subprocess.check_output([
            "node", "bench_gev.mjs", "--repo-root", str(args.root),
            "--scenarios", "desktop_4g", "--seed", "20261216", "--verbose",
        ], text=True))
        sample = report["scenarios"][0]
        value = sample["first_globe_frame_ms"]
        if value is None:
            raise ValueError(f"same-build calibration missed first globe: {sample}")
        arms[arm].append(value)
        sizes.append(entry_bytes(args.root))
    means = {arm: statistics.mean(values) for arm, values in arms.items()}
    args.out.write_text(json.dumps({
        "n_blocks": 4,
        "seed": 20261216,
        "arms_ms": arms,
        "means_ms": means,
        "relative_diff": abs(means["A"] - means["B"]) / statistics.mean(means.values()),
        "entry_js_raw_bytes": sizes[0] if len(set(sizes)) == 1 else None,
    }, indent=2) + "\n")


if __name__ == "__main__":
    main()

