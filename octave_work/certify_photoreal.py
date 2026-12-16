#!/usr/bin/env python3
"""Score eight cold-context ABBA blocks from bench_photoreal.mjs."""

import argparse
from collections import Counter
from itertools import product
import json
from math import remainder, tau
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


def paired_result(samples, key):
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
    return {
        "a_mean": before,
        "b_mean": after,
        "reduction_pct": 100 * (before - after) / before if before else None,
        "delta_ci95": [delta - margin, delta + margin],
        "p_value": p_value,
    }


def primary_result(samples, aa, key):
    result = paired_result(samples, key)
    aa_drift = median(
        2 * abs(b - a) / (a + b) if a + b else 0
        for a, b in paired_means(aa, key)
    )
    return {
        "a_mean_ms": result["a_mean"],
        "b_mean_ms": result["b_mean"],
        "reduction_pct": result["reduction_pct"],
        "delta_ci95_ms": result["delta_ci95"],
        "p_value": result["p_value"],
        "aa_median_drift_pct": aa_drift * 100,
    }


def read_quality(row, *, require_after_idle=True):
    selected = row.get("settled_selection")
    if not selected or not selected["leafCount"]:
        return None
    if (selected["width"], selected["height"]) != (7680, 4320):
        return None
    after_idle = row["canvas_after_idle"]
    if require_after_idle and (
        not after_idle or (after_idle["w"], after_idle["h"]) != (7680, 4320)
    ):
        return None
    if not selected["selected"] or selected["effectiveError"] > selected["screenSpaceError"]:
        return None
    return selected


def clean(row, *, require_after_idle=True):
    renderer = row.get("gl_renderer") or ""
    return (
        "NVIDIA L4" in renderer
        and "Vulkan" in renderer
        and row["console_errors"] == 0
        and row["page_errors"] == 0
        and row["tile_failures"] == 0
        and row["interception_failures"] == 0
        and all(row.get(key) is not None for key in PRIMARY)
        and read_quality(row, require_after_idle=require_after_idle) is not None
    )


def same_pose(actual, reference, tolerances):
    for key, tolerance in tolerances:
        delta = actual[key] - reference[key]
        if key in ("longitude", "heading", "pitch", "roll"):
            delta = remainder(delta, tau)
        if abs(delta) > tolerance:
            return False
    return True


def score(samples, aa, *, v2=False):
    all_rows = [row for pair in samples + aa for arm in pair for row in arm]
    invalid = [
        {"block": row["block"], "arm": row["arm"], "position": pos,
         "renderer": row.get("gl_renderer"), "first_tile_ms": row.get("first_tile_ms"),
         "settled_ms": row.get("settled_ms"), "errors": row.get("errors")}
        for pos, row in enumerate(all_rows)
        if not clean(row, require_after_idle=not v2)
    ]
    if any(row.get(key) is None for row in all_rows for key in PRIMARY):
        return {"verdict": "inconclusive", "invalid_rows": invalid}
    metrics = {key: primary_result(samples, aa, key) for key in PRIMARY}
    blocks_by_arm = [
        [row for pair in samples for row in pair[index]] for index in (0, 1)
    ]
    extra = ("post_orbit_idle_gpu_fps",) if v2 else ()
    summaries = {
        key: {
            "a_mean": mean(row[key] for row in blocks_by_arm[0]),
            "b_mean": mean(row[key] for row in blocks_by_arm[1]),
            "b_max": max(row[key] for row in blocks_by_arm[1]),
        }
        for key in (*GUARDS, *extra, "boot_requests", "boot_bytes")
    }
    # Compare coverage and the actual camera pose, allowing numerical noise
    # from Cesium's conversion to cartographic coordinates.
    reference = read_quality(blocks_by_arm[0][0], require_after_idle=not v2)
    coverage = Counter(reference["selected"]) if reference else Counter()
    pose_tolerances = [("longitude", 1e-8), ("latitude", 1e-8), ("height", 0.05)]
    if v2:
        pose_tolerances.extend((angle, 1e-8) for angle in ("heading", "pitch", "roll"))
    match_quality = all(
        selection is not None
        and reference is not None
        and Counter(selection["selected"]) == coverage
        and selection["screenSpaceError"] == reference["screenSpaceError"]
        and same_pose(selection["camera"], reference["camera"], pose_tolerances)
        for row in blocks_by_arm[0] + blocks_by_arm[1]
        for selection in (read_quality(row, require_after_idle=not v2),)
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
    if v2:
        first = metrics["first_tile_ms"]
        settled = metrics["settled_ms"]
        checks["latency"] = (
            first["reduction_pct"] >= 55
            and (settled["b_mean_ms"] <= 3500 or settled["reduction_pct"] >= 60)
            and all(metric["delta_ci95_ms"][1] < 0 for metric in metrics.values())
        )
        runtime_caps = (35, 1, 150, 1)
        checks["runtime"] = summaries["orbit_p95_ms"]["b_mean"] <= 33.4 and all(
            summaries[key]["b_max"] <= cap
            for key, cap in zip((*GUARDS, *extra), runtime_caps)
        )
        checks["post_orbit_8k"] = all(
            row["post_orbit_restore_ms"] is not None
            and row["post_orbit_restore_ms"] >= 0
            and row["frame_sizes"]
            and row["frame_sizes"][-1]["size"] == "7680x4320"
            and row["canvas_after_idle"] is not None
            and (row["canvas_after_idle"]["w"], row["canvas_after_idle"]["h"]) == (7680, 4320)
            for row in blocks_by_arm[1]
        )
    for key, item in summaries.items():
        if v2:
            pair = paired_result(samples, key)
            item.update(delta_ci95=pair["delta_ci95"], p_value=pair["p_value"])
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
    parser.add_argument("--v2", action="store_true", help="Use the Stream 1D v2 preregistered gates")
    args = parser.parse_args()
    print(json.dumps(score(list(blocks(args.abba)), list(blocks(args.aa)), v2=args.v2), indent=2))


if __name__ == "__main__":
    main()
