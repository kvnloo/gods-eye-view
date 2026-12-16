#!/usr/bin/env python3
"""Score eight cold-context ABBA blocks from bench_photoreal.mjs."""

import argparse
from collections import Counter
from itertools import product
import json
from pathlib import Path
from statistics import mean, median, stdev


PRIMARY = ("first_tile_ms", "settled_ms")
GUARDS = ("orbit_p95_ms", "idle_gpu_fps", "js_heap_used_mb")
REQUIRED_BLOCKS = 8
T_95_DF7 = 2.3646242516


def blocks(path):
    rows = json.loads(path.read_text())["runs"]
    if len(rows) != 4 * REQUIRED_BLOCKS:
        raise ValueError(f"{path}: expected 32 observations, got {len(rows)}")
    for index in range(REQUIRED_BLOCKS):
        block = rows[index * 4 : index * 4 + 4]
        if [r["arm"] for r in block] != list("ABBA") or any(
            r["block"] != index for r in block
        ):
            raise ValueError(f"{path}: invalid ABBA block {index}")
        yield block[::3], block[1:3]


def paired_means(samples, key):
    return [
        (
            mean(row[key] for row in control),
            mean(row[key] for row in candidate),
        )
        for control, candidate in samples
    ]


def primary_result(samples, aa, key):
    pairs = paired_means(samples, key)
    before, after = (mean(arm) for arm in zip(*pairs))
    deltas = [b - a for a, b in pairs]
    delta = mean(deltas)
    margin = T_95_DF7 * stdev(deltas) / REQUIRED_BLOCKS**0.5
    permutations = product((-1, 1), repeat=REQUIRED_BLOCKS)
    p_value = sum(
        abs(mean(d * sign for d, sign in zip(deltas, signs))) >= abs(delta) - 1e-9
        for signs in permutations
    ) / 2**REQUIRED_BLOCKS
    aa_drift = median(
        2 * abs(b - a) / (a + b) if a + b else 0
        for a, b in paired_means(aa, key)
    )
    return {
        "a_mean_ms": before,
        "b_mean_ms": after,
        "reduction_pct": 100 * (before - after) / before,
        "delta_ci95_ms": [delta - margin, delta + margin],
        "p_value": p_value,
        "aa_median_drift_pct": aa_drift * 100,
    }


def read_quality(row):
    selected = row.get("settled_selection")
    if not selected or not selected["leafCount"]:
        return None
    if (selected["width"], selected["height"]) != (7680, 4320):
        return None
    after_idle = row["canvas_after_idle"]
    if not after_idle or (after_idle["w"], after_idle["h"]) != (7680, 4320):
        return None
    if not selected["selected"] or selected["effectiveError"] > selected["screenSpaceError"]:
        return None
    return selected


def clean(row):
    renderer = row.get("gl_renderer") or ""
    return (
        "NVIDIA L4" in renderer
        and "Vulkan" in renderer
        and row["console_errors"] == 0
        and row["page_errors"] == 0
        and row["tile_failures"] == 0
        and row["interception_failures"] == 0
        and all(row.get(key) is not None for key in PRIMARY)
        and read_quality(row) is not None
    )


def score(samples, aa):
    all_rows = [row for pair in samples + aa for arm in pair for row in arm]
    invalid = [
        {"block": row["block"], "arm": row["arm"], "position": pos,
         "renderer": row.get("gl_renderer"), "first_tile_ms": row.get("first_tile_ms"),
         "settled_ms": row.get("settled_ms"), "errors": row.get("errors")}
        for pos, row in enumerate(all_rows)
        if not clean(row)
    ]
    if any(row.get(key) is None for row in all_rows for key in PRIMARY):
        return {"verdict": "inconclusive", "invalid_rows": invalid}
    metrics = {key: primary_result(samples, aa, key) for key in PRIMARY}
    blocks_by_arm = [
        [row for pair in samples for row in pair[index]] for index in (0, 1)
    ]
    summaries = {
        key: {
            "a_mean": mean(row[key] for row in blocks_by_arm[0]),
            "b_mean": mean(row[key] for row in blocks_by_arm[1]),
            "b_max": max(row[key] for row in blocks_by_arm[1]),
        }
        for key in (*GUARDS, "boot_requests", "boot_bytes")
    }
    # Compare coverage and the actual camera pose, allowing numerical noise
    # from Cesium's conversion to cartographic coordinates.
    reference = read_quality(blocks_by_arm[0][0])
    coverage = Counter(reference["selected"]) if reference else Counter()
    match_quality = all(
        selection is not None
        and reference is not None
        and Counter(selection["selected"]) == coverage
        and selection["screenSpaceError"] == reference["screenSpaceError"]
        and all(
            abs(selection["camera"][key] - reference["camera"][key]) <= tolerance
            for key, tolerance in (
                ("longitude", 1e-8), ("latitude", 1e-8), ("height", 0.05)
            )
        )
        for row in blocks_by_arm[0] + blocks_by_arm[1]
        for selection in (read_quality(row),)
    )
    adequate_noise = all(item["aa_median_drift_pct"] <= 3 for item in metrics.values())
    checks = {
        "valid_runs": not invalid,
        "noise": adequate_noise,
        "latency": all(
            item["reduction_pct"] >= 60 and item["delta_ci95_ms"][1] < 0
            for item in metrics.values()
        ) and metrics["settled_ms"]["b_mean_ms"] < 3500,
        "quality": match_quality,
        "post_orbit_8k": all(
            row["frame_sizes"] and row["frame_sizes"][-1]["size"] == "7680x4320"
            for row in blocks_by_arm[1]
        ),
        "runtime": all(
            summaries[key]["b_max"] <= cap
            and summaries[key]["b_mean"] <= summaries[key]["a_mean"]
            for key, cap in zip(GUARDS, (33, 3, 150))
        ),
    }
    return {
        "verdict": (
            ("keep" if all(checks.values()) else "discard")
            if adequate_noise and not invalid
            else "inconclusive"
        ),
        "checks": checks,
        "invalid_rows": invalid,
        "primary": metrics,
        "runtime": summaries,
        "n": REQUIRED_BLOCKS,
        "control_selected_tiles": len(coverage),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--aa", type=Path, required=True)
    parser.add_argument("--abba", type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(score(list(blocks(args.abba)), list(blocks(args.aa))), indent=2))


if __name__ == "__main__":
    main()
