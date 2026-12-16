#!/usr/bin/env python3
"""Project the verified USACiv Pareto advisor onto every native land hex (float64, CPU, numpy only).

usaciv_pareto_v1.json holds national outputs for the status quo, 4 archetypes and the Pareto front.
This replays each of those policies through the same civ_step in float64 with per-cell accumulators
and writes usaciv_cells_v1.json, keyed by usaciv grid index (row * cols + col). gev-civ bins those
indices into its H3 resolution-4 cells with the same adapter it uses for land cover.

Self-check: the cell replay's national outputs must match the Pareto file's float32 TPU values
(max abs diff <= 1e-5, the Stage-0 civ parity tolerance), or the script fails.

Run: python3 usaciv_cells.py --pareto results/usaciv_pareto_v1.json --out results/usaciv_cells_v1.json
"""
from __future__ import annotations

import argparse
import base64
import json
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import tpu_common as tc  # noqa: E402
import usaciv_lod_jax as civ  # noqa: E402

CELL_KEYS = ("gdp_idx", "co2_idx", "loss_pct", "blackout_frac")
PARITY_TOL = 1e-5


def replay(cells: dict, E: np.ndarray, theta) -> tuple[np.ndarray, np.ndarray]:
    """float64 replay of one policy over every shock: national (S,5) and per-cell (S,4,n) outputs."""
    st = civ.static_arrays(cells, np, np.float64)
    g0 = np.asarray(cells["g0"], np.float64)
    e0 = 0.9 * g0
    fossil0 = np.minimum(np.maximum(e0 - 0.18 * e0 * 0.38, 0.0), 0.95 * e0)
    th = np.asarray(theta, np.float64)
    nat, per = [], []
    for s in range(len(civ.SHOCKS)):
        state = civ.init_state(cells, np, np.float64)
        state |= {"cell_co2": np.zeros(cells["n"]), "cell_loss": np.zeros(cells["n"]), "cell_short": np.zeros(cells["n"])}
        for t in range(civ.YEARS):
            state = civ.civ_step(state, E[s, t], float(t), th, st, np)
        nat.append(civ.civ_outputs(state, st, np))
        per.append(np.stack([state["g"] / g0, state["cell_co2"] / (civ.YEARS * fossil0),
                             100.0 * state["cell_loss"] / (civ.YEARS * g0), state["cell_short"] / civ.YEARS]))
    return np.stack(nat), np.stack(per)


def quantise(values: np.ndarray, lo: float, hi: float) -> str:
    q = np.clip(np.rint((values - lo) / max(hi - lo, 1e-12) * 255.0), 0, 255).astype(np.uint8)
    return base64.b64encode(q.tobytes()).decode()


def project(pareto: dict, world: dict) -> dict:
    cells = civ.derive_cells(world)
    E = civ.disaster_events(cells)
    grid_index = (cells["row"] * cells["cols"] + cells["col"]).astype(int)
    pols = [("status_quo", pareto["status_quo"])]
    pols += [(f"rec:{k}", v) for k, v in pareto["recommendations"].items()]
    pols += [(f"front:{r['id']}", r) for r in pareto["pareto_front"]]
    worst_diff = 0.0
    rows = []
    for pid, rec in pols:
        theta = [rec["policy"][k] for k in civ.POLICY_KEYS]
        nat, per = replay(cells, E, theta)
        for agg, ref in (("mean", nat.mean(0)), ("worst_shock", nat.max(0))):
            want = np.array([rec[agg][k] for k in civ.OUT_KEYS])
            worst_diff = max(worst_diff, float(np.abs(ref - want).max()))
        mean_cell = per.mean(0)  # (4, n) shock-averaged
        mean_cell[2] = per[:, 2].max(0)  # loss: worst shock, matching the advisor objective
        rows.append((pid, rec, mean_cell))
    if worst_diff > PARITY_TOL:
        raise SystemExit(f"cell replay disagrees with usaciv_pareto_v1.json: max abs diff {worst_diff:.3g} > {PARITY_TOL}")
    allv = np.stack([r[2] for r in rows])  # (P, 4, n)
    scale = {k: [float(np.percentile(allv[:, j], 0.5)), float(np.percentile(allv[:, j], 99.5))]
             for j, k in enumerate(CELL_KEYS)}
    qerr = max(float((scale[k][1] - scale[k][0]) / 510.0) for k in CELL_KEYS)
    policies = []
    for pid, rec, v in rows:
        policies.append({
            "id": pid, "policy": rec["policy"], "mean": rec["mean"], "worst_shock": rec["worst_shock"],
            "cells": {k: quantise(v[j], *scale[k]) for j, k in enumerate(CELL_KEYS)},
        })
    return {
        "schema": "gev.usaciv_cells.v1",
        "source": pareto["source"] | {"pareto_schema": pareto["schema"]},
        "horizon": pareto["horizon"],
        "grid": {"cols": cells["cols"], "rows": cells["rows"], "n": int(cells["n"])},
        "grid_index_b64_u16": base64.b64encode(grid_index.astype("<u2").tobytes()).decode(),
        "cell_keys": list(CELL_KEYS),
        "cell_meaning": {
            "gdp_idx": "2050 output / 2026 output in this hex (shock mean)",
            "co2_idx": "cumulative fossil generation / no-policy 2026 rate x 25 (shock mean)",
            "loss_pct": "disaster loss as % of 2026 output per year (worst shock)",
            "blackout_frac": "unserved demand share per year (shock mean)",
        },
        "encoding": {"kind": "uint8 linear, base64, one byte per grid_index entry", "scale": scale,
                     "max_abs_quantisation_error": qerr, "clip": "0.5th..99.5th percentile across all policies"},
        "parity": {"vs": "usaciv_pareto_v1.json national mean and worst_shock", "max_abs_diff": worst_diff,
                   "tolerance": PARITY_TOL, "pass": True},
        "policies": policies,
        "caveat": pareto.get("caveat", ""),
    }


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--pareto", default=str(HERE / "results" / "usaciv_pareto_v1.json"))
    ap.add_argument("--out", default=str(HERE / "results" / "usaciv_cells_v1.json"))
    ap.add_argument("--cache-dir", default=None)
    args = ap.parse_args(argv)
    pareto_path = Path(args.pareto)
    pareto = json.loads(pareto_path.read_text())
    if pareto.get("schema") != "gev.usaciv_pareto.v1":
        raise SystemExit("not a gev.usaciv_pareto.v1 file")
    doc = project(pareto, civ.load_world(args.cache_dir))
    doc["source"]["pareto_sha256"] = tc.sha256_file(pareto_path)
    Path(args.out).write_text(json.dumps(doc, separators=(",", ":")))
    print(json.dumps({"out": args.out, "policies": len(doc["policies"]), "cells": doc["grid"]["n"],
                      "parity": doc["parity"], "quantisation": doc["encoding"]["max_abs_quantisation_error"]}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
