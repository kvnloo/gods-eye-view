#!/usr/bin/env python3
"""Certify Stream 9 (gev-opt-field-lite-sw) n=8 ABBA against control PR #363 (1a5c99253)."""

import argparse
import hashlib
import json
import math
import subprocess
from pathlib import Path
from statistics import mean, median

from cert_entry import collect, entry_bytes
from octave.evidence import Observation, decide, paired_diffs
from run_octave import MASTER_SEED, funnel, run_tier_b

FROZEN_FILES = ("bench_gev.mjs", "guards.json", "cutlist.json")

CORE_METRICS = (
    "desktop_warm_cover_hidden_ms",
    "desktop_warm_first_cesium_draw_ms",
    "desktop_warm_fcp_ms",
    "desktop_warm_tbt_ms",
    "mobile_4g_tbt_ms",
    "mobile_4g_composite_ms",
    "mobile_4g_cover_hidden_ms",
    "mobile_4g_js_heap_mb",
    "desktop_4g_first_cesium_draw_ms",
    "desktop_4g_first_visible_globe_ms",
    "desktop_4g_cover_hidden_ms",
    "composite_ms",
)

EXTRA_METRICS = (
    "mobile_4g_warm_cover_hidden_ms",
    "mobile_4g_warm_first_cesium_draw_ms",
    "mobile_4g_warm_composite_ms",
    "mobile_4g_field_lite_tbt_ms",
    "mobile_4g_field_lite_composite_ms",
    "mobile_4g_field_lite_js_heap_mb",
)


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


def collect_extra(root, seed, scenarios):
    script = Path(__file__).with_name("bench_field_lite_extra.mjs")
    cmd = [
        "node",
        str(script),
        "--repo-root",
        str(root),
        "--seed",
        str(seed),
        "--scenarios",
        ",".join(scenarios),
        "--timeout-ms",
        "45000",
        "--verbose",
    ]
    report = json.loads(subprocess.check_output(cmd, text=True))
    if not report.get("ok"):
        raise RuntimeError(report.get("error", "extra browser measurement failed"))
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", type=Path, required=True)
    parser.add_argument("--candidate", type=Path, required=True)
    parser.add_argument("--boundary-evidence", type=Path, required=True)
    parser.add_argument("--samples", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--blocks", type=int, default=8)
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
        for name in FROZEN_FILES
    }
    if frozen != evidence["frozen"]:
        raise ValueError("The benchmark, guards or cutlist changed after preregistration")

    roots = {"A": args.base.resolve(), "B": args.candidate.resolve()}
    samples = []
    extra_samples = []
    cfg = funnel(args.blocks)

    def run_core(arm):
        def measurement(seed):
            sample = collect(roots[arm], seed, int(evidence["boundaries"][shas[arm]]))
            scenarios = {s["scenario"]: s for s in sample["scenarios"]}
            d4 = scenarios["desktop_4g"]
            m4 = scenarios["mobile_4g"]
            dw = scenarios["desktop_warm"]
            real_draws = all(
                value is not None and math.isfinite(value) and value > 0
                for value in (s["first_cesium_draw_ms"] for s in scenarios.values())
            )
            metrics = {
                "desktop_warm_cover_hidden_ms": dw["cover_hidden_ms"],
                "desktop_warm_first_cesium_draw_ms": dw["first_cesium_draw_ms"],
                "desktop_warm_fcp_ms": dw["fcp_ms"],
                "desktop_warm_tbt_ms": dw["tbt_ms"],
                "mobile_4g_tbt_ms": m4["tbt_ms"],
                "mobile_4g_composite_ms": (
                    m4["fcp_ms"] * 0.15 + m4["cover_hidden_ms"] * 0.3 + m4["tbt_ms"] * 0.15
                ) / 0.6,
                "mobile_4g_cover_hidden_ms": m4["cover_hidden_ms"],
                "mobile_4g_js_heap_mb": m4["js_heap_used_mb"],
                "desktop_4g_first_cesium_draw_ms": d4["first_cesium_draw_ms"],
                "desktop_4g_first_visible_globe_ms": d4["first_globe_frame_ms"],
                "desktop_4g_cover_hidden_ms": d4["cover_hidden_ms"],
                "composite_ms": sample["composite_ms"],
            }
            sample.update(
                arm=arm,
                seed=seed,
                slot=len(samples),
                block=len(samples) // 4,
                metrics=metrics,
                all_scenarios_real_cesium_draw=real_draws,
            )
            samples.append(sample)
            with args.samples.open("a") as log:
                log.write(json.dumps({"suite": "core", **sample}) + "\n")
            print(
                f"[CORE] {arm} seed={seed} dw_cover={dw['cover_hidden_ms']:.1f}ms "
                f"dw_draw={dw['first_cesium_draw_ms']:.1f}ms "
                f"m4_tbt={m4['tbt_ms']:.1f}ms m4_heap={m4['js_heap_used_mb']:.2f}MB "
                f"d4_draw={d4['first_cesium_draw_ms']:.1f}ms "
                f"guards={sample['guards']['passed'] and real_draws}",
                flush=True,
            )
            if not (sample["guards"]["passed"] and real_draws):
                failed = [g for g in sample["guards"]["outcomes"] if not g["passed"]]
                raise RuntimeError(f"core guard failure ({arm}, seed={seed}): {failed}")
            return metrics["desktop_warm_cover_hidden_ms"]

        return measurement

    print(f"=== Running Core n={args.blocks} ABBA (frozen bench_gev.mjs) ===", flush=True)
    exclude_seeds = (0, *evidence.get("excluded_seeds", []))
    core_res = run_tier_b(run_core("A"), run_core("B"), True, cfg, exclude_seeds=exclude_seeds)

    # Extra companion n=8 ABBA for mobile_4g_warm + mobile_4g_field_lite (?fieldLite=1)
    def run_extra(arm):
        def measurement(seed):
            rep = collect_extra(
                roots[arm], seed, ["mobile_4g_warm", "mobile_4g_field_lite"]
            )
            sc = {s["scenario"]: s for s in rep["scenarios"]}
            mw = sc["mobile_4g_warm"]
            mf = sc["mobile_4g_field_lite"]
            metrics = {
                "mobile_4g_warm_cover_hidden_ms": mw["cover_hidden_ms"],
                "mobile_4g_warm_first_cesium_draw_ms": mw["first_cesium_draw_ms"] or mw["cover_hidden_ms"],
                "mobile_4g_warm_composite_ms": mw["composite_ms"],
                "mobile_4g_field_lite_tbt_ms": mf["tbt_ms"],
                "mobile_4g_field_lite_composite_ms": mf["composite_ms"],
                "mobile_4g_field_lite_js_heap_mb": mf["js_heap_used_mb"],
            }
            rec = {
                "suite": "extra",
                "arm": arm,
                "seed": seed,
                "slot": len(extra_samples),
                "block": len(extra_samples) // 4,
                "scenarios": rep["scenarios"],
                "metrics": metrics,
            }
            extra_samples.append(rec)
            with args.samples.open("a") as log:
                log.write(json.dumps(rec) + "\n")
            print(
                f"[EXTRA] {arm} seed={seed} m4_warm_cover={mw['cover_hidden_ms']:.1f}ms "
                f"m4_warm_draw={metrics['mobile_4g_warm_first_cesium_draw_ms']:.1f}ms "
                f"fl_tbt={mf['tbt_ms']:.1f}ms fl_heap={mf['js_heap_used_mb']:.2f}MB "
                f"sw={mw['from_sw_count']}",
                flush=True,
            )
            return metrics["mobile_4g_warm_cover_hidden_ms"]

        return measurement

    print(f"=== Running Extra n={args.blocks} ABBA (mobile_4g_warm + ?fieldLite=1) ===", flush=True)
    run_tier_b(run_extra("A"), run_extra("B"), True, cfg, exclude_seeds=(*exclude_seeds, *core_res.seeds))

    # Offline reload smoke test on candidate B (3 independent seeds)
    print("=== Running Offline Reload Smoke Test (CDP offline: true) on Candidate B ===", flush=True)
    offline_runs = []
    for off_seed in (101, 202, 303):
        rep = collect_extra(roots["B"], off_seed, ["offline_reload"])
        row = rep["scenarios"][0]
        row["seed"] = off_seed
        offline_runs.append(row)
        print(
            f"[OFFLINE] seed={off_seed} cover={row['cover_hidden_ms']:.1f}ms "
            f"blank={row['canvas_non_blank']} views={row['hud_mounted_views']} "
            f"heap={row['js_heap_used_mb']:.2f}MB sw={row['from_sw_count']} "
            f"relief={row['hum_relief_offline_ok']} err={row['console_errors']}/{row['page_errors']}/{row['failed_local_requests']}",
            flush=True,
        )

    core_summary = {m: summarize(samples, m, cfg) for m in CORE_METRICS}
    extra_summary = {m: summarize(extra_samples, m, cfg) for m in EXTRA_METRICS}

    worst_guards = {}
    for arm in ("A", "B"):
        arm_scenarios = [sc for s in samples if s["arm"] == arm for sc in s["scenarios"]]
        worst_guards[arm] = {
            "max_heap_mib": max(sc["js_heap_used_mb"] for sc in arm_scenarios),
            "max_idle_gpu_fps": max(sc["idle_gpu_fps"] for sc in arm_scenarios),
            "min_hud_views": min(sc["hud_mounted_views"] for sc in arm_scenarios),
            "max_console_errors": max(sc["console_errors"] for sc in arm_scenarios),
            "max_page_errors": max(sc["page_errors"] for sc in arm_scenarios),
            "max_failed_local": max(sc["failed_local_requests"] for sc in arm_scenarios),
            "min_non_blank": min(sc["canvas_non_blank"] for sc in arm_scenarios),
        }

    fl_heaps_b = [
        s["metrics"]["mobile_4g_field_lite_js_heap_mb"]
        for s in extra_samples
        if s["arm"] == "B"
    ]
    m4_heaps_b = [
        s["metrics"]["mobile_4g_js_heap_mb"]
        for s in samples
        if s["arm"] == "B"
    ]
    offline_pass = all(
        r["cover_dismissed"] == 1
        and r["canvas_non_blank"] == 1
        and r["hud_mounted_views"] == 10
        and r["console_errors"] == 0
        and r["page_errors"] == 0
        and r["failed_local_requests"] == 0
        and r["hum_relief_offline_ok"] is True
        and r["js_heap_used_mb"] <= 55.0
        for r in offline_runs
    )

    checks = {
        "all_32_core_guards_pass": all(
            s["guards"]["passed"] and s["all_scenarios_real_cesium_draw"]
            for s in samples
        ),
        "desktop_warm_cover_significant": (
            core_summary["desktop_warm_cover_hidden_ms"]["relative_abba"]["ci_low"] > 0.0
            and core_summary["desktop_warm_cover_hidden_ms"]["relative_abba"]["p_value"] < 0.05
        ),
        "desktop_warm_draw_significant": (
            core_summary["desktop_warm_first_cesium_draw_ms"]["relative_abba"]["ci_low"] > 0.0
            and core_summary["desktop_warm_first_cesium_draw_ms"]["relative_abba"]["p_value"] < 0.05
        ),
        "mobile_4g_warm_significant": (
            extra_summary["mobile_4g_warm_cover_hidden_ms"]["relative_abba"]["ci_low"] > 0.0
            and extra_summary["mobile_4g_warm_cover_hidden_ms"]["relative_abba"]["p_value"] < 0.05
        ),
        "mobile_4g_warm_vs_cold_ge_50pct": (
            1.0
            - extra_summary["mobile_4g_warm_cover_hidden_ms"]["mean"]["B"]
            / core_summary["mobile_4g_cover_hidden_ms"]["mean"]["A"]
            >= 0.50
        ),
        "mobile_4g_tbt_improved": (
            core_summary["mobile_4g_tbt_ms"]["relative_abba"]["ci_low"] > 0.0
            and core_summary["mobile_4g_tbt_ms"]["relative_abba"]["p_value"] < 0.05
        ),
        "field_lite_peak_heap_le_55mib": max(fl_heaps_b) <= 55.0 and max(m4_heaps_b) <= 55.0,
        "desktop_4g_no_regression": (
            core_summary["desktop_4g_first_visible_globe_ms"]["relative_abba"]["ci_low"] >= -0.05
            and core_summary["desktop_4g_first_cesium_draw_ms"]["relative_abba"]["ci_low"] >= -0.05
        ),
        "offline_reload_pass": offline_pass,
    }

    receipt = {
        "experiment": "gev-opt-field-lite-sw",
        "shas": shas,
        "frozen": frozen,
        "entry_js_raw_bytes": {arm: entry_bytes(root) for arm, root in roots.items()},
        "n_blocks": args.blocks,
        "n_core_runs": len(samples),
        "n_core_guard_passes": sum(
            1 for s in samples if s["guards"]["passed"] and s["all_scenarios_real_cesium_draw"]
        ),
        "seeds": sorted({s["seed"] for s in samples}),
        "core_metrics": core_summary,
        "extra_metrics": extra_summary,
        "field_lite_peak_heap_mib": {
            "mobile_4g_cold_max": max(m4_heaps_b),
            "mobile_4g_field_lite_max": max(fl_heaps_b),
        },
        "offline_reload_runs": offline_runs,
        "worst_guards": worst_guards,
        "checks": checks,
        "verdict": "keep" if all(checks.values()) else "inconclusive",
    }
    args.out.write_text(json.dumps(receipt, indent=2, sort_keys=True) + "\n")
    print(json.dumps({"verdict": receipt["verdict"], "checks": checks}, indent=2), flush=True)


if __name__ == "__main__":
    main()
