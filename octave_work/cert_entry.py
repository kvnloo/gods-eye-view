#!/usr/bin/env python3
"""Run Stream 1A ABBA on two prebuilt, keyless Vite preview roots."""

import argparse
import hashlib
from html.parser import HTMLParser
import json
import math
from pathlib import Path
import statistics
import subprocess

from run_octave import MASTER_SEED, VIEWS, funnel, run_tier_b
from octave import ConstraintSpec, evaluate_guards
from octave.evidence import Observation, decide, paired_diffs


class EntryScript(HTMLParser):
    def __init__(self):
        super().__init__()
        self.scripts = []

    def handle_starttag(self, tag, attrs):
        if tag != "script":
            return
        attrs = dict(attrs)
        source = attrs.get("src", "")
        if attrs.get("type") == "module" and source.startswith("/assets/"):
            self.scripts.append(source)


def entry_bytes(root):
    dist = root / "dist"
    entry = EntryScript()
    entry.feed((dist / "index.html").read_text())
    if len(entry.scripts) != 1:
        raise ValueError(f"{dist} has {len(entry.scripts)} entry scripts")
    return (dist / entry.scripts[0].lstrip("/")).stat().st_size


def collect(root, seed, boundaries_ok):
    command = [
        "node", str(Path(__file__).with_name("bench_gev.mjs")),
        "--repo-root", str(root), "--seed", str(seed), "--timeout-ms", "45000",
        "--verbose",
    ]
    report = json.loads(subprocess.check_output(command, text=True))
    if not report["ok"]:
        raise RuntimeError(report.get("error", "browser measurement failed"))
    scenarios = {s["scenario"]: s for s in report["scenarios"]}
    if set(scenarios) != {"desktop_local", "desktop_4g", "mobile_4g", "desktop_warm"}:
        raise ValueError("incomplete scenario panel")
    for scenario in scenarios.values():
        scenario["boundaries_ok"] = boundaries_ok
        names = scenario["hud_mounted_view_names"]
        if len(names) != len(VIEWS) or set(names) != set(VIEWS):
            raise ValueError(f"changed HUD views in {scenario['scenario']}: {names}")
    frame = scenarios["desktop_4g"]["first_globe_frame_ms"]
    if frame is None or not math.isfinite(frame) or frame <= 0:
        raise ValueError("missing desktop_4g globe frame")
    report["guards"] = evaluate_guards(
        SPECS,
        {
            "tier_s": [scenarios["desktop_local"], scenarios["desktop_4g"]],
            "tier_b": list(scenarios.values()),
        },
    ).to_dict()
    report["first_globe_frame_ms"] = scenarios["desktop_4g"]["first_globe_frame_ms"]
    report["first_cesium_draw_ms"] = scenarios["desktop_4g"]["first_cesium_draw_ms"]
    return report


SPECS = [
    ConstraintSpec.from_dict(spec)
    for spec in json.loads(Path(__file__).with_name("guards.json").read_text())
]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", type=Path, required=True)
    parser.add_argument("--candidate", type=Path, required=True)
    parser.add_argument("--base-sha", required=True)
    parser.add_argument("--candidate-sha", required=True)
    parser.add_argument("--boundary-evidence", type=Path, required=True)
    parser.add_argument("--samples", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--calibration", type=Path, required=True)
    args = parser.parse_args()

    boundaries = json.loads(args.boundary_evidence.read_text())
    shas = {"A": args.base_sha, "B": args.candidate_sha}
    sizes = {arm: entry_bytes(root) for arm, root in (("A", args.base), ("B", args.candidate))}
    if set(boundaries) != set(shas.values()):
        raise ValueError("boundary evidence does not match the two source revisions")
    samples = []

    def run(arm, root):
        def measure(seed):
            sample = collect(root, seed, boundaries[shas[arm]])
            sample.update(arm=arm, seed=seed, slot=len(samples), block=len(samples) // 4)
            samples.append(sample)
            with args.samples.open("a") as stream:
                stream.write(json.dumps(sample) + "\n")
            print(f"{arm} seed={seed} frame={sample['first_globe_frame_ms']:.1f}ms "
                  f"composite={sample['composite_ms']:.2f}ms guard={sample['guards']['passed']}", flush=True)
            if not sample["guards"]["passed"]:
                raise RuntimeError([guard for guard in sample["guards"]["outcomes"] if not guard["passed"]])
            return sample["composite_ms"]
        return measure

    def summarize(metric):
        if any(s[metric] is None for s in samples):
            return None
        by_arm = {arm: [s[metric] for s in samples if s["arm"] == arm] for arm in shas}
        observations = [
            Observation(s["block"], s["slot"], s["arm"], s["seed"], s[metric])
            for s in samples
        ]
        absolute = decide(paired_diffs(observations), n_boot=cfg.n_boot, seed=MASTER_SEED)
        relative = decide(paired_diffs(observations, relative=True), n_boot=cfg.n_boot, seed=MASTER_SEED)
        return {
            "mean": {arm: statistics.mean(values) for arm, values in by_arm.items()},
            "median": {arm: statistics.median(values) for arm, values in by_arm.items()},
            "min": {arm: min(values) for arm, values in by_arm.items()},
            "max": {arm: max(values) for arm, values in by_arm.items()},
            "absolute_abba": absolute.to_dict(),
            "relative_abba": relative.to_dict(),
        }

    cfg = funnel(8)
    result = run_tier_b(run("A", args.base), run("B", args.candidate), True, cfg, exclude_seeds=(0,))
    frame = summarize("first_globe_frame_ms")
    aa = json.loads(args.calibration.read_text())
    checks = {
        "aa_globe_frame_rel_diff_le_2pct": aa["relative_diff"] <= 0.02,
        "aa_entry_js_identical": aa["entry_js_raw_bytes"] == sizes["A"],
        "entry_js_raw_bytes_lt_1048576": sizes["B"] < 1_048_576,
        "desktop_4g_first_globe_frame_ms_lt_1200": frame["max"]["B"] < 1200,
        "all_hard_guards_pass": all(s["guards"]["passed"] for s in samples),
        "frame_abba_keep": frame["relative_abba"]["verdict"] == "KEEP",
        "no_certified_composite_regression": result.verdict != "REJECT",
    }
    args.out.write_text(json.dumps({
        "verdict": "KEEP" if all(checks.values()) else "target_missed",
        "checks": checks,
        "aa_calibration": aa,
        "n_blocks": cfg.n_blocks,
        "seeds": result.seeds,
        "shas": shas,
        "guard_spec_sha256": hashlib.sha256(Path(__file__).with_name("guards.json").read_bytes()).hexdigest(),
        "entry_js_raw_bytes": sizes,
        "desktop_4g_first_globe_frame_ms": frame,
        "desktop_4g_first_cesium_draw_ms": summarize("first_cesium_draw_ms"),
        "composite_ms": summarize("composite_ms"),
        "samples": [
            {"arm": s["arm"], "seed": s["seed"], "slot": s["slot"],
             "composite_ms": s["composite_ms"], "first_globe_frame_ms": s["first_globe_frame_ms"],
             "first_cesium_draw_ms": s["first_cesium_draw_ms"],
             "worst_guards": s["guards"]["outcomes"]}
            for s in samples
        ],
    }, indent=2) + "\n")


if __name__ == "__main__":
    main()

