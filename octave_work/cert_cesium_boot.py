#!/usr/bin/env python3
"""Certify Cesium startup on two keyless builds with the frozen Octave browser harness."""

import argparse
import hashlib
import json
import math
from pathlib import Path
from statistics import mean, median

from cert_entry import collect, entry_bytes
from octave.evidence import Observation, decide, paired_diffs
from run_octave import MASTER_SEED, funnel, run_tier_b


METRICS = {
    "desktop_4g_first_cesium_draw_ms": 0.40,
    "mobile_4g_tbt_ms": 0.25,
    "mobile_4g_composite_ms": 0.25,
    "composite_ms": 0.25,
    "desktop_4g_first_visible_globe_ms": 0,
}


def engine_bytes(root):
    dist = root / "dist"
    classic = dist / "cesium" / "Cesium.js"
    files = [classic] if classic.is_file() else sorted((dist / "assets").glob("cesium-engine-*.js"))
    if not files:
        raise ValueError(f"No Cesium engine files under {dist}")
    return {
        "files": [str(file.relative_to(dist)) for file in files],
        "raw": sum(file.stat().st_size for file in files),
        "br": sum(file.with_suffix(".js.br").stat().st_size for file in files),
    }


def summarize(samples, metric, cfg):
    observations = [
        Observation(s["block"], s["slot"], s["arm"], s["seed"], s["metrics"][metric])
        for s in samples
    ]
    values = {
        arm: [o.value for o in observations if o.arm == arm]
        for arm in ("A", "B")
    }
    return {
        "mean": {arm: mean(values[arm]) for arm in values},
        "median": {arm: median(values[arm]) for arm in values},
        "min": {arm: min(values[arm]) for arm in values},
        "max": {arm: max(values[arm]) for arm in values},
        "absolute_abba": decide(
            paired_diffs(observations), n_boot=cfg.n_boot, seed=MASTER_SEED
        ).to_dict(),
        "relative_abba": decide(
            paired_diffs(observations, relative=True), n_boot=cfg.n_boot, seed=MASTER_SEED
        ).to_dict(),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", type=Path, required=True)
    parser.add_argument("--candidate", type=Path, required=True)
    parser.add_argument("--boundary-evidence", type=Path, required=True)
    parser.add_argument("--samples", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    evidence = json.loads(args.boundary_evidence.read_text())
    shas = evidence["shas"]
    if set(shas) != {"A", "B"} or not all(
        evidence["boundaries"].get(sha) is True for sha in shas.values()
    ):
        raise ValueError("Both source revisions must pass the package boundaries")
    here = Path(__file__).parent
    frozen = {
        name: hashlib.sha256((here / name).read_bytes()).hexdigest()
        for name in ("bench_gev.mjs", "guards.json", "cutlist.json")
    }
    if frozen != evidence["frozen"]:
        raise ValueError("The benchmark, guards or cutlist changed after preregistration")
    roots = {"A": args.base.resolve(), "B": args.candidate.resolve()}
    sizes = {arm: engine_bytes(root) for arm, root in roots.items()}
    samples = []
    cfg = funnel(8)

    def run(arm):
        def measurement(seed):
            sample = collect(roots[arm], seed, int(evidence["boundaries"][shas[arm]]))
            scenarios = {s["scenario"]: s for s in sample["scenarios"]}
            d4, m4 = scenarios["desktop_4g"], scenarios["mobile_4g"]
            real_draws = all(
                value is not None and math.isfinite(value) and value > 0
                for value in (s["first_cesium_draw_ms"] for s in scenarios.values())
            )
            metrics = {
                "desktop_4g_first_cesium_draw_ms": d4["first_cesium_draw_ms"],
                "desktop_4g_first_visible_globe_ms": d4["first_globe_frame_ms"],
                "mobile_4g_tbt_ms": m4["tbt_ms"],
                "mobile_4g_composite_ms": (
                    m4["fcp_ms"] * 0.15 + m4["cover_hidden_ms"] * 0.3 + m4["tbt_ms"] * 0.15
                ) / 0.6,
                "composite_ms": sample["composite_ms"],
            }
            sample.update(
                arm=arm, seed=seed, slot=len(samples), block=len(samples) // 4,
                metrics=metrics, all_scenarios_real_cesium_draw=real_draws,
            )
            samples.append(sample)
            with args.samples.open("a") as log:
                log.write(json.dumps(sample) + "\n")
            print(
                f"{arm} seed={seed} draw={metrics['desktop_4g_first_cesium_draw_ms']} ms "
                f"mobile_tbt={m4['tbt_ms']:.1f} ms composite={sample['composite_ms']:.2f} "
                f"guards={sample['guards']['passed'] and real_draws}",
                flush=True,
            )
            if not real_draws or not sample["guards"]["passed"]:
                raise RuntimeError(f"Hard guard failed for {arm} seed {seed}: {sample['guards']}")
            return sample["composite_ms"]
        return measurement

    if args.samples.exists():
        raise ValueError("Use a fresh samples file for a certification run")
    exclude_seeds = (0, *evidence.get("excluded_seeds", []))
    result = run_tier_b(run("A"), run("B"), True, cfg, exclude_seeds=exclude_seeds)
    scores = {metric: summarize(samples, metric, cfg) for metric in METRICS}
    checks = {
        metric: (
            scores[metric]["relative_abba"]["mean"] >= threshold
            and scores[metric]["relative_abba"]["p_value"] < 0.05
            and scores[metric]["relative_abba"]["ci_low"] > 0
        )
        for metric, threshold in METRICS.items()
        if threshold
    }
    checks.update(
        desktop_4g_draw_under_1600=scores["desktop_4g_first_cesium_draw_ms"]["mean"]["B"] <= 1600,
        first_visible_globe_no_regression=scores["desktop_4g_first_visible_globe_ms"]["mean"]["B"]
        <= scores["desktop_4g_first_visible_globe_ms"]["mean"]["A"],
        all_runs_pass=(
            len(samples) == 4 * cfg.n_blocks
            and all(s["guards"]["passed"] and s["all_scenarios_real_cesium_draw"] for s in samples)
        ),
    )
    args.out.write_text(json.dumps({
        "verdict": "keep" if all(checks.values()) else "discard",
        "checks": checks,
        "shas": shas,
        "n_blocks": cfg.n_blocks,
        "n_guard_passes": sum(s["guards"]["passed"] and s["all_scenarios_real_cesium_draw"] for s in samples),
        "seeds": result.seeds,
        "frozen": frozen,
        "engine_js_bytes": sizes,
        "entry_js_raw_bytes": {arm: entry_bytes(root) for arm, root in roots.items()},
        "scores": scores,
        "worst_guards": {
            arm: {
                "max_heap_mib": max(s["js_heap_used_mb"]
                    for sample in samples if sample["arm"] == arm for s in sample["scenarios"]),
                "max_idle_gpu_fps": max(s["idle_gpu_fps"]
                    for sample in samples if sample["arm"] == arm for s in sample["scenarios"]),
                "min_hud_views": min(s["hud_mounted_views"]
                    for sample in samples if sample["arm"] == arm for s in sample["scenarios"]),
            }
            for arm in roots
        },
    }, indent=2) + "\n")


if __name__ == "__main__":
    main()
