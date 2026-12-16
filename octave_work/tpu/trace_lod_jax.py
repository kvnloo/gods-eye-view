#!/usr/bin/env python3
"""Real-trace-calibrated LOD governor search (Stream 7).

Fits a differentiable JAX surrogate to real Spot L4 Chromium per-frame Cesium
traces (octave_work/trace_capture.mjs), reports held-out R^2 / MAE, then runs
a CEM minimax search over Cesium3DTileset knob tables against 10,000 perturbed
network worlds x every ensemble member, sharded over all local devices.

Unlike the PR #359 simulator, nothing here is a hand-written physics model:
every knob effect the optimizer can exploit was measured in a real browser,
and candidates are scored by their worst-decile predicted change against the
shipped control under model uncertainty (CVaR over worlds x members, plus an
ensemble-disagreement penalty), so knobs the traces do not pin down stay at
their shipped values.

    python trace_lod_jax.py --traces a.jsonl b.jsonl ... --out-dir out \
        [--expect-chips 4] [--worlds 10000] [--seed 20261216]

Writes out/fit.json (held-out metrics), out/governor_params.json (tables for
src/render/cesium/traceLodGovernor.js), out/search.json (TPU metrics, float64
parity) and out/devices.json.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import jax  # noqa: E402
import jax.numpy as jnp  # noqa: E402
from jax.sharding import Mesh, NamedSharding, PartitionSpec as PS  # noqa: E402

jax.config.update("jax_default_matmul_precision", "highest")

# Same sweep space as trace_capture.mjs (the shipped value is added per knob).
SPACE = {
    "maximumScreenSpaceError": [24, 32, 48, 64],
    "skipLevelOfDetail": [False, True],
    "baseScreenSpaceError": [256, 1024, 4096],
    "skipScreenSpaceErrorFactor": [4, 16, 32],
    "skipLevels": [0, 1, 2, 3],
    "immediatelyLoadDesiredLevelOfDetail": [False, True],
    "loadSiblings": [False, True],
    "cullRequestsWhileMoving": [False, True],
    "cullRequestsWhileMovingMultiplier": [15, 30, 60, 120, 240],
    "progressiveResolutionHeightFraction": [0, 0.25, 0.5],
    "foveatedScreenSpaceError": [False, True],
    "foveatedConeSize": [0.1, 0.35, 0.6],
    "foveatedTimeDelay": [0, 0.05, 0.2],
    "dynamicScreenSpaceError": [False, True],
    "dynamicScreenSpaceErrorDensity": [5e-5, 2e-4, 8e-4],
    "dynamicScreenSpaceErrorFactor": [4, 16, 32],
    "maximumRequests": [12, 24, 48, 96],
    "requestsByServer": [6, 18, 36, 72],
}
KNOBS = list(SPACE)
SETTLE_KNOBS = [k for k in KNOBS if k != "maximumScreenSpaceError"]
LOG2 = {
    "maximumScreenSpaceError",
    "baseScreenSpaceError",
    "skipScreenSpaceErrorFactor",
    "cullRequestsWhileMovingMultiplier",
    "dynamicScreenSpaceErrorDensity",
    "dynamicScreenSpaceErrorFactor",
    "maximumRequests",
    "requestsByServer",
}
LINEAR_SCALE = {
    "skipLevels": 1.0,
    "progressiveResolutionHeightFraction": 4.0,
    "foveatedConeSize": 4.0,
    "foveatedTimeDelay": 10.0,
}
SCENARIOS = ["zoom_dive", "orbit", "pan", "fly_to"]
DESCEND = {"zoom_dive", "fly_to"}  # vertical-dominant camera paths use the descend table
TARGETS = ["stall", "settle", "heap"]
OFFSET_MS = 100.0
MAX_PER_SERVER = 18  # Cesium RequestScheduler.maximumRequestsPerServer


def enc(k: str, v) -> float:
    if isinstance(v, bool) or v is None:
        return float(bool(v))
    if k in LOG2:
        return math.log2(max(float(v), 1e-9))
    return float(v) * LINEAR_SCALE.get(k, 1.0)


def regime_vec(link: dict) -> list[float]:
    return [
        math.log2(link["rtt"] / 45.0),
        math.log2(link["rate"] / 4000.0),
        math.log2(1.0 + link["link"] / 1000.0),
        float(link["jitter"]) * 2.0,
    ]


def features(move_enc, settle_enc, scenario: str, reg) -> np.ndarray:
    oh = [1.0 if scenario == s else 0.0 for s in SCENARIOS]
    return np.asarray(list(move_enc) + list(settle_enc) + oh + list(reg), dtype=np.float64)


N_FEAT = len(KNOBS) + len(SETTLE_KNOBS) + len(SCENARIOS) + 4


# ---------------------------------------------------------------- data
def load(paths):
    pages, eps, failed = {}, [], []
    for p in paths:
        for line in open(p):
            d = json.loads(line)
            if d.get("type") == "page":
                pages[(p, d["regime"], d["page"])] = d
            elif d.get("type") == "episode":
                d["_src"] = p
                (failed if d.get("error") else eps).append(d)
    if not eps:
        raise SystemExit("no successful episodes in traces")
    # Shipped defaults as the live tileset reported them (control episodes).
    defaults = {}
    for k in KNOBS:
        seen = [e["knobs_seen"][k] for e in eps if e.get("knobs_seen") and k in e["knobs_seen"]]
        vals, counts = np.unique([json.dumps(v) for v in seen], return_counts=True)
        defaults[k] = json.loads(vals[np.argmax(counts)])
    # No entry for the tile host: Cesium's per-server limit applies.
    if defaults["requestsByServer"] is None:
        defaults["requestsByServer"] = MAX_PER_SERVER
    rows = []
    for e in eps:
        link = pages[(e["_src"], e["regime"], e["page"])]["link"]
        full_move = {**defaults, **{k: v for k, v in e["move"].items() if v is not None}}
        full_settle = {**defaults, **{k: v for k, v in e["settle"].items() if v is not None}}
        me = [enc(k, full_move[k]) - enc(k, defaults[k]) for k in KNOBS]
        se = [enc(k, full_settle[k]) - enc(k, defaults[k]) for k in SETTLE_KNOBS]
        heap = (e.get("heap_bytes") or 0) / 2**20
        rows.append(
            dict(
                x=features(me, se, e["scenario"], regime_vec(link)),
                y=np.log([e["tile_miss_stall_ms"] + OFFSET_MS, e["settle_ms"] + OFFSET_MS, max(heap, 1.0)]),
                regime=e["regime"],
                group=f'{e["_src"]}|{e["regime"]}|{e["page"]}',
                scenario=e["scenario"],
                design=e["design"],
                episode=int(e.get("episode", 0)),
                blank=e.get("blank", 0),
                has_heap=heap > 0,
            )
        )
    links = {d["regime"]: d["link"] for d in pages.values()}
    return rows, defaults, failed, links


# ---------------------------------------------------------------- model
# A ridge-shrunk log-additive model. Every episode was captured on its own
# camera cell, so most variance is regime x scenario x cell, not knobs: a free
# MLP fits that noise as knob effects (it lost to a knob-blind baseline on
# held-out episodes). Here the baseline is regime x scenario terms, knob main
# effects (+ a curvature term) and knob x context interactions are shrunk
# toward zero with penalties picked by cross-validation, and bootstrap members
# carry the uncertainty the search penalises. Linear in its parameters, so each
# member is a closed-form float64 solve; predictions are JAX on any backend.
N_KNOB = len(KNOBS) + len(SETTLE_KNOBS)
N_CTX = len(SCENARIOS) + 4


def phi(xn, np_=jnp):
    """Basis for normalized features xn [N, F] -> [N, D]."""
    k = xn[:, :N_KNOB]
    c = xn[:, N_KNOB:]
    oh, reg = c[:, : len(SCENARIOS)], c[:, len(SCENARIOS) :]
    n = xn.shape[0]
    parts = [
        np_.ones((n, 1), xn.dtype),
        c,
        (oh[:, :, None] * reg[:, None, :]).reshape(n, -1),
        k,
        k * k,
        (k[:, :, None] * c[:, None, :]).reshape(n, -1),
    ]
    return np_.concatenate(parts, axis=1)


PHI_SIZES = [1, N_CTX, len(SCENARIOS) * 4, N_KNOB, N_KNOB, N_KNOB * N_CTX]


def penalty(lam_main, gamma):
    """Ridge weight per basis column: context terms barely, knob terms by CV."""
    pen = [0.0, 1e-3, 1e-1, lam_main, lam_main * gamma, lam_main * gamma]
    return np.concatenate([np.full(s, p) for s, p in zip(PHI_SIZES, pen)])


def ridge(P, Y, mask, w, pen):
    """Per-target weighted ridge: P [N, D], Y [N, T] -> [D, T] (float64)."""
    out = []
    for j in range(Y.shape[1]):
        ww = w * mask[:, j]
        A = (P * ww[:, None]).T @ P + np.diag(pen)
        out.append(np.linalg.solve(A, (P * ww[:, None]).T @ Y[:, j]))
    return np.stack(out, axis=1)


def predict_lin(params, xn):
    """params [M, D, T], xn [N, F] -> [M, N, T] (normalized targets)."""
    return jnp.einsum("nd,mdt->mnt", phi(xn), params)


def base_keys(r):
    return ["rs:" + r["regime"] + "|" + r["scenario"], "pg:" + r["group"]]


class Surrogate:
    """Bootstrap ensemble of ridge fits. The knob basis (phi) is what the search
    scores; a nuisance baseline of regime x scenario and capture-page dummies
    plus the episode's index on its page absorbs drift that is not a knob's.
    It is additive, so it cancels in every candidate-minus-control delta."""

    GRID = [(lm, g) for lm in (1.0, 3.0, 10.0, 30.0, 100.0, 300.0, 1000.0) for g in (1.0, 4.0, 16.0)]

    def base(self, rows, idx):
        B = np.zeros((len(idx), len(self.vocab) + 1))
        for n, i in enumerate(idx):
            for k in base_keys(rows[i]):
                if k in self.vocab:
                    B[n, self.vocab[k]] = 1.0
            B[n, -1] = (rows[i]["episode"] - 24.0) / 24.0
        return B

    def __init__(self, rows, idx, key, members=16):
        X = np.stack([rows[i]["x"] for i in idx])
        Y = np.stack([rows[i]["y"] for i in idx])
        mask = np.stack([[1.0, 1.0, 1.0 if rows[i]["has_heap"] else 0.0] for i in idx])
        self.vocab = {k: j for j, k in enumerate(sorted({k for i in idx for k in base_keys(rows[i])}))}
        self.xmu, self.xsd = X.mean(0), X.std(0) + 1e-6
        # Knob deltas are already zero-centred on the control; keep 0 == control.
        self.xmu[:N_KNOB] = 0.0
        self.ymu = (Y * mask).sum(0) / mask.sum(0)
        self.ysd = np.sqrt((((Y - self.ymu) * mask) ** 2).sum(0) / mask.sum(0)) + 1e-6
        Pk = phi((X - self.xmu) / self.xsd, np)
        P = np.concatenate([Pk, self.base(rows, idx)], axis=1)
        self.D = Pk.shape[1]
        self.bpen = bpen = np.array([0.1 if k.startswith("rs:") else 1.0 for k in sorted(self.vocab, key=self.vocab.get)] + [0.01])
        Yn = (Y - self.ymu) / self.ysd
        rng = np.random.default_rng(int(jax.random.randint(key, (), 0, 2**31 - 1)))
        n = len(idx)
        # Penalties by 5-fold CV on stall + settle squared error.
        folds = rng.permutation(n) % 5
        cv = {}
        for lm, g in self.GRID:
            pen = np.concatenate([penalty(lm, g), bpen])
            err = 0.0
            for f in range(5):
                tr, te = folds != f, folds == f
                Wt = ridge(P[tr], Yn[tr], mask[tr], np.ones(tr.sum()), pen)
                err += float(np.sum((P[te] @ Wt[:, :2] - Yn[te, :2]) ** 2))
            cv[(lm, g)] = err / n
        self.lam = min(cv, key=cv.get)
        self.cv = {f"{lm:g}/{g:g}": v for (lm, g), v in cv.items()}
        pen = np.concatenate([penalty(*self.lam), bpen])
        w = np.stack([np.bincount(rng.integers(0, n, n), minlength=n) for _ in range(members)]).astype(np.float64)
        w[0] = 1.0  # member 0 sees every row once
        Wall = np.stack([ridge(P, Yn, mask, w[m], pen) for m in range(members)])
        self.W64, self.Wbase = Wall[:, : self.D], Wall[:, self.D :]
        self.params = jnp.asarray(self.W64, jnp.float32)
        self.members = members

    def predict_all(self, rows, idx):
        """[M, N, 3] predictions in log space for rows[idx] (baseline included)."""
        X = np.stack([rows[i]["x"] for i in idx])
        Xn = jnp.asarray((X - self.xmu) / self.xsd, jnp.float32)
        knob = np.asarray(predict_lin(self.params, Xn))
        base = np.einsum("nb,mbt->mnt", self.base(rows, idx), self.Wbase)
        return (knob + base) * self.ysd + self.ymu

    def knob_effects(self):
        """Member-0 main effects (log units per unit of encoded knob delta)."""
        lo = sum(PHI_SIZES[:3])
        names = [f"move.{k}" for k in KNOBS] + [f"settle.{k}" for k in SETTLE_KNOBS]
        coef = self.W64[:, lo : lo + N_KNOB, :2] / self.xsd[:N_KNOB, None] * self.ysd[None, None, :2]
        mu, sd = coef.mean(0), coef.std(0)
        return {n: {"stall": [float(mu[j, 0]), float(sd[j, 0])], "settle": [float(mu[j, 1]), float(sd[j, 1])]} for j, n in enumerate(names)}

    def numpy_params(self):
        return self.W64


def metrics(rows, idx, pred):
    out = {}
    Y = np.stack([rows[i]["y"] for i in idx])
    for j, name in enumerate(TARGETS[:2]):
        yt, yp = Y[:, j], pred[:, j]
        ss = np.sum((yt - yt.mean()) ** 2)
        ms_t, ms_p = np.exp(yt) - OFFSET_MS, np.exp(yp) - OFFSET_MS
        out[name] = {
            "r2_log": float(1 - np.sum((yt - yp) ** 2) / ss) if ss > 0 else None,
            "mae_ms": float(np.mean(np.abs(ms_t - ms_p))),
            "median_ms": float(np.median(ms_t)),
            "n": int(len(idx)),
        }
    return out


def within_group_r2(rows, train_idx, test_idx, pred):
    """R^2 on what is left after regime x scenario means: the part knobs must explain."""
    out = {}
    for j, name in enumerate(TARGETS[:2]):
        gm = {}
        for i in train_idx:
            gm.setdefault((rows[i]["regime"], rows[i]["scenario"]), []).append(rows[i]["y"][j])
        gm = {k: float(np.mean(v)) for k, v in gm.items()}
        keep = [n for n, i in enumerate(test_idx) if (rows[i]["regime"], rows[i]["scenario"]) in gm]
        if len(keep) < 5:
            out[name] = None
            continue
        base = np.array([gm[(rows[test_idx[n]]["regime"], rows[test_idx[n]]["scenario"])] for n in keep])
        yt = np.array([rows[test_idx[n]]["y"][j] for n in keep]) - base
        yp = pred[keep, j] - base
        ss = np.sum((yt - yt.mean()) ** 2)
        out[name] = float(1 - np.sum((yt - yp) ** 2) / ss) if ss > 0 else None
    return out


# ---------------------------------------------------------------- search
def levels_for(defaults):
    lv = {}
    for k in KNOBS:
        vals = list(SPACE[k])
        if defaults[k] not in vals:
            vals.append(defaults[k])
        lv[k] = vals
    return lv


def make_worlds(links, n, rng):
    names = sorted(links)
    reg = np.zeros((n, 4))
    scen = np.zeros(n, dtype=np.int64)
    rtts = np.array([links[k]["rtt"] for k in names])
    rates = np.array([links[k]["rate"] for k in names])
    for i in range(n):
        b = links[names[rng.integers(len(names))]]
        rtt = float(np.clip(b["rtt"] * math.exp(rng.normal(0, 0.35)), rtts.min() * 0.7, rtts.max() * 1.4))
        rate = float(np.clip(b["rate"] * math.exp(rng.normal(0, 0.35)), rates.min() * 0.7, rates.max() * 1.4))
        if b["link"] > 0:
            link = b["link"] * math.exp(rng.normal(0, 0.35))
        else:
            link = float(rng.uniform(500, 3000)) if rng.random() < 0.15 else 0.0
        jit = float(np.clip(b["jitter"] + rng.normal(0, 0.1), 0.0, 0.6))
        reg[i] = regime_vec({"rtt": rtt, "rate": rate, "link": link, "jitter": jit})
        scen[i] = rng.integers(len(SCENARIOS))
    return reg, scen


class Search:
    """CEM over categorical level choices for the descend / lateral / settle tables."""

    def __init__(self, sur: Surrogate, defaults, worlds, mesh, alpha=0.9, kappa=0.5, heap_lambda=4.0, parsimony=0.003):
        self.sur, self.defaults = sur, defaults
        self.levels = levels_for(defaults)
        self.slots = [("descend", k) for k in KNOBS] + [("lateral", k) for k in KNOBS] + [("settle", k) for k in SETTLE_KNOBS]
        self.enc_levels = [np.array([enc(k, v) - enc(k, defaults[k]) for v in self.levels[k]]) for _, k in self.slots]
        self.default_idx = [self.levels[k].index(defaults[k]) for _, k in self.slots]
        self.alpha, self.kappa, self.heap_lambda, self.parsimony = alpha, kappa, heap_lambda, parsimony
        reg, scen = worlds
        self.W = len(scen)
        self.mesh = mesh
        wsh = NamedSharding(mesh, PS("w"))
        rep = NamedSharding(mesh, PS())
        oh = np.eye(len(SCENARIOS))[scen]
        desc = np.array([SCENARIOS[s] in DESCEND for s in scen], dtype=np.float32)
        self.reg_np, self.oh_np, self.desc_np = reg, oh, desc
        self.reg = jax.device_put(jnp.asarray(reg, jnp.float32), wsh)
        self.oh = jax.device_put(jnp.asarray(oh, jnp.float32), wsh)
        self.desc = jax.device_put(jnp.asarray(desc), wsh)
        self.params = jax.device_put(sur.params, rep)
        self.xmu = jnp.asarray(sur.xmu, jnp.float32)
        self.xsd = jnp.asarray(sur.xsd, jnp.float32)
        self.ymu = jnp.asarray(sur.ymu, jnp.float32)
        self.ysd = jnp.asarray(sur.ysd, jnp.float32)
        self._score = jax.jit(self._score_impl, static_argnums=(2,), out_shardings=rep)
        self.data = (self.reg, self.oh, self.desc, self.params, self.xmu, self.xsd, self.ymu, self.ysd)
        nk, ns = len(KNOBS), len(SETTLE_KNOBS)
        self.nk, self.ns = nk, ns

    def encode(self, choice):
        """choice [P, slots] level indices -> (descend_move, lateral_move, settle) encodings."""
        e = np.stack([self.enc_levels[j][choice[:, j]] for j in range(len(self.slots))], axis=1)
        nk = self.nk
        return e[:, :nk], e[:, nk : 2 * nk], e[:, 2 * nk :]

    def _score_impl(self, cand, data, chunk):
        d_move, l_move, settle = cand  # [P, nk], [P, nk], [P, ns]
        reg, oh, desc, params, xmu, xsd, ymu, ysd = data

        def predict(x):  # x [W, F] -> [M, W, 3] in log space
            xn = (x - xmu) / xsd
            return predict_lin(params, xn) * ysd + ymu

        P = d_move.shape[0]
        W = reg.shape[0]
        ctx = jnp.concatenate([oh, reg], axis=1)  # [W, 8]
        zero_k = jnp.zeros((W, self.nk + self.ns))
        y0 = predict(jnp.concatenate([zero_k, ctx], axis=1))  # [M, W, 3]

        def one(c):
            dm, lm, st = c
            mv = jnp.where(desc[:, None], dm[None, :], lm[None, :])  # [W, nk]
            x = jnp.concatenate([mv, jnp.broadcast_to(st, (W, self.ns)), ctx], axis=1)
            y = predict(x)  # [M, W, 3]
            delta = (y[..., 0] - y0[..., 0]) + (y[..., 1] - y0[..., 1])  # log stall + log settle change
            flat = delta.reshape(-1)
            k = max(1, int(round((1 - self.alpha) * flat.shape[0])))
            cvar = jnp.mean(jax.lax.top_k(flat, k)[0])
            spread = jnp.mean(jnp.std(delta, axis=0))
            heap = jnp.mean(jax.nn.relu(y[..., 2] - y0[..., 2] - math.log(1.05)))
            mean = jnp.mean(delta)
            worst = jnp.max(flat)
            per_s = jnp.stack(
                [jnp.sum(jnp.mean(delta, 0) * oh[:, s]) / jnp.maximum(jnp.sum(oh[:, s]), 1) for s in range(len(SCENARIOS))]
            )
            st_stall = jnp.mean(y[..., 0] - y0[..., 0])
            st_settle = jnp.mean(y[..., 1] - y0[..., 1])
            return jnp.concatenate(
                [jnp.stack([cvar, spread, heap, mean, worst, st_stall, st_settle]), per_s]
            )

        stacked = (d_move.reshape(-1, chunk, self.nk), l_move.reshape(-1, chunk, self.nk), settle.reshape(-1, chunk, self.ns))
        out = jax.lax.map(lambda c: jax.vmap(one)(c), stacked)
        return out.reshape(P, -1)

    def score(self, choice, chunk=8):
        P = choice.shape[0]
        pad = (-P) % chunk
        if pad:
            choice = np.concatenate([choice, np.repeat(choice[:1], pad, 0)])
        d, l, s = (jnp.asarray(a, jnp.float32) for a in self.encode(choice))
        raw = np.asarray(self._score((d, l, s), self.data, chunk))[:P]
        changed = (choice[:P] != np.asarray(self.default_idx)[None, :]).sum(1)
        obj = raw[:, 0] + self.kappa * raw[:, 1] + self.heap_lambda * raw[:, 2] + self.parsimony * changed
        return obj, raw

    def run(self, rng, pop=1024, elite_frac=0.1, iters=40, smooth=0.7):
        S = len(self.slots)
        probs = []
        for j in range(S):
            n = len(self.levels[self.slots[j][1]])
            p = np.full(n, 0.5 / max(n - 1, 1))
            p[self.default_idx[j]] = 0.5
            probs.append(p / p.sum())
        best = (None, np.inf, None)
        hist = []
        ctrl = np.asarray(self.default_idx)[None, :]
        n_elite = max(2, int(pop * elite_frac))
        t_eval = 0.0
        for it in range(iters):
            choice = np.stack([rng.choice(len(p), size=pop, p=p) for p in probs], axis=1)
            choice[0] = ctrl[0]
            if best[0] is not None:
                choice[1] = best[0]
            t = time.perf_counter()
            obj, raw = self.score(choice)
            t_eval += time.perf_counter() - t
            order = np.argsort(obj, kind="stable")
            if obj[order[0]] < best[1]:
                best = (choice[order[0]].copy(), float(obj[order[0]]), raw[order[0]].copy())
            el = choice[order[:n_elite]]
            for j in range(S):
                cnt = np.bincount(el[:, j], minlength=len(probs[j])) / n_elite
                probs[j] = smooth * cnt + (1 - smooth) * probs[j]
                probs[j] = np.maximum(probs[j], 1e-4)
                probs[j] /= probs[j].sum()
            hist.append({"iter": it, "best_obj": best[1], "elite_mean_obj": float(obj[order[:n_elite]].mean()), "ctrl_obj": float(obj[0])})
            print(f"[cem {it:02d}] best={best[1]:+.4f} elite={hist[-1]['elite_mean_obj']:+.4f} ctrl={obj[0]:+.4f}", flush=True)
        return best, hist, t_eval

    # Independent float64 numpy re-implementation of the scorer (parity check).
    def score_f64(self, choice):
        p = self.sur.numpy_params()
        xmu, xsd, ymu, ysd = self.sur.xmu, self.sur.xsd, self.sur.ymu, self.sur.ysd

        def pred(x):
            P = phi((x - xmu) / xsd, np)
            return np.einsum("nd,mdt->mnt", P, p) * ysd + ymu

        ctx = np.concatenate([self.oh_np, self.reg_np], axis=1)
        W = ctx.shape[0]
        y0 = pred(np.concatenate([np.zeros((W, self.nk + self.ns)), ctx], axis=1))
        d, l, s = self.encode(choice)
        res = []
        for c in range(choice.shape[0]):
            mv = np.where(self.desc_np[:, None] > 0, d[c][None, :], l[c][None, :])
            x = np.concatenate([mv, np.broadcast_to(s[c], (W, self.ns)), ctx], axis=1)
            y = pred(x)
            delta = (y[..., 0] - y0[..., 0]) + (y[..., 1] - y0[..., 1])
            flat = np.sort(delta.reshape(-1))[::-1]
            k = max(1, int(round((1 - self.alpha) * flat.shape[0])))
            res.append([flat[:k].mean(), np.mean(delta.std(axis=0)), np.mean(np.maximum(y[..., 2] - y0[..., 2] - math.log(1.05), 0)), delta.mean(), flat[0]])
        return np.asarray(res)

    def decode(self, choice):
        tables = {"descend": {}, "lateral": {}, "settle": {}}
        for j, (t, k) in enumerate(self.slots):
            v = self.levels[k][int(choice[j])]
            if v != self.defaults[k]:
                tables[t][k] = v
        return tables


# ---------------------------------------------------------------- main
def device_proof(expect: int) -> dict:
    devs = jax.devices()
    rep = {
        "backend": jax.default_backend(),
        "device_count": len(devs),
        "devices": [str(d) for d in devs],
        "device_kind": devs[0].device_kind,
        "jax_version": jax.__version__,
        "process_count": jax.process_count(),
    }
    if expect:
        assert rep["backend"] == "tpu", f"expected TPU backend, got {rep['backend']}"
        assert rep["device_count"] == expect, f"expected {expect} chips, got {rep['device_count']}"
    return rep


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--traces", nargs="+", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--expect-chips", type=int, default=0)
    ap.add_argument("--worlds", type=int, default=10000)
    ap.add_argument("--members", type=int, default=16)
    ap.add_argument("--pop", type=int, default=1024)
    ap.add_argument("--iters", type=int, default=40)
    ap.add_argument("--seed", type=int, default=20261216)
    ap.add_argument("--skip-cv", action="store_true")
    a = ap.parse_args()
    out = Path(a.out_dir)
    out.mkdir(parents=True, exist_ok=True)
    t_all = time.perf_counter()

    dev = device_proof(a.expect_chips)
    (out / "devices.json").write_text(json.dumps(dev, indent=1) + "\n")
    print("devices:", json.dumps(dev), flush=True)

    rows, defaults, failed, links = load(a.traces)
    n = len(rows)
    print(f"episodes ok={n} failed={len(failed)} regimes={sorted(links)}", flush=True)
    key = jax.random.PRNGKey(a.seed)
    rng = np.random.default_rng(a.seed)

    # Held-out split: 20% of episodes, stratified by regime page.
    perm = rng.permutation(n)
    test = sorted(perm[: max(1, n // 5)].tolist())
    train = sorted(perm[n // 5 :].tolist())
    t = time.perf_counter()
    sur = Surrogate(rows, train, key, a.members)
    pred = sur.predict_all(rows, test).mean(0)
    fit_s = time.perf_counter() - t
    holdout = metrics(rows, test, pred)
    holdout_within = within_group_r2(rows, train, test, pred)
    # Baseline: regime x scenario means only (what a knob-blind model gets).
    gm = {}
    for i in train:
        gm.setdefault((rows[i]["regime"], rows[i]["scenario"]), []).append(rows[i]["y"])
    gm = {k: np.mean(v, 0) for k, v in gm.items()}
    glob = np.mean([rows[i]["y"] for i in train], 0)
    base_pred = np.stack([gm.get((rows[i]["regime"], rows[i]["scenario"]), glob) for i in test])
    baseline = metrics(rows, test, base_pred)
    # The same page, episode and regime x scenario terms with no knobs: what
    # the knob terms add over them is what the search can use.
    Btr, Bte = sur.base(rows, train), sur.base(rows, test)
    Ytr = (np.stack([rows[i]["y"] for i in train]) - sur.ymu) / sur.ysd
    mtr = np.stack([[1.0, 1.0, 1.0 if rows[i]["has_heap"] else 0.0] for i in train])
    Wn = ridge(Btr, Ytr, mtr, np.ones(len(train)), sur.bpen)
    nuisance = metrics(rows, test, (Bte @ Wn) * sur.ysd + sur.ymu)
    print("holdout:", json.dumps(holdout), "within-group R2:", json.dumps(holdout_within), flush=True)
    print("knob-blind baseline:", json.dumps(baseline), flush=True)
    print("knob-blind nuisance model:", json.dumps(nuisance), flush=True)

    loro = {}
    if not a.skip_cv:
        for r in sorted(links):
            tr = [i for i in range(n) if rows[i]["regime"] != r]
            te = [i for i in range(n) if rows[i]["regime"] == r]
            if len(te) < 5 or len(tr) < 20:
                continue
            s = Surrogate(rows, tr, jax.random.fold_in(key, len(loro) + 1), max(4, a.members // 4))
            loro[r] = metrics(rows, te, s.predict_all(rows, te).mean(0))
            print(f"leave-out {r}:", json.dumps(loro[r]), flush=True)

    fit = {
        "episodes_ok": n,
        "episodes_failed": len(failed),
        "failed_reasons": sorted({str(f.get("error"))[:80] for f in failed}),
        "regimes": links,
        "defaults": defaults,
        "holdout": holdout,
        "holdout_within_group_r2": holdout_within,
        "knob_blind_baseline": baseline,
        "knob_blind_nuisance_model": nuisance,
        "leave_one_regime_out": loro,
        "members": a.members,
        "model": "ridge log-additive: regime x scenario, page and episode baseline + shrunk knob main, curvature and knob x context terms",
        "basis_size": int(sum(PHI_SIZES)),
        "ridge_main_gamma": list(sur.lam),
        "ridge_cv_mse": sur.cv,
        "fit_seconds": fit_s,
        "knob_effects_per_unit": sur.knob_effects(),
    }
    (out / "fit.json").write_text(json.dumps(fit, indent=1) + "\n")

    # Final surrogate on all episodes; search on the sharded world set.
    sur = Surrogate(rows, list(range(n)), jax.random.fold_in(key, 999), a.members)
    devs = np.array(jax.devices())
    mesh = Mesh(devs, ("w",))
    W = a.worlds - (a.worlds % len(devs))
    worlds = make_worlds(links, W, np.random.default_rng(a.seed + 1))
    search = Search(sur, defaults, worlds, mesh)
    t = time.perf_counter()
    search.score(np.asarray([search.default_idx] * 8))  # compile
    compile_s = time.perf_counter() - t
    (best_choice, best_obj, best_raw), hist, t_eval = search.run(np.random.default_rng(a.seed + 2), pop=a.pop, iters=a.iters)

    # float64 parity on control + best + 14 random candidates over all worlds.
    prng = np.random.default_rng(a.seed + 3)
    probe = [np.asarray(search.default_idx), best_choice]
    for _ in range(14):
        probe.append(np.array([prng.integers(len(search.levels[k])) for _, k in search.slots]))
    probe = np.stack(probe)
    _, raw32 = search.score(probe)
    raw64 = search.score_f64(probe)
    parity = float(np.max(np.abs(raw32[:, :5] - raw64)))
    print(f"float64 parity max|f32-f64| = {parity:.3e}", flush=True)
    assert parity < 2e-3, f"float64 parity failed: {parity}"

    tables = search.decode(best_choice)
    names = ["cvar90", "ensemble_spread", "heap_excess", "mean", "worst", "mean_dlog_stall", "mean_dlog_settle"] + [
        f"mean_{s}" for s in SCENARIOS
    ]
    _, ctrl_raw = search.score(np.asarray([search.default_idx]))
    gov = {
        "schema": "gev-opt-tpu-trace-lod/1",
        "defaults": defaults,
        "tables": tables,
        "objective": best_obj,
        "predicted": dict(zip(names, map(float, best_raw))),
        "control_predicted": dict(zip(names, map(float, ctrl_raw[0]))),
        "seed": a.seed,
    }
    (out / "governor_params.json").write_text(json.dumps(gov, indent=1, sort_keys=True) + "\n")
    rows_per_iter = a.pop * W * a.members
    search_rep = {
        "worlds": W,
        "members": a.members,
        "world_member_pairs": W * a.members,
        "population": a.pop,
        "iters": a.iters,
        "mesh": {"axis": "w", "size": len(devs)},
        "world_sharding": str(search.reg.sharding),
        "compile_s": compile_s,
        "eval_s": t_eval,
        "surrogate_rows_per_s": rows_per_iter * a.iters / max(t_eval, 1e-9),
        "float64_parity_max_abs": parity,
        "parity_candidates": int(len(probe)),
        "history": hist,
        "total_s": time.perf_counter() - t_all,
        "device": dev,
    }
    (out / "search.json").write_text(json.dumps(search_rep, indent=1) + "\n")
    print("tables:", json.dumps(tables), flush=True)
    print("predicted:", json.dumps(gov["predicted"]), flush=True)
    print(
        f"search: {W} worlds x {a.members} members, pop {a.pop} x {a.iters} iters, eval {t_eval:.1f}s "
        f"({search_rep['surrogate_rows_per_s']:.3e} rows/s) on {dev['backend']} x{dev['device_count']}",
        flush=True,
    )


if __name__ == "__main__":
    main()
