#!/usr/bin/env python3
"""Score the gev-champion-stack-v1 certification (stdlib only).

Reads the per-run JSON written by champion_cert_vm.py (collected under --results, one
sub-directory per VM, or flat) and prints a JSON report plus a Markdown table.

Design (frozen in the LEDGER prereg):
  * bench_gev   — 8 blocks, each G C B B C G (ABBA-nested pairs). Per block an arm's value
                  is the mean of its two runs. Pairs: genesis->champion, base->champion.
  * bench_photoreal 8k — 8 blocks per pair (gc, bc, aa), each A B B A, same statistics as
                  certify_photoreal.paired_result (t95 df7, exact sign-flip permutation).
  * The A/A pair (champion vs champion) calibrates noise: median block drift must be <=3%.
  * Every photoreal run must report a hardware NVIDIA L4 / Vulkan renderer.
"""
from __future__ import annotations

import argparse
import json
import sys
from itertools import product
from pathlib import Path
from statistics import mean, median, stdev

T95 = {1: 12.7062047364, 2: 4.3026527297, 3: 3.1824463053, 4: 2.7764451052, 5: 2.5705818366,
       6: 2.4469118487, 7: 2.3646242516, 8: 2.3060041352, 9: 2.2621571628, 10: 2.2281388520}
GEV_SCENARIO_METRICS = [
    ("desktop_4g", "first_canvas_ms", "4G globe first canvas (ms)"),
    ("desktop_4g", "first_globe_frame_ms", "4G globe first frame (ms)"),
    ("desktop_4g", "first_cesium_draw_ms", "4G Cesium first draw (ms)"),
    ("desktop_4g", "transfer_kb_total", "4G transfer (KB)"),
    ("desktop_local", "first_canvas_ms", "Local globe first canvas (ms)"),
    ("desktop_local", "js_heap_used_mb", "Local JS heap (MB)"),
    ("desktop_local", "idle_gpu_fps", "Local idle FPS"),
    ("desktop_local", "orbit_frame_p95_ms", "Local orbit frame p95 (ms)"),
    ("mobile_4g", "tbt_ms", "Mobile 4G TBT (ms)"),
    ("mobile_4g", "first_canvas_ms", "Mobile 4G first canvas (ms)"),
    ("desktop_warm", "cover_hidden_ms", "Warm cover hidden (ms)"),
]
PHOTO_METRICS = [
    ("first_tile_ms", "8K first tile (ms)"),
    ("settled_ms", "8K full settle (ms)"),
    ("orbit_p95_ms", "8K orbit p95 (ms)"),
    ("idle_gpu_fps", "8K idle FPS"),
    ("js_heap_used_mb", "8K JS heap (MB)"),
]
HIGHER_IS_BETTER = {"idle_gpu_fps"}
VIEWS_KEY = "hud_mounted_view_names"


def paired(deltas_pairs):
    """deltas_pairs: [(control, candidate)] per block -> stats (candidate - control)."""
    n = len(deltas_pairs)
    a_mean = mean(a for a, _ in deltas_pairs)
    b_mean = mean(b for _, b in deltas_pairs)
    deltas = [b - a for a, b in deltas_pairs]
    delta = mean(deltas)
    sd = stdev(deltas) if n > 1 else float("nan")
    margin = T95.get(n - 1, 2.0) * sd / n ** 0.5
    hits = sum(abs(mean(d * s for d, s in zip(deltas, signs))) >= abs(delta) - 1e-9
               for signs in product((-1, 1), repeat=n))
    return {
        "n_blocks": n,
        "control_mean": a_mean,
        "candidate_mean": b_mean,
        "delta": delta,
        "delta_ci95": [delta - margin, delta + margin],
        "change_pct": 100 * (b_mean - a_mean) / a_mean if a_mean else None,
        "ci95_pct": [100 * (delta - margin) / a_mean, 100 * (delta + margin) / a_mean] if a_mean else None,
        "p_value": hits / 2 ** n,
    }


def drift_pct(pairs):
    return 100 * median(2 * abs(b - a) / (a + b) if a + b else 0 for a, b in pairs)


def load_dir(root: Path, sub: str):
    return sorted(p for p in root.rglob("*.json") if p.parent.name == sub)


def read_gev(root: Path):
    runs = {}  # (block, arm) -> [(pos, result)]
    for path in load_dir(root, "gev"):
        rec = json.loads(path.read_text())
        res = rec.get("result")
        if not res or not res.get("ok"):
            continue
        runs.setdefault((rec["block"], rec["arm"]), {})[rec["pos"]] = res
    return runs


def gev_report(runs):
    blocks = sorted({b for b, _ in runs})
    complete = [b for b in blocks if all(len(runs.get((b, a), {})) == 2 for a in ("gen", "base", "champ"))]
    out = {"blocks_complete": complete, "blocks_seen": blocks, "metrics": {}, "guards": {}, "noise": {}}

    def val(block, arm, scenario, key):
        vals = []
        for res in runs[(block, arm)].values():
            sc = {s["scenario"]: s for s in res["scenarios"]}[scenario]
            vals.append(sc[key] if key != "composite_ms" else res["composite_ms"])
        return mean(vals)

    def val_comp(block, arm):
        return mean(res["composite_ms"] for res in runs[(block, arm)].values())

    for scenario, key, label in GEV_SCENARIO_METRICS:
        row = {"label": label, "scenario": scenario, "key": key}
        for name, (ctl, cand) in {"gen_vs_champ": ("gen", "champ"), "base_vs_champ": ("base", "champ")}.items():
            row[name] = paired([(val(b, ctl, scenario, key), val(b, cand, scenario, key)) for b in complete])
        # duplicate-run drift per arm: noise floor from the two replicate runs inside each block
        dup = []
        for arm in ("champ", "base", "gen"):
            pairs = []
            for b in complete:
                r1, r2 = (runs[(b, arm)][p] for p in sorted(runs[(b, arm)]))
                pairs.append(tuple({s["scenario"]: s for s in r["scenarios"]}[scenario][key] for r in (r1, r2)))
            dup.append(drift_pct(pairs))
        row["duplicate_drift_pct"] = dict(zip(("champ", "base", "gen"), dup))
        out["metrics"][f"{scenario}.{key}"] = row
    out["metrics"]["composite_ms"] = {
        "label": "bench_gev composite (ms)",
        **{name: paired([(val_comp(b, ctl), val_comp(b, cand)) for b in complete])
           for name, (ctl, cand) in {"gen_vs_champ": ("gen", "champ"), "base_vs_champ": ("base", "champ")}.items()},
    }
    # guards: any violation in any run of any arm
    for arm in ("gen", "base", "champ"):
        viol = []
        for (b, a), by_pos in runs.items():
            if a != arm:
                continue
            for pos, res in by_pos.items():
                for s in res["scenarios"]:
                    for k in ("console_errors", "page_errors", "failed_local_requests"):
                        if s.get(k):
                            viol.append(f"b{b}p{pos} {s['scenario']} {k}={s[k]}")
                    if not s.get("canvas_non_blank"):
                        viol.append(f"b{b}p{pos} {s['scenario']} canvas blank")
                    if not s.get("hud_interactive_ok"):
                        viol.append(f"b{b}p{pos} {s['scenario']} hud not interactive")
                    if not s.get("cover_dismissed"):
                        viol.append(f"b{b}p{pos} {s['scenario']} cover not dismissed")
        out["guards"][arm] = {"violations": len(viol), "samples": viol[:12]}
    return out


def read_photo(root: Path):
    pairs = {"gc": {}, "bc": {}, "aa": {}}
    for path in load_dir(root, "photo"):
        rec = json.loads(path.read_text())
        if rec.get("result"):
            pairs[rec["pair"]][rec["block"]] = rec["result"]["runs"]
    return pairs


def quality_ok(row):
    sel = row.get("settled_selection")
    after = row.get("canvas_after_idle")
    return bool(sel and sel.get("leafCount") and (sel["width"], sel["height"]) == (7680, 4320)
                and after and (after["w"], after["h"]) == (7680, 4320))


def photo_report(pairs):
    out = {"pairs": {}, "renderers": {}, "aa_drift_pct": {}, "parked_8k": {}}
    renderers = set()
    for name, blocks in pairs.items():
        ok_blocks = sorted(b for b, rows in blocks.items()
                           if len(rows) == 4 and [r["arm"] for r in rows] == list("ABBA"))
        entry = {"blocks": ok_blocks, "metrics": {}}
        parked = {"A": [0, 0], "B": [0, 0]}  # [ok, total]
        for b in ok_blocks:
            for r in blocks[b]:
                renderers.add(str(r.get("gl_renderer")))
                parked[r["arm"]][1] += 1
                parked[r["arm"]][0] += 1 if quality_ok(r) else 0
        out["parked_8k"][name] = {"A_control": parked["A"], "B_candidate": parked["B"]}
        for key, label in PHOTO_METRICS:
            pairs_k, bad = [], []
            for b in ok_blocks:
                rows = blocks[b]
                ctl, cand = [rows[0], rows[3]], [rows[1], rows[2]]
                vals = [r.get(key) for r in ctl + cand]
                if any(v is None for v in vals):
                    bad.append(b)
                    continue
                pairs_k.append((mean(r[key] for r in ctl), mean(r[key] for r in cand)))
            if pairs_k:
                stat = paired(pairs_k)
                stat["label"] = label
                stat["blocks_dropped_for_missing"] = bad
                stat["drift_pct"] = drift_pct(pairs_k)
                entry["metrics"][key] = stat
        out["pairs"][name] = entry
    out["renderers"] = sorted(renderers)
    out["renderer_ok"] = bool(renderers) and all(
        "nvidia" in r.lower() and "l4" in r.lower() and "vulkan" in r.lower()
        and not any(x in r.lower() for x in ("swiftshader", "llvmpipe", "software")) for r in renderers)
    for key, _ in PHOTO_METRICS:
        m = out["pairs"].get("aa", {}).get("metrics", {}).get(key)
        if m:
            out["aa_drift_pct"][key] = m["drift_pct"]
    return out


def read_smoke(root: Path):
    return {p.stem: json.loads(p.read_text()) for p in load_dir(root, "smoke")}


def read_meta(root: Path):
    return [json.loads(p.read_text()) for p in sorted(root.rglob("meta.json"))]


def fmt(v, digits=1):
    return "n/a" if v is None else f"{v:,.{digits}f}"


def pct(s):
    return "n/a (control 0)" if s["change_pct"] is None else f"{s['change_pct']:+.1f}%"


def ci(s):
    return "n/a" if s["ci95_pct"] is None else f"[{s['ci95_pct'][0]:+.1f}, {s['ci95_pct'][1]:+.1f}]%"


def md_table(report) -> str:
    st, g, ph = report["static"], report["gev"], report["photo"]
    rows = ["| Metric | Genesis | Champion | Change | 95% CI (pct of genesis) | p |",
            "|---|---:|---:|---:|---:|---:|"]
    e = {a: st[a]["entry_js_raw_bytes"] for a in ("gen", "base", "champ")}
    c = {a: st[a]["cesium_br"] for a in ("gen", "base", "champ")}
    rows.append(f"| Entry JS raw (B) | {e['gen']:,} | {e['champ']:,} | {100*(e['champ']-e['gen'])/e['gen']:+.1f}% | static | static |")
    rows.append(f"| Cesium Brotli (B) | {c['gen']:,} | {c['champ']:,} | {100*(c['champ']-c['gen'])/c['gen']:+.1f}% | static | static |")
    for key in ("desktop_4g.first_canvas_ms", "desktop_4g.first_cesium_draw_ms", "mobile_4g.tbt_ms"):
        m = g["metrics"].get(key)
        if m:
            s = m["gen_vs_champ"]
            rows.append(f"| {m['label']} | {fmt(s['control_mean'])} | {fmt(s['candidate_mean'])} | {pct(s)} | {ci(s)} | {s['p_value']:.4f} |")
    gc = ph["pairs"].get("gc", {}).get("metrics", {})
    for key, label in PHOTO_METRICS:
        s = gc.get(key)
        if s:
            rows.append(f"| {label} | {fmt(s['control_mean'], 2)} | {fmt(s['candidate_mean'], 2)} | {pct(s)} | {ci(s)} | {s['p_value']:.4f} |")
    pk = ph["parked_8k"].get("gc")
    if pk:
        rows.append(f"| Parked 8K count (runs at 7680x4320 with settled leaves / total) | {pk['A_control'][0]}/{pk['A_control'][1]} | {pk['B_candidate'][0]}/{pk['B_candidate'][1]} | | | |")
    return "\n".join(rows)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--results", type=Path, required=True)
    ap.add_argument("--static", type=Path, required=True, help="static_sizes.json")
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()
    report = {
        "static": json.loads(args.static.read_text()),
        "gev": gev_report(read_gev(args.results)),
        "photo": photo_report(read_photo(args.results)),
        "smoke": read_smoke(args.results),
        "vms": read_meta(args.results),
    }
    report["table"] = md_table(report)
    args.out.write_text(json.dumps(report, indent=1))
    print(report["table"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
