"""Workload 2C: USACiv 25-year policy sweep (pmap x vmap) + MATH-GEV-13 LOD prefetch governor.

Part 1  USACiv hex policy sweep, 2026-2050
  Real public map: kvnloo/usaciv web/data/world.json (MIT, Andrej Karpathy), pinned by commit and
  SHA-256. The 25 km odd-r hex grid gives 4,807 US land cells. Each cell carries GDP, energy demand,
  renewable and fossil capacity, transmission capacity, freight access and resilience capital; a
  national treasury closes the budget. Five policy knobs (renewable build, grid build, freight
  corridors, resilience, tax rate) are swept over 2,048 Sobol policies x 4 climate-shock seeds
  (8,192 worlds), pmapped over chips and vmapped over worlds. Disasters are drawn from a uint32 hash
  so the float64 numpy reference sees the same events. Output: a Pareto advisor table.
  The dynamics are a stylised planning toy with O(1) normalised indices, not a forecast.

Part 2  MATH-GEV-13 LOD governor
  10,000 synthetic camera trajectories (orbit, zoom-dive, pan-sweep, fly-to; 300 frames at 30 fps)
  drive a fluid tile model: visible disk vs requested (prefetch) disk, lens-area reuse, level
  hysteresis, skip-LOD ancestor fallback, a bandwidth backlog queue and a VRAM ceiling. A six-knob
  policy (lookahead, margin, LOD bias, hysteresis, skip-LOD, directional widening) is searched on
  8,000 training trajectories (Sobol + cross-entropy refinement), judged on 2,000 held-out ones, and
  exported as a pure-JS module with float64 golden vectors.
  Stage-1 objective: minimax over camera regimes. Each regime (orbit, zoom-dive, pan-sweep, fly-to)
  gets its own penalised objective with its own quality-loss ceiling, and the search minimises the
  worst regime-to-baseline objective ratio. A policy that wins on the pooled mean by trading away one
  regime (Stage-0: zoom-dive 10.7 -> 19.5) scores worse than the baseline and is never selected.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
import time
import urllib.request
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import tpu_common as tc  # noqa: E402

HERE = Path(__file__).resolve().parent
USACIV_COMMIT = "442ee79e59d1ec7c9fe72f42d0d1137d1fd28e9c"
USACIV_URL = f"https://raw.githubusercontent.com/kvnloo/usaciv/{USACIV_COMMIT}/web/data/world.json"
USACIV_SHA256 = "0a466a717f49933c7cc379ad372ca1871aa5925b9bf8ee68834d9ac1718dccea"
YEARS = 25
START_YEAR = 2026
POLICY_KEYS = ("renewable", "grid", "freight", "resilience", "tax")
OUT_KEYS = ("gdp_npv_idx", "co2_cum_idx", "disaster_loss_pct_gdp", "blackout_frac", "treasury_final_idx")
SHOCKS = ((11, 0.7), (23, 1.0), (37, 1.3), (53, 1.8))  # (hash seed, climate intensity)


# ================================================================================================
# Part 1: USACiv
# ================================================================================================
def load_world(cache_dir: Path | None = None) -> dict:
    cache_dir = Path(cache_dir or HERE / ".cache")
    path = cache_dir / f"usaciv_world_{USACIV_COMMIT[:7]}.json"
    if not path.exists():
        cache_dir.mkdir(parents=True, exist_ok=True)
        with urllib.request.urlopen(USACIV_URL, timeout=60) as r:  # noqa: S310 - pinned public URL
            data = r.read()
        if tc.sha256_bytes(data) != USACIV_SHA256:
            raise ValueError("usaciv world.json SHA-256 mismatch")
        path.write_bytes(data)
    if tc.sha256_file(path) != USACIV_SHA256:
        raise ValueError(f"{path} SHA-256 mismatch")
    return json.loads(path.read_text())


def derive_cells(world: dict) -> dict:
    cols, rows = world["grid"]["cols"], world["grid"]["rows"]
    owner = np.asarray(world["owner"])
    water = np.asarray(world["water"])
    land = (owner >= 0) & (water == 0)
    idx = -np.ones(cols * rows, int)
    cells = np.where(land)[0]
    idx[cells] = np.arange(len(cells))
    col, row = cells % cols, cells // cols
    even = ((1, 0), (0, 1), (-1, 1), (-1, 0), (-1, -1), (0, -1))
    odd = ((1, 0), (1, 1), (0, 1), (-1, 0), (0, -1), (1, -1))
    nb = np.zeros((len(cells), 6), int)
    edge = np.zeros(len(cells), bool)
    for k, (c, r) in enumerate(zip(col, row)):
        offs = odd if r % 2 else even
        for j, (dc, dr) in enumerate(offs):
            cc, rr = c + dc, r + dr
            ok = 0 <= cc < cols and 0 <= rr < rows and idx[rr * cols + cc] >= 0
            nb[k, j] = idx[rr * cols + cc] if ok else k
            edge[k] |= not ok
    pct = {k: np.asarray(v, float)[cells] / 100.0 for k, v in world["pct"].items()}
    x, y = col / (cols - 1), row / (rows - 1)
    elev = np.asarray(world["elev"], float)[cells]
    relief = np.asarray(world["relief"], float)[cells]
    g0 = 0.06 + 3.0 * pct["developed"] + 0.35 * pct["crop"] + 0.08 * pct["pasture"]
    g0 = g0 / g0.mean()
    solar = np.clip(0.45 + 0.35 * y + 0.35 * (1 - x) * (pct["shrub"] + pct["grass"]) + 0.1 * (elev > 1000), 0.3, 1.2)
    wind = np.clip(0.3 + 0.9 * (pct["grass"] + pct["crop"]) * (1 - np.abs(x - 0.45) * 1.6), 0.2, 1.2)
    renew_pot = 0.5 * (solar + wind)
    dev_s = pct["developed"] + 0.5 * pct["developed"][nb].mean(1)
    corridor = 0.2 + dev_s + 0.3 * pct["crop"]
    hurricane = edge * np.clip(y - 0.45, 0, None) * np.clip(x - 0.35, 0, None) * 6
    wildfire = np.clip(0.6 - x, 0, None) * (pct["forest"] + pct["shrub"]) * 2 + 0.1 * (relief >= 2)
    flood = 1.5 * pct["wetland"] + 0.4 * (elev < 50) + 0.15 * pct["crop"] * (np.abs(x - 0.55) < 0.12)
    heat = np.clip(y - 0.4, 0, None) * 0.8
    hazards = np.stack([hurricane, wildfire, flood, heat], 1)
    exposure = hazards.sum(1) + 0.05
    return {
        "n": len(cells), "cols": cols, "rows": rows, "col": col, "row": row, "nb": nb, "edge": edge,
        "g0": g0, "renew_pot": renew_pot, "corridor": corridor / corridor.mean(), "hazards": hazards,
        "exposure": exposure / exposure.mean(), "state": owner[cells],
        "n_grid": cols * rows, "n_states": len(world["states"]),
    }


def _hash_u32(*keys):
    """Deterministic uint32 mix (xorshift-multiply), vectorised; identical in any numpy."""
    h = np.uint32(2166136261) * np.ones(np.broadcast(*keys).shape, np.uint32)
    with np.errstate(over="ignore"):
        for k in keys:
            h = (h ^ np.asarray(k, np.uint32)) * np.uint32(16777619)
            h ^= h >> np.uint32(15)
            h = h * np.uint32(2246822519)
            h ^= h >> np.uint32(13)
    return h


def disaster_events(cells: dict) -> np.ndarray:
    """Severity E[s, t, i] in [0, ~1], spatially clustered by 5x5-hex blocks. float64."""
    block = (cells["col"] // 5) * 1000 + cells["row"] // 5
    base_p = np.array([0.06, 0.05, 0.05, 0.04])
    E = np.zeros((len(SHOCKS), YEARS, cells["n"]))
    for s, (seed, inten) in enumerate(SHOCKS):
        for t in range(YEARS):
            trend = 1.0 + 0.02 * t * inten
            for h in range(4):
                u = _hash_u32(seed, t, h, block) / 4294967296.0
                sev = _hash_u32(seed + 7, t, h, block) / 4294967296.0
                hit = u < base_p[h] * inten * trend
                E[s, t] += hit * (0.3 + 0.7 * sev) * cells["hazards"][:, h]
    return np.minimum(E, 1.5)


def init_state(cells, xp, dt):
    g = xp.asarray(cells["g0"], dt)
    e = 0.9 * g
    z = g * 0.0
    return {"g": g, "R": 0.18 * e, "F": 0.95 * e, "C": 0.4 * g, "K": 0.05 * g, "A": z, "B": xp.asarray(-0.8, dt),
            "npv": xp.asarray(0.0, dt), "co2": xp.asarray(0.0, dt), "loss": xp.asarray(0.0, dt), "bo": xp.asarray(0.0, dt)}


def civ_step(state, E_t, t, theta, static, xp):
    """One year. Pure function over numpy or jax.numpy (same arithmetic, different backend)."""
    r, q, f, s, tx = theta[0], theta[1], theta[2], theta[3], theta[4]
    g, R, F, C, K, A, B = state["g"], state["R"], state["F"], state["C"], state["K"], state["A"], state["B"]
    nb, pot, cor, exp_ = static["nb"], static["renew_pot"], static["corridor"], static["exposure"]
    gm = xp.mean(g)
    tax = 0.16 + 0.12 * tx
    inv_r, inv_q, inv_f, inv_s = 0.05 * r, 0.035 * q, 0.035 * f, 0.025 * s
    spend = (inv_r + inv_q + inv_f + inv_s) * gm
    wr = pot * g
    R = R * 0.99 + inv_r * gm * wr / xp.mean(wr) * 0.9 + 0.004 * g
    C = C * 0.985 + inv_q * gm * g / gm * 1.6
    A = A * 0.97 + inv_f * gm * cor * 2.0
    K = K * 0.98 + inv_s * gm * exp_ * 1.5
    F = F * (0.975 - 0.035 * r)
    e = 0.9 * g * (0.99 ** t)
    cf = 0.38
    u = R * cf + F - e
    for _ in range(4):  # regional transmission: capacity-limited exchange with the 6 hex neighbours
        un = u[nb]
        cap = 0.3 * xp.minimum(C[:, None], C[nb])
        d = (un - u[:, None]) / 7.0
        u = u + xp.sum(cap * d / (cap + xp.abs(d) + 1e-12), axis=1)
    short = xp.maximum(-u, 0.0)
    # national interconnect: pooled surplus covers a grid-quality share of the remaining shortage
    pool = xp.sum(xp.maximum(u, 0.0))
    reach = xp.mean(C) / (xp.mean(C) + 0.6)
    cover = xp.minimum(1.0, reach * pool / (xp.sum(short) + 1e-12))
    short = short * (1.0 - cover)
    bo_frac = xp.sum(short) / xp.sum(e)
    fossil = xp.minimum(xp.maximum(e - R * cf, 0.0), F)
    loss = 0.25 * E_t * g / (1.0 + 4.0 * K / g)
    growth = 0.017 + 0.03 * A / (1.0 + A) - 0.6 * short / e - 0.08 * (tax - 0.16)
    spill = 0.02 * (xp.mean(g[nb], axis=1) - g)
    g = xp.maximum(g * (1.0 + growth) - loss + spill, 0.02)
    B = B * 1.025 + tax * gm - spend - 0.14 * gm - 0.5 * xp.mean(loss)
    disc = 1.03 ** (-t)
    out = {"g": g, "R": R, "F": F, "C": C, "K": K, "A": A, "B": B, "npv": state["npv"] + disc * xp.mean(g),
           "co2": state["co2"] + xp.mean(fossil), "loss": state["loss"] + xp.mean(loss), "bo": state["bo"] + bo_frac}
    if "cell_co2" in state:  # opt-in per-cell accumulators (usaciv_cells.py); the TPU sweep never sets them
        out["cell_co2"] = state["cell_co2"] + fossil
        out["cell_loss"] = state["cell_loss"] + loss
        out["cell_short"] = state["cell_short"] + short / e
    return out


def civ_outputs(state, static, xp):
    g0m = 1.0  # g0 normalised to mean 1
    npv0 = sum(1.03 ** (-t) for t in range(YEARS))
    co2_0 = YEARS * static["co2_year0"]
    return xp.stack([state["npv"] / (npv0 * g0m), state["co2"] / co2_0, 100.0 * state["loss"] / (YEARS * g0m),
                     state["bo"] / YEARS, state["B"] / g0m])


def static_arrays(cells, xp, dt):
    st = {"nb": xp.asarray(cells["nb"]), "renew_pot": xp.asarray(cells["renew_pot"], dt),
          "corridor": xp.asarray(cells["corridor"], dt), "exposure": xp.asarray(cells["exposure"], dt)}
    e0 = 0.9 * cells["g0"]
    st["co2_year0"] = float(np.mean(np.minimum(np.maximum(e0 - 0.18 * e0 * 0.38, 0.0), 0.95 * e0)))
    return st


def civ_reference(cells, theta, E_s) -> np.ndarray:
    """float64 numpy single-world reference (python loop over years)."""
    st = static_arrays(cells, np, np.float64)
    state = init_state(cells, np, np.float64)
    th = np.asarray(theta, np.float64)
    for t in range(YEARS):
        state = civ_step(state, E_s[t], float(t), th, st, np)
    return civ_outputs(state, st, np)


def make_civ_kernel(cells, E):
    jax = tc.jax_mod()
    jnp = jax.numpy
    st = static_arrays(cells, jnp, jnp.float32)
    E32 = jnp.asarray(E, jnp.float32)

    def world(theta, sidx):
        state = init_state(cells, jnp, jnp.float32)

        def body(c, t):
            return civ_step(c, E32[sidx, t], t.astype(jnp.float32), theta, st, jnp), None

        state, _ = jax.lax.scan(body, state, jnp.arange(YEARS))
        return civ_outputs(state, st, jnp)

    return world


def pareto_mask(P: np.ndarray) -> np.ndarray:
    """P (n,k) to be minimised; returns non-dominated mask."""
    n = len(P)
    keep = np.ones(n, bool)
    for i in range(n):
        if not keep[i]:
            continue
        dom = np.all(P <= P[i], 1) & np.any(P < P[i], 1)
        if dom.any():
            keep[i] = False
    return keep


def run_civ(cfg, dev, timings) -> dict:
    jax = tc.jax_mod()
    jnp = jax.numpy
    from scipy.stats import qmc  # noqa: PLC0415

    ndev = jax.local_device_count()
    world = load_world(cfg.get("cache_dir"))
    cells = derive_cells(world)
    E = disaster_events(cells)
    n_pol = cfg["civ_policies"]
    thetas = qmc.Sobol(5, scramble=True, seed=7).random(n_pol)
    thetas[0] = [0.5, 0.5, 0.5, 0.5, 0.5]  # status-quo anchor
    S = len(SHOCKS)
    th_all = np.repeat(thetas, S, 0).astype(np.float32)
    s_all = np.tile(np.arange(S), n_pol).astype(np.int32)
    world_fn = make_civ_kernel(cells, E)
    with jax.default_matmul_precision("highest"):
        sweep = jax.pmap(jax.vmap(world_fn))
        th_sh, s_sh = tc.shard_batch(jnp.asarray(th_all), ndev), tc.shard_batch(jnp.asarray(s_all), ndev)
        t0 = time.perf_counter()
        out1 = tc.block(sweep(th_sh, s_sh))
        timings["civ_first_call_s"] = round(time.perf_counter() - t0, 3)
        steady = []
        for _ in range(cfg["civ_repeats"]):
            t0 = time.perf_counter()
            out2 = tc.block(sweep(th_sh, s_sh))
            steady.append(time.perf_counter() - t0)
    out1 = np.asarray(tc.unshard(out1), np.float64)
    out2 = np.asarray(tc.unshard(out2), np.float64)
    n_worlds = len(th_all)
    timings["civ_steady_s"] = round(float(np.median(steady)), 4)
    timings["civ_worlds_per_s"] = round(n_worlds / float(np.median(steady)), 1)
    timings["civ_cell_years_per_s"] = round(n_worlds * YEARS * cells["n"] / float(np.median(steady)), 0)
    aa = bool(np.array_equal(out1, out2))
    finite = bool(np.isfinite(out1).all())

    # Parity: float64 numpy reference on a spread of worlds.
    pick = np.unique(np.linspace(0, n_worlds - 1, cfg["civ_parity"]).astype(int))
    ref = np.stack([civ_reference(cells, th_all[i].astype(np.float64), E[s_all[i]]) for i in pick])
    diff = np.abs(ref - out1[pick])
    parity = {"n_worlds": int(len(pick)), "max_abs_diff": float(diff.max()),
              "max_abs_diff_by_output": dict(zip(OUT_KEYS, diff.max(0).tolist())), "tolerance": 1e-5,
              "pass": bool(diff.max() <= 1e-5)}

    per_pol = out1.reshape(n_pol, S, len(OUT_KEYS))
    mean = per_pol.mean(1)
    worst = per_pol.max(1)
    feas = (mean[:, 4] >= -1.0) & (worst[:, 3] <= 0.04)
    objs = np.stack([-mean[:, 0], mean[:, 1], worst[:, 2]], 1)
    front = np.zeros(n_pol, bool)
    fi = np.where(feas)[0]
    if len(fi):
        front[fi[pareto_mask(objs[fi])]] = True
    anchor = mean[0]

    def pick_best(score):
        s = np.where(front, score, -np.inf)
        return int(np.argmax(s))

    z = (objs - objs[front].min(0)) / (np.ptp(objs[front], 0) + 1e-12) if front.any() else objs
    picks = {"balanced": pick_best(-z.sum(1)), "growth": pick_best(mean[:, 0]), "climate": pick_best(-mean[:, 1]),
             "resilience": pick_best(-worst[:, 2])} if front.any() else {}

    # Sensitivities d(output)/d(theta) at the picks (forward-mode, averaged over shock seeds).
    sens = {}
    if picks:
        def mean_out(theta):
            return jnp.mean(jnp.stack([world_fn(theta, jnp.int32(s)) for s in range(S)]), 0)
        jf = jax.jit(jax.jacfwd(mean_out))
        with tc.timed(timings, "civ_jacfwd_s"):
            for name, i in picks.items():
                J = np.asarray(jf(jnp.asarray(thetas[i], jnp.float32)), np.float64)
                sens[name] = {o: dict(zip(POLICY_KEYS, J[k].tolist())) for k, o in enumerate(OUT_KEYS)}

    def row(i):
        return {"policy": dict(zip(POLICY_KEYS, thetas[i].tolist())),
                "mean": dict(zip(OUT_KEYS, mean[i].tolist())), "worst_shock": dict(zip(OUT_KEYS, worst[i].tolist()))}

    front_rows = [row(i) | {"id": int(i)} for i in np.where(front)[0]]
    front_rows.sort(key=lambda r: -r["mean"]["gdp_npv_idx"])
    advisor = {
        "schema": "gev.usaciv_pareto.v1",
        "source": {"repo": "kvnloo/usaciv (MIT, Andrej Karpathy)", "commit": USACIV_COMMIT, "file": "web/data/world.json",
                   "sha256": USACIV_SHA256, "grid": f"{cells['cols']}x{cells['rows']} odd-r hex, 25 km radius",
                   "land_cells": cells["n"], "states": cells["n_states"],
                   "note": "gev-civ re-bins to 4,280 H3 res-4 cells; this sweep runs on the 4,807 native usaciv land hexes"},
        "horizon": {"start": START_YEAR, "end": START_YEAR + YEARS - 1, "steps": YEARS},
        "policy_keys": list(POLICY_KEYS), "output_keys": list(OUT_KEYS),
        "shocks": [{"seed": s, "climate_intensity": k} for s, k in SHOCKS],
        "feasibility": {"treasury_final_idx_min": -1.0, "worst_shock_blackout_frac_max": 0.04},
        "objectives": ["max mean gdp_npv_idx", "min mean co2_cum_idx", "min worst-shock disaster_loss_pct_gdp"],
        "n_policies": n_pol, "n_worlds": n_worlds, "n_feasible": int(feas.sum()), "n_front": int(front.sum()),
        "status_quo": row(0),
        "recommendations": {k: row(i) | {"id": i, "vs_status_quo": dict(zip(OUT_KEYS, (mean[i] - anchor).tolist()))}
                            for k, i in picks.items()},
        "sensitivities": sens, "pareto_front": front_rows,
        "caveat": "Stylised planning toy on real usaciv geography; indices are relative, not forecasts.",
        "device": {"kind": dev["device_kind"], "count": dev["device_count"]},
    }
    return {"advisor": advisor, "parity": parity, "aa_identical": aa, "finite": finite, "n_worlds": n_worlds,
            "land_cells": cells["n"]}


# ================================================================================================
# Part 2: LOD governor (MATH-GEV-13)
# ================================================================================================
LOD = {"dt": 1.0 / 30.0, "frames": 300, "H0": 20000.0, "k_vis": 0.6, "N0": 120.0, "B": 16.0, "Vcap": 400.0}
LOD_KEYS = ("lookahead_s", "margin", "lod_bias", "hysteresis", "skip_lod", "dir_widen")
LOD_LO = np.array([0.0, 0.0, -1.0, 0.0, 0.0, 0.0])
LOD_HI = np.array([1.5, 0.6, 0.5, 0.8, 1.0, 1.0])
LOD_BASELINE = np.zeros(6)  # no prefetch, no skip-LOD, no hysteresis: Cesium-default-like
TRAJ_TYPES = ("orbit", "zoom_dive", "pan_sweep", "fly_to")
LOD_QUAL_CEIL = 0.35  # mean quality loss (levels) allowed per regime before the 200x penalty
POOLED_TIEBREAK = 0.01  # weight of the pooled objective ratio inside the minimax score


def make_trajectories(n: int, seed: int, frames: int | None = None) -> dict:
    """float64 per-frame camera (dx, dy, h, vx, vy); dx/dy = displacement since last frame (km)."""
    T = frames or LOD["frames"]
    dt = LOD["dt"]
    rng = np.random.default_rng(seed)
    kind = rng.integers(0, 4, n)
    t = np.arange(T) * dt
    dur = T * dt
    P = np.zeros((n, T, 2))
    H = np.zeros((n, T))

    def logu(lo, hi, size):
        return np.exp(rng.uniform(np.log(lo), np.log(hi), size))

    for i in range(n):
        jit_a, jit_f, jit_p = rng.uniform(0.0, 0.12), rng.uniform(0.2, 1.2), rng.uniform(0, 2 * np.pi)
        jitter = 1.0 + jit_a * np.sin(2 * np.pi * jit_f * t + jit_p)
        k = kind[i]
        if k == 0:  # orbit
            h = logu(0.5, 80.0, 1)[0]
            Ro, w, ph = h * rng.uniform(0.5, 3.0), rng.uniform(0.15, 1.0) * rng.choice([-1, 1]), rng.uniform(0, 2 * np.pi)
            P[i] = np.stack([Ro * np.cos(w * t + ph), Ro * np.sin(w * t + ph)], 1)
            H[i] = h * jitter
        elif k == 1:  # zoom-dive
            h0, h1 = logu(2000.0, 15000.0, 1)[0], logu(0.3, 5.0, 1)[0]
            ease = 0.5 - 0.5 * np.cos(np.pi * t / dur)
            H[i] = h0 * (h1 / h0) ** ease * (1.0 + 0.3 * (jitter - 1.0))
            ang = rng.uniform(0, 2 * np.pi)
            drift = np.cumsum(H[i] * rng.uniform(0.0, 0.3) * dt)
            P[i] = np.stack([drift * np.cos(ang), drift * np.sin(ang)], 1)
        elif k == 2:  # pan-sweep
            h = logu(0.5, 200.0, 1)[0]
            sp, ang, curv = h * rng.uniform(0.2, 1.5), rng.uniform(0, 2 * np.pi), rng.uniform(-0.4, 0.4)
            a = ang + curv * t
            P[i] = np.cumsum(np.stack([sp * np.cos(a), sp * np.sin(a)], 1) * dt, 0)
            H[i] = h * jitter
        else:  # fly-to
            D = logu(50.0, 3000.0, 1)[0]
            h_end = logu(0.5, 20.0, 1)[0]
            ang = rng.uniform(0, 2 * np.pi)
            s = t / dur
            s = s * s * (3 - 2 * s)
            P[i] = np.stack([D * s * np.cos(ang), D * s * np.sin(ang)], 1)
            H[i] = (h_end + 0.5 * D * np.sin(np.pi * s) ** 1.5) * (1.0 + 0.2 * (jitter - 1.0))
    dP = np.diff(P, axis=1, prepend=P[:, :1])
    V = dP / dt
    V[:, 0] = 0.0
    X = np.concatenate([dP, H[..., None], V], -1)  # (n,T,5)
    return {"X": X, "kind": kind}


def _lens(dx, dy, r1, r2, xp):
    """Area of intersection of two discs (centres dx,dy apart)."""
    d = xp.sqrt(dx * dx + dy * dy)
    dd = xp.maximum(d, 1e-9)
    r1s, r2s = xp.maximum(r1, 1e-9), xp.maximum(r2, 1e-9)
    c1 = xp.clip((dd * dd + r1s * r1s - r2s * r2s) / (2 * dd * r1s), -1.0, 1.0)
    c2 = xp.clip((dd * dd + r2s * r2s - r1s * r1s) / (2 * dd * r2s), -1.0, 1.0)
    k = (-dd + r1s + r2s) * (dd + r1s - r2s) * (dd - r1s + r2s) * (dd + r1s + r2s)
    part = r1s * r1s * xp.arccos(c1) + r2s * r2s * xp.arccos(c2) - 0.5 * xp.sqrt(xp.maximum(k, 0.0))
    rmin = xp.minimum(r1, r2)
    full = math.pi * rmin * rmin
    return xp.where(d >= r1 + r2, 0.0, xp.where(d <= xp.abs(r1 - r2), full, part))


def lod_init(x0, theta, xp):
    """State: prev request centre relative to camera (qx,qy), prev request radius, level, backlog, accumulators."""
    z = x0[..., 0] * 0.0
    lvl = xp.log2(LOD["H0"] / x0[..., 2]) + theta[2]
    return (z, z, z, lvl, z, z, z, z, z, z)


def lod_step(state, x, theta, xp):
    qx, qy, Rp, lam_p, Q, a_stall, a_q, a_vram, a_bw, a_qual = state
    tau, m, b, eta, sig, wdir = theta[0], theta[1], theta[2], theta[3], theta[4], theta[5]
    dxp, dyp, h, vx, vy = x[..., 0], x[..., 1], x[..., 2], x[..., 3], x[..., 4]
    dt, N0, Bf, Vcap = LOD["dt"], LOD["N0"], LOD["B"], LOD["Vcap"]
    r = LOD["k_vis"] * h
    ell = xp.log2(LOD["H0"] / h)
    tgt = ell + b
    gap = tgt - lam_p
    lam = lam_p + xp.sign(gap) * xp.maximum(xp.abs(gap) - eta, 0.0)
    reuse = xp.maximum(1.0 - xp.abs(lam - lam_p), 0.0)
    dens = N0 / (math.pi * r * r) * 4.0 ** (lam - ell)
    # previous request disk, relative to the current camera
    px, py = qx - dxp, qy - dyp
    speed = xp.sqrt(vx * vx + vy * vy)
    nqx, nqy = tau * vx, tau * vy
    R = r * (1.0 + m) + wdir * tau * speed
    new = dens * (math.pi * R * R - _lens(nqx - px, nqy - py, R, Rp, xp) * reuse)
    vis_tiles = dens * math.pi * r * r
    vis_new = dens * (math.pi * r * r - _lens(-px, -py, r, Rp, xp) * reuse)
    bw_eff = Bf * (1.0 - 0.5 * xp.minimum(1.0, Q / (10.0 * Bf)))
    stall_ms = 1000.0 * dt * xp.minimum(4.0, (1.0 - 0.8 * sig) * vis_new / bw_eff)
    Qn = xp.maximum(Q + new - Bf, 0.0)
    resident = dens * math.pi * R * R * (1.0 + sig / 3.0)
    vram_over = xp.maximum(resident - Vcap, 0.0) / Vcap
    qual = xp.maximum(ell - lam, 0.0) + 0.5 * sig * vis_new / vis_tiles
    return (nqx, nqy, R, lam, Qn, a_stall + stall_ms, a_q + Qn, a_vram + (vram_over > 0) * 1.0,
            a_bw + new, a_qual + qual)


def lod_summary(state, T, xp):
    _, _, _, _, Qf, a_stall, a_q, a_vram, a_bw, a_qual = state
    return xp.stack([a_stall / T, a_vram / T, a_qual / T, a_bw / T, a_q / T, Qf])


LOD_OUT = ("stall_ms_per_frame", "vram_over_frac", "quality_loss_levels", "tiles_per_frame", "mean_backlog", "final_backlog")


def lod_objective(s, xp):
    """Penalised objective (lower is better) from per-trajectory summary means."""
    return (s[0] + 200.0 * xp.maximum(s[1] - 0.01, 0.0) + 200.0 * xp.maximum(s[2] - LOD_QUAL_CEIL, 0.0)
            + 0.5 * xp.maximum(s[4] / LOD["B"] - 5.0, 0.0))


def regime_weights(kind: np.ndarray) -> np.ndarray:
    """(n, R) averaging weights: column r is 1/n_r on trajectories of regime r, else 0."""
    W = (np.asarray(kind)[:, None] == np.arange(len(TRAJ_TYPES))[None]).astype(np.float64)
    counts = W.sum(0)
    if (counts == 0).any():
        missing = [TRAJ_TYPES[r] for r in np.where(counts == 0)[0]]
        raise ValueError(f"trajectory set has no {missing} regime; minimax objective undefined")
    return W / counts


# Layout of one per-policy evaluation row: pooled summary means, pooled objective, per-regime objectives.
COL_POOLED_OBJ = 6
COL_REGIME_OBJ = slice(7, 7 + len(TRAJ_TYPES))


def minimax_score(rows: np.ndarray, base_row: np.ndarray) -> np.ndarray:
    """Worst regime objective relative to the baseline policy, plus a small pooled tie-break.

    1.0 + POOLED_TIEBREAK is the baseline itself. Any policy that makes some regime worse than the
    baseline scores above 1.0 in that term, so it can only be chosen over the baseline if it is
    no worse in every regime.
    """
    rows = np.atleast_2d(rows)
    base_r = np.maximum(base_row[COL_REGIME_OBJ], 1e-9)
    ratio = rows[:, COL_REGIME_OBJ] / base_r
    return ratio.max(1) + POOLED_TIEBREAK * rows[:, COL_POOLED_OBJ] / max(base_row[COL_POOLED_OBJ], 1e-9)


def lod_reference(X: np.ndarray, theta) -> np.ndarray:
    """float64 numpy reference, vectorised over trajectories, python loop over frames."""
    th = np.asarray(theta, np.float64)
    st = lod_init(X[:, 0], th, np)
    for t in range(X.shape[1]):
        st = lod_step(st, X[:, t], th, np)
    return lod_summary(st, X.shape[1], np).T  # (n, 6)


def make_lod_kernel():
    jax = tc.jax_mod()
    jnp = jax.numpy

    def one(theta, X):  # X (T,5)
        st = lod_init(X[0], theta, jnp)
        st, _ = jax.lax.scan(lambda c, x: (lod_step(c, x, theta, jnp), None), st, X)
        return lod_summary(st, X.shape[0], jnp)

    def per_policy(theta, Xs, W):  # pooled means, pooled objective, per-regime objectives
        s = jax.vmap(one, in_axes=(None, 0))(theta, Xs)
        m = s.mean(0)
        mr = W.T @ s  # (R, 6) per-regime means
        jr = jax.vmap(lambda v: lod_objective(v, jnp))(mr)
        return jnp.concatenate([m, lod_objective(m, jnp)[None], jr])

    return one, per_policy


def run_lod(cfg, dev, timings) -> dict:
    jax = tc.jax_mod()
    jnp = jax.numpy
    from scipy.stats import qmc  # noqa: PLC0415

    ndev = jax.local_device_count()
    ntr, nho = cfg["lod_train"], cfg["lod_holdout"]
    tr = make_trajectories(ntr, seed=2026, frames=cfg["lod_frames"])
    ho = make_trajectories(nho, seed=777_001, frames=cfg["lod_frames"])
    Xtr = jnp.asarray(tr["X"], jnp.float32)
    Wtr = jnp.asarray(regime_weights(tr["kind"]), jnp.float32)
    one, per_policy = make_lod_kernel()
    batch_eval = jax.pmap(jax.vmap(per_policy, in_axes=(0, None, None)), in_axes=(0, None, None))

    def evaluate(thetas):
        n = len(thetas)
        pad = (-n) % ndev
        th = np.concatenate([thetas, thetas[:pad]]) if pad else thetas
        out = batch_eval(tc.shard_batch(jnp.asarray(th, jnp.float32), ndev), Xtr, Wtr)
        return np.asarray(tc.unshard(out), np.float64)[:n]

    sob = LOD_LO + (LOD_HI - LOD_LO) * qmc.Sobol(6, scramble=True, seed=11).random(cfg["lod_candidates"])
    sob[0] = LOD_BASELINE
    t0 = time.perf_counter()
    res = evaluate(sob)
    timings["lod_sweep_first_s"] = round(time.perf_counter() - t0, 3)
    t0 = time.perf_counter()
    res_rerun = evaluate(sob)
    timings["lod_sweep_steady_s"] = round(time.perf_counter() - t0, 3)
    timings["lod_traj_policy_evals_per_s"] = round(len(sob) * ntr / max(timings["lod_sweep_steady_s"], 1e-9), 0)
    aa = bool(np.array_equal(res, res_rerun))
    base_row = res[0]  # sob[0] is LOD_BASELINE
    allth, allres = [sob], [res]
    rng = np.random.default_rng(5)
    with tc.timed(timings, "lod_cem_s"):
        for _ in range(cfg["lod_cem_rounds"]):
            th_all, r_all = np.concatenate(allth), np.concatenate(allres)
            score = minimax_score(r_all, base_row)
            elite = th_all[np.argsort(score, kind="stable")[: max(4, cfg["lod_cem_samples"] // 8)]]
            mu, sd = elite.mean(0), np.maximum(elite.std(0), (LOD_HI - LOD_LO) * 0.01)
            cand = np.clip(mu + sd * rng.standard_normal((cfg["lod_cem_samples"], 6)), LOD_LO, LOD_HI)
            allth.append(cand)
            allres.append(evaluate(cand))
    th_all, r_all = np.concatenate(allth), np.concatenate(allres)
    score = minimax_score(r_all, base_row)
    ibest = int(np.argmin(score))
    best = th_all[ibest]

    # held-out evaluation on device, per trajectory, then float64 parity on a subset
    Xho = jnp.asarray(ho["X"], jnp.float32)
    per_traj = jax.jit(jax.vmap(one, in_axes=(None, 0)))
    s_base = np.asarray(per_traj(jnp.asarray(LOD_BASELINE, jnp.float32), Xho), np.float64)
    s_best = np.asarray(per_traj(jnp.asarray(best, jnp.float32), Xho), np.float64)
    k = min(cfg["lod_parity"], nho)
    ref_base, ref_best = lod_reference(ho["X"][:k], LOD_BASELINE), lod_reference(ho["X"][:k], best)
    rel = np.abs(np.concatenate([ref_base - s_base[:k], ref_best - s_best[:k]])) / (np.abs(np.concatenate([ref_base, ref_best])) + 1.0)

    def agg(s, mask=None):
        s = s if mask is None else s[mask]
        d = dict(zip(LOD_OUT, s.mean(0).tolist()))
        d["p95_stall_ms_per_frame"] = float(np.percentile(s[:, 0], 95))
        d["objective"] = float(lod_objective(s.mean(0), np))
        return d

    holdout = {"baseline": agg(s_base), "optimised": agg(s_best),
               "by_type": {name: {"baseline": agg(s_base, ho["kind"] == j), "optimised": agg(s_best, ho["kind"] == j)}
                           for j, name in enumerate(TRAJ_TYPES)}}
    b0, b1 = holdout["baseline"]["stall_ms_per_frame"], holdout["optimised"]["stall_ms_per_frame"]
    holdout["stall_reduction_pct"] = float(100 * (b0 - b1) / max(b0, 1e-12))
    gate = {name: {"baseline_objective": holdout["by_type"][name]["baseline"]["objective"],
                   "optimised_objective": holdout["by_type"][name]["optimised"]["objective"],
                   "quality_loss_levels": holdout["by_type"][name]["optimised"]["quality_loss_levels"],
                   "vram_over_frac": holdout["by_type"][name]["optimised"]["vram_over_frac"]}
            for name in TRAJ_TYPES}
    for g in gate.values():
        g["pass"] = bool(g["optimised_objective"] <= g["baseline_objective"])
    holdout["regime_gate"] = {"rule": "optimised objective <= baseline objective in every regime (held-out)",
                              "quality_ceiling_per_regime": LOD_QUAL_CEIL, "regimes": gate,
                              "worst_ratio": float(max(g["optimised_objective"] / max(g["baseline_objective"], 1e-12)
                                                       for g in gate.values())),
                              "pass": bool(all(g["pass"] for g in gate.values()))}
    return {"best": best, "holdout": holdout, "aa_identical": aa,
            "parity": {"n_traj": k, "max_rel_diff": float(rel.max()), "tolerance": 5e-4, "pass": bool(rel.max() <= 5e-4)},
            "n_evaluated": len(th_all), "search_objective": "minimax_regime_ratio",
            "train_best_score": float(score[ibest]), "train_baseline_score": float(score[0]),
            "train_best_regime_objectives": dict(zip(TRAJ_TYPES, r_all[ibest, COL_REGIME_OBJ].tolist())),
            "train_baseline_regime_objectives": dict(zip(TRAJ_TYPES, base_row[COL_REGIME_OBJ].tolist())),
            "train_best_objective": float(r_all[ibest, COL_POOLED_OBJ]),
            "train_baseline_objective": float(base_row[COL_POOLED_OBJ])}


JS_TEMPLATE = """// Generated by octave_work/tpu/usaciv_lod_jax.py (MATH-GEV-13). Do not edit by hand.
// Pure ES module, no dependencies. Policy searched on {ntr} synthetic camera trajectories on {device};
// held-out tile-miss stall {b0:.3f} -> {b1:.3f} ms/frame ({red:.1f}% lower) under the VRAM/bandwidth ceiling.
// Minimax over camera regimes: held-out objective no worse than baseline in every regime ({gate}).

export const LOD_MODEL = Object.freeze({model});

export const LOD_POLICY = Object.freeze({policy});

export const LOD_BASELINE = Object.freeze({baseline});

/** Per-frame decision: which level to hold and where/how wide to prefetch. */
export function lodDecision({{ height, vx = 0, vy = 0, prevLevel = null }}, p = LOD_POLICY) {{
  const ell = Math.log2(LOD_MODEL.H0 / height);
  const target = ell + p.lod_bias;
  let level = target;
  if (prevLevel !== null) {{
    const gap = target - prevLevel;
    level = prevLevel + Math.sign(gap) * Math.max(Math.abs(gap) - p.hysteresis, 0);
  }}
  const visibleRadius = LOD_MODEL.k_vis * height;
  const speed = Math.hypot(vx, vy);
  return {{
    level,
    prefetchOffset: {{ x: p.lookahead_s * vx, y: p.lookahead_s * vy }},
    requestRadius: visibleRadius * (1 + p.margin) + p.dir_widen * p.lookahead_s * speed,
    visibleRadius,
    skipLodFraction: p.skip_lod,
  }};
}}

function lens(dx, dy, r1, r2) {{
  const d = Math.hypot(dx, dy);
  if (d >= r1 + r2) return 0;
  if (d <= Math.abs(r1 - r2)) return Math.PI * Math.min(r1, r2) ** 2;
  const c1 = Math.min(1, Math.max(-1, (d * d + r1 * r1 - r2 * r2) / (2 * d * r1)));
  const c2 = Math.min(1, Math.max(-1, (d * d + r2 * r2 - r1 * r1) / (2 * d * r2)));
  const k = (-d + r1 + r2) * (d + r1 - r2) * (d - r1 + r2) * (d + r1 + r2);
  return r1 * r1 * Math.acos(c1) + r2 * r2 * Math.acos(c2) - 0.5 * Math.sqrt(Math.max(k, 0));
}}

/** Fluid tile model. frames: [[dx, dy, height, vx, vy], ...]. Returns mean per-frame metrics. */
export function simulateStall(frames, p = LOD_POLICY) {{
  const {{ dt, N0, B, Vcap, k_vis, H0 }} = LOD_MODEL;
  let qx = 0, qy = 0, Rp = 0, lamP = Math.log2(H0 / frames[0][2]) + p.lod_bias, Q = 0;
  let stall = 0, vram = 0, qual = 0, tiles = 0, backlog = 0;
  for (const [dxp, dyp, h, vx, vy] of frames) {{
    const r = k_vis * h;
    const ell = Math.log2(H0 / h);
    const gap = ell + p.lod_bias - lamP;
    const lam = lamP + Math.sign(gap) * Math.max(Math.abs(gap) - p.hysteresis, 0);
    const reuse = Math.max(1 - Math.abs(lam - lamP), 0);
    const dens = (N0 / (Math.PI * r * r)) * 4 ** (lam - ell);
    const px = qx - dxp, py = qy - dyp;
    const speed = Math.hypot(vx, vy);
    const nqx = p.lookahead_s * vx, nqy = p.lookahead_s * vy;
    const R = r * (1 + p.margin) + p.dir_widen * p.lookahead_s * speed;
    const fresh = dens * (Math.PI * R * R - lens(nqx - px, nqy - py, R, Rp) * reuse);
    const visTiles = dens * Math.PI * r * r;
    const visNew = dens * (Math.PI * r * r - lens(-px, -py, r, Rp) * reuse);
    const bwEff = B * (1 - 0.5 * Math.min(1, Q / (10 * B)));
    stall += 1000 * dt * Math.min(4, ((1 - 0.8 * p.skip_lod) * visNew) / bwEff);
    Q = Math.max(Q + fresh - B, 0);
    const resident = dens * Math.PI * R * R * (1 + p.skip_lod / 3);
    vram += resident > Vcap ? 1 : 0;
    qual += Math.max(ell - lam, 0) + (0.5 * p.skip_lod * visNew) / visTiles;
    tiles += fresh;
    backlog += Q;
    qx = nqx; qy = nqy; Rp = R; lamP = lam;
  }}
  const n = frames.length;
  return {{ stall_ms_per_frame: stall / n, vram_over_frac: vram / n, quality_loss_levels: qual / n, tiles_per_frame: tiles / n, mean_backlog: backlog / n, final_backlog: Q }};
}}

/** float64 golden vectors from the numpy reference (one short trajectory per type). */
export const GOLDEN = {golden};
"""


def export_js(path: Path, best, lod: dict, dev: dict, cfg: dict) -> dict:
    best = np.round(np.asarray(best, np.float64), 6)  # the JS ships the 6-dp policy; golden must use the same
    g = make_trajectories(4, seed=31337, frames=60)
    golden = []
    for i in range(4):
        X = g["X"][i:i + 1]
        golden.append({"kind": TRAJ_TYPES[int(g["kind"][i])], "frames": np.round(X[0], 9).tolist(),
                       "expect_policy": dict(zip(LOD_OUT, lod_reference(np.round(X, 9), best)[0].tolist())),
                       "expect_baseline": dict(zip(LOD_OUT, lod_reference(np.round(X, 9), LOD_BASELINE)[0].tolist()))})
    model = {k: LOD[k] for k in ("dt", "H0", "k_vis", "N0", "B", "Vcap")}
    h = lod["holdout"]
    src = JS_TEMPLATE.format(
        ntr=cfg["lod_train"], device=f"{dev['device_count']}x {dev['device_kind']}",
        b0=h["baseline"]["stall_ms_per_frame"], b1=h["optimised"]["stall_ms_per_frame"], red=h["stall_reduction_pct"],
        gate=", ".join(f"{k} {v['baseline_objective']:.2f}->{v['optimised_objective']:.2f}"
                       for k, v in h["regime_gate"]["regimes"].items()),
        model=json.dumps(model), policy=json.dumps({k: float(v) for k, v in zip(LOD_KEYS, best)}),
        baseline=json.dumps({k: float(v) for k, v in zip(LOD_KEYS, LOD_BASELINE)}),
        golden=json.dumps(golden, separators=(",", ":")),
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(src)
    return {"path": str(path), "bytes": len(src.encode()), "sha256": tc.sha256_file(path)}


# ================================================================================================
def run(cfg) -> dict:
    out = Path(cfg["out_dir"])
    out.mkdir(parents=True, exist_ok=True)
    timings: dict = {}
    t_all = time.perf_counter()
    dev = tc.device_report()
    civ = run_civ(cfg, dev, timings)
    art_civ = tc.write_json(out / "usaciv_pareto_v1.json", civ["advisor"], max_bytes=300_000)
    lod = run_lod(cfg, dev, timings)
    art_js = export_js(out / "lodPrefetchPolicy.js", lod["best"], lod, dev, cfg)
    timings["total_s"] = round(time.perf_counter() - t_all, 3)
    receipt = {
        "schema": "gev.tpu.usaciv_lod.receipt.v1", "device": dev, "timings_s": timings,
        "config": {k: v for k, v in cfg.items() if k not in ("out_dir", "cache_dir")},
        "civ": {k: v for k, v in civ.items() if k != "advisor"} | {
            "n_front": civ["advisor"]["n_front"], "n_feasible": civ["advisor"]["n_feasible"],
            "recommendations": civ["advisor"]["recommendations"], "status_quo": civ["advisor"]["status_quo"]},
        "lod": {k: v for k, v in lod.items() if k != "best"} | {"best_policy": dict(zip(LOD_KEYS, lod["best"].tolist()))},
        "artifacts": [art_civ, art_js],
    }
    rec = tc.write_json(out / "usaciv_lod_receipt.json", receipt)
    h = lod["holdout"]
    claims = [
        {"id": "civ.throughput", "metric": "worlds_per_s", "value": timings["civ_worlds_per_s"], "n_worlds": civ["n_worlds"],
         "land_cells": civ["land_cells"], "years": YEARS},
        {"id": "civ.parity", "metric": "max_abs_diff_vs_float64", "value": civ["parity"]["max_abs_diff"], "tolerance": 1e-5,
         "verified": civ["parity"]["pass"]},
        {"id": "lod.stall", "metric": "tile_miss_stall_ms_per_frame", "baseline": h["baseline"]["stall_ms_per_frame"],
         "candidate": h["optimised"]["stall_ms_per_frame"], "reduction_pct": h["stall_reduction_pct"], "split": "holdout",
         "n_traj": cfg["lod_holdout"], "vram_over_frac": h["optimised"]["vram_over_frac"]},
        {"id": "lod.parity", "metric": "max_rel_diff_vs_float64", "value": lod["parity"]["max_rel_diff"], "tolerance": 5e-4,
         "verified": lod["parity"]["pass"]},
        {"id": "lod.regime_gate", "metric": "worst_regime_objective_ratio_vs_baseline", "value": h["regime_gate"]["worst_ratio"],
         "threshold": 1.0, "split": "holdout", "verified": h["regime_gate"]["pass"],
         "regimes": {k: [v["baseline_objective"], v["optimised_objective"]] for k, v in h["regime_gate"]["regimes"].items()}},
    ]
    bundle = tc.claim_bundle("gev.usaciv_lod.stage0", "USACiv policy sweep + LOD prefetch governor (L0)", claims,
                             [art_civ, art_js, rec], str(Path(__file__).resolve()), {"device": dev, "timings_s": timings})
    tc.write_json(out / "claim_bundle_usaciv_lod.v1.json", bundle)
    return receipt


def parse(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--civ-policies", type=int, default=2048)
    ap.add_argument("--civ-repeats", type=int, default=3)
    ap.add_argument("--civ-parity", type=int, default=16)
    ap.add_argument("--lod-train", type=int, default=8000)
    ap.add_argument("--lod-holdout", type=int, default=2000)
    ap.add_argument("--lod-frames", type=int, default=300)
    ap.add_argument("--lod-candidates", type=int, default=1024)
    ap.add_argument("--lod-cem-rounds", type=int, default=3)
    ap.add_argument("--lod-cem-samples", type=int, default=512)
    ap.add_argument("--lod-parity", type=int, default=32)
    ap.add_argument("--cache-dir", default=None)
    ap.add_argument("--out-dir", default="octave_work/tpu/out")
    ap.add_argument("--smoke", action="store_true")
    a = ap.parse_args(argv)
    cfg = {k.replace("-", "_"): v for k, v in vars(a).items()}
    if cfg.pop("smoke"):
        cfg.update(civ_policies=8, civ_repeats=1, civ_parity=4, lod_train=16, lod_holdout=12, lod_frames=60,
                   lod_candidates=16, lod_cem_rounds=1, lod_cem_samples=8, lod_parity=4)
    return cfg


if __name__ == "__main__":
    r = run(parse())
    print(json.dumps({"timings": r["timings_s"], "civ_parity": r["civ"]["parity"], "lod_parity": r["lod"]["parity"],
                      "lod_holdout": {k: r["lod"]["holdout"][k]
                                      for k in ("baseline", "optimised", "stall_reduction_pct", "regime_gate")}},
                     indent=1))
