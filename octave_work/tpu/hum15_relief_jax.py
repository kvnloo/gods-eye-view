"""HUM-15 + MATH-GEV-03/06: minimax-regret disaster-relief pre-positioning on TPU.

Three theaters with public-gazetteer geography (approximate coordinates, synthetic stock and demand):
  idai        Sofala, Mozambique (Cyclone Idai 2019 style flood + surge)
  bhote_koshi Sindhupalchok, Nepal (landslide / GLOF on the Araniko corridor)
  sudan       Darfur / Chad border corridor (rainy-season wadis + access denial)

Model
  * Depots hold stock in two priority tiers (medical w=4, water w=1); depot capacity is shared by tiers.
  * Each depot->zone route crosses vulnerable segments (bridges, floodplains, landslide reaches,
    insecure road). Segment outages are correlated through a Gaussian copula: one storm factor per
    world, one factor per hazard cluster, plus idiosyncratic noise. Storms also surge demand.
  * Route truck capacity is shared by both tiers.

Arms (evaluated on 1,000 held-out outage worlds per theater by the float64 verifier)
  A  naive nearest-depot greedy: stock placed by nearest-depot demand share, greedy dispatch.
  B  deterministic nominal plan: min-cost LP on the all-routes-open network, executed as planned
     (flows on cut routes are lost, no rerouting).
  C  JAX minimax-regret: pre-positioning optimised on 4,096 training worlds against a per-world
     hindsight oracle (both solved on TPU through a capacity-constrained log-domain Sinkhorn),
     dispatched per world with the same Sinkhorn recourse, then repaired in float64.
  Ablations: B_reroute (B stock + LP recourse) and C_lp (C stock + LP recourse) isolate how much of
  the gain is pre-positioning and how much is rerouting.

Stage-1 real-graph theaters (``--theaters rasuwa,harvey,darfur``)
  Built offline by ``hum15_graphs.py`` from OpenStreetMap road graphs (Overpass, ODbL) and, for Harvey,
  FEMA NFHL Special Flood Hazard Areas. Route travel time is the shortest road path; hazards are the
  bridges / fords / waterway crossings / mapped landslides / SFHA flood zones each path really crosses.
  Each compact graph is pinned by SHA-256 in ``GRAPH_SHA256`` and refused on mismatch.

T0 only: no private data. Coordinates are approximate public place locations; stock, demand,
capacities and outage probabilities are synthetic planning assumptions, not field data.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path
from statistics import NormalDist

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import tpu_common as tc  # noqa: E402

TIERS = ("medical", "water")
TIER_W = np.array([4.0, 1.0])
TIER_SHARE = np.array([0.15, 0.85])

# (name, lat, lon, capacity_t)  /  (name, lat, lon, base_demand_t)  /  (name, lat, lon, radius_km, p_fail, cluster)
THEATERS = {
    "idai": {
        "label": "Cyclone Idai-style flood, Sofala (Mozambique)",
        "speed_kmh": 35.0, "road_factor": 1.35, "max_km": 330.0, "horizon_h": 72.0, "truck_t_per_h": 9.0,
        "depots": [("Beira port", -19.84, 34.84, 900), ("Dondo", -19.61, 34.74, 260), ("Nhamatanda", -19.27, 34.20, 220),
                   ("Chimoio", -19.12, 33.48, 420), ("Gorongosa", -18.68, 34.07, 160)],
        "zones": [("Buzi", -19.875, 34.617, 70), ("Nova Sofala", -20.17, 34.72, 30), ("Estaquinha", -19.95, 34.22, 35),
                  ("Tica", -19.45, 34.43, 40), ("Lamego", -19.33, 34.31, 30), ("Mafambisse", -19.53, 34.63, 35),
                  ("Muanza", -18.90, 34.77, 25), ("Machanga", -20.97, 35.02, 30), ("Chibabava", -20.30, 33.67, 35),
                  ("Sussundenga", -19.32, 33.24, 30), ("Inchope", -19.19, 33.93, 25), ("Mutua", -19.48, 34.77, 30),
                  ("Grudja", -20.05, 33.88, 25), ("Caia", -17.83, 35.33, 40)],
        "hazards": [("Pungwe floodplain EN6", -19.55, 34.55, 15, 0.35, 0), ("Buzi river crossing", -19.80, 34.45, 12, 0.45, 0),
                    ("Muda bridge", -19.35, 34.45, 8, 0.25, 0), ("Revue/Lucite rivers", -19.55, 33.60, 15, 0.20, 1),
                    ("Beira coastal surge", -19.85, 34.85, 10, 0.30, 2), ("Save floodplain", -20.60, 34.40, 25, 0.40, 0),
                    ("Zambezi at Caia", -17.95, 35.20, 20, 0.30, 1), ("Chibabava road", -20.20, 33.90, 15, 0.30, 1)],
    },
    "bhote_koshi": {
        "label": "Bhote Koshi landslide / GLOF, Sindhupalchok (Nepal)",
        "speed_kmh": 15.0, "road_factor": 1.8, "max_km": 95.0, "horizon_h": 72.0, "truck_t_per_h": 4.0,
        "depots": [("Kathmandu", 27.70, 85.32, 700), ("Dhulikhel", 27.62, 85.55, 200), ("Chautara", 27.78, 85.71, 160),
                   ("Melamchi Bazar", 27.83, 85.57, 120), ("Barabise", 27.79, 85.90, 110)],
        "zones": [("Tatopani", 27.95, 85.95, 25), ("Listikot", 27.92, 85.94, 20), ("Jalbire", 27.80, 85.78, 25),
                  ("Khadichaur", 27.70, 85.83, 25), ("Lamosangu", 27.73, 85.82, 20), ("Melamchi", 27.83, 85.57, 35),
                  ("Helambu", 28.02, 85.54, 20), ("Bhotang", 27.85, 85.65, 15), ("Panchpokhari", 28.00, 85.70, 15),
                  ("Balefi", 27.72, 85.78, 20), ("Jugal", 27.95, 85.75, 15), ("Sindhukot", 27.80, 85.70, 20)],
        "hazards": [("Araniko slide Lamosangu-Barabise", 27.76, 85.86, 4, 0.45, 0), ("Bhote Koshi GLOF reach", 27.93, 85.95, 4, 0.50, 1),
                    ("Melamchi flood", 27.83, 85.56, 3, 0.40, 2), ("Sun Koshi bridge Khadichaur", 27.70, 85.83, 2, 0.30, 0),
                    ("Araniko Dolalghat", 27.64, 85.71, 3, 0.25, 0), ("Chautara ridge road", 27.78, 85.68, 4, 0.30, 0),
                    ("Helambu trail", 27.95, 85.55, 5, 0.35, 2)],
    },
    "sudan": {
        "label": "Darfur / Chad border corridor (Sudan)",
        "speed_kmh": 25.0, "road_factor": 1.4, "max_km": 720.0, "horizon_h": 240.0, "truck_t_per_h": 3.0,
        "depots": [("Adre (Chad)", 13.47, 22.20, 900), ("Tine (Chad)", 14.98, 22.81, 300), ("Abeche (Chad)", 13.83, 20.83, 500),
                   ("El Obeid", 13.18, 30.22, 600), ("Ed Daein", 11.46, 26.13, 200)],
        "zones": [("El Geneina", 13.45, 22.45, 80), ("Zalingei", 12.91, 23.47, 50), ("Nyala", 12.05, 24.88, 70),
                  ("El Fasher", 13.63, 25.35, 90), ("Kutum", 14.20, 24.67, 30), ("Tawila", 13.50, 24.98, 60),
                  ("Mornei", 13.00, 22.88, 35), ("Kreinik", 13.37, 22.95, 25), ("Kebkabiya", 13.63, 24.09, 30),
                  ("Um Dukhun", 11.20, 22.40, 20), ("Sirba", 13.75, 22.60, 20), ("Kalma", 12.00, 24.95, 50)],
        "hazards": [("Wadi Azum", 13.00, 23.20, 20, 0.45, 0), ("Wadi Kaja", 13.45, 22.40, 10, 0.35, 0),
                    ("Jebel Marra roads", 13.00, 24.20, 25, 0.40, 1), ("El Fasher access ring", 13.63, 25.35, 15, 0.50, 2),
                    ("Nyala-El Fasher road", 12.80, 25.10, 25, 0.35, 2), ("Adre crossing", 13.47, 22.20, 6, 0.20, 0),
                    ("Tine crossing", 14.98, 22.80, 6, 0.15, 1), ("Kordofan corridor", 12.60, 28.00, 40, 0.40, 2)],
    },
}

GRAPH_DIR = Path(__file__).resolve().parent / "graphs"
# SHA-256 of each compact graph (graphs/<key>.graph.json), written by hum15_graphs.py build.
GRAPH_SHA256 = {
    "rasuwa": "18916d4e2d2c983634657e2850d007b713f4d90e625eb924c374a3e1b237ec57",
    "harvey": "25daec3fa2ece70c46b766f9787f10dd5a039049092f38b6c26a3339c0cb2b8c",
    "darfur": "170f88ac11ca7cee7678f3512af19775df6901fa79861f3075fd2a2f07886b6b",
}

RHO_STORM, RHO_CLUSTER = 0.55, 0.60
P_LOCAL = 0.04  # idiosyncratic per-route local-road failure


# ----------------------------------------------------------------------------------------------
# Network construction (float64, host)
# ----------------------------------------------------------------------------------------------
def _xy(lat, lon, lat0, lon0):
    k = 111.32
    return np.array([(lon - lon0) * k * math.cos(math.radians(lat0)), (lat - lat0) * k])


def _seg_dist(p, a, b):
    ab = b - a
    t = float(np.clip(np.dot(p - a, ab) / max(np.dot(ab, ab), 1e-12), 0.0, 1.0))
    return float(np.linalg.norm(p - (a + t * ab)))


@lru_cache(maxsize=None)
def load_graph(key: str, graph_dir: Path | None = None) -> tuple[dict, str]:
    """Load a pinned Stage-1 road+hazard graph; refuse unpinned or tampered files."""
    if key not in GRAPH_SHA256:
        raise KeyError(f"no pinned graph for theater {key!r}")
    p = Path(graph_dir or os.environ.get("HUM15_GRAPH_DIR") or GRAPH_DIR) / f"{key}.graph.json"
    raw = p.read_bytes()
    got = hashlib.sha256(raw).hexdigest()
    if got != GRAPH_SHA256[key]:
        raise ValueError(f"{p.name}: sha256 {got} != pinned {GRAPH_SHA256[key]}")
    g = json.loads(raw)
    if g.get("schema") != "gev.hum15.graph.v1" or g.get("key") != key:
        raise ValueError(f"{p.name}: unexpected schema/key")
    return g, got


# Synthetic calibration target: mean route outage rate in a disaster world, set to the Stage-0 synthetic band
# (holdout 0.28-0.39). Real graphs cross many more mapped elements per route than the synthetic theaters, so the
# per-type prior (P_TYPE in hum15_graphs.py) applied to every crossed segment cuts ~70% of routes and makes even
# the hindsight oracle fail. One scalar per theater rescales the synthetic prior; the real geometry (which route
# crosses which hazard segment, and the relative p_fail of segment types) is untouched.
OUTAGE_TARGET = 0.30
CALIB_WORLDS, CALIB_SEED = 4000, 31_337  # disjoint from train (1000+i) and holdout (900000+i) seeds


@lru_cache(maxsize=None)
def _calibrate_p_scale_cached(key, exists_b, cross_b, shape, p_raw_t, cluster_t) -> float:
    exists = np.frombuffer(exists_b, bool).reshape(shape[:2])
    cross = np.frombuffer(cross_b, bool).reshape(shape)
    p_raw, cluster = np.array(p_raw_t), np.array(cluster_t, int)
    stub = {"H": len(p_raw), "cluster": cluster, "cross": cross, "exists": exists,
            "exposure": np.ones(exists.shape[1]), "demand": np.zeros((exists.shape[1], len(TIERS)))}

    def rate(s):
        w = generate_worlds(dict(stub, p_seg=np.clip(p_raw * s, 1e-9, 1 - 1e-9)), CALIB_WORLDS, seed=CALIB_SEED)
        return float(1 - w["mask"].sum() / (exists.sum() * CALIB_WORLDS))

    if rate(1.0) <= OUTAGE_TARGET:
        return 1.0
    lo, hi = 0.0, 1.0
    for _ in range(30):  # bisection; rate() is monotone in s for fixed seeds
        mid = (lo + hi) / 2
        lo, hi = (mid, hi) if rate(mid) < OUTAGE_TARGET else (lo, mid)
    return round((lo + hi) / 2, 6)


def _calibrate_p_scale(key, exists, cross, p_raw, cluster) -> float:
    return _calibrate_p_scale_cached(key, exists.tobytes(), cross.tobytes(), cross.shape,
                                     tuple(float(p) for p in p_raw), tuple(int(c) for c in cluster))


def network_from_graph(g: dict, sha: str) -> dict:
    """Same network dict as build_network(), with routes / hazards taken from the real road graph."""
    deps = [(d["name"], d["lat"], d["lon"], d["capacity_t"]) for d in g["depots"]]
    zones = [(z["name"], z["lat"], z["lon"], z["base_demand_t"]) for z in g["zones"]]
    haz = [(h["name"], h["lat"], h["lon"], h["radius_km"], h["p_fail"], h["cluster"]) for h in g["hazards"]]
    D, Z, H = len(deps), len(zones), len(haz)
    prm = g["params"]
    exists = np.zeros((D, Z), bool)
    hours = np.zeros((D, Z))
    km = np.zeros((D, Z))
    cross = np.zeros((D, Z, max(H, 1)), bool)
    poly = {}
    for r in g["routes"]:
        d, z = r["d"], r["z"]
        exists[d, z] = True
        hours[d, z] = 1.0 + r["drive_h"]  # +1 h load/unload, as in the synthetic theaters
        km[d, z] = r["km"]
        cross[d, z, r["hazards"]] = True
        poly[(d, z)] = r["polyline"]
    if H == 0:  # no mapped hazard crossings: keep a never-failing placeholder segment
        haz = [("none", 0.0, 0.0, 0.0, 1e-9, 0)]
        H = 1
    for z in range(Z):
        if exists[:, z].sum() < 2:
            raise ValueError(f"{g['key']}: zone {zones[z][0]} has <2 routes")
    trips = np.where(exists, prm["horizon_h"] / (2.0 * hours + 2.0), 0.0)
    cap = trips * prm["truck_t_per_h"] * 6.0
    base = np.array([z[3] for z in zones], float)
    demand = base[:, None] * TIER_SHARE[None, :] * 10.0
    stock = 1.15 * demand.sum(0)
    dcap = np.array([d[3] for d in deps], float)
    dcap = dcap / dcap.sum() * 1.6 * stock.sum()
    rng = np.random.default_rng(sum(map(ord, g["key"])))
    exposure = rng.uniform(0.5, 1.5, Z)
    p_raw = np.array([h[4] for h in haz])
    cluster = np.array([h[5] for h in haz], int)
    scale = _calibrate_p_scale(g["key"], exists, cross, p_raw, cluster)
    return {
        "key": g["key"], "label": g["label"], "D": D, "Z": Z, "H": H, "exists": exists, "hours": hours,
        "cross": cross, "cap": cap, "demand": demand, "stock": stock, "dcap": dcap, "exposure": exposure,
        "p_seg": p_raw * scale, "cluster": cluster,
        "depots": deps, "zones": zones, "hazards": haz,
        "graph": {"sha256": sha, "p_seg_scale": scale, "p_seg_raw": p_raw.tolist(), "outage_target": OUTAGE_TARGET, "road_graph": g["road_graph"], "sources": g["sources"], "epistemic": g["epistemic"],
                  "element_types": [h.get("element_types", {}) for h in g["hazards"]], "km": km, "polylines": poly,
                  "dropped_sites": g.get("dropped_sites", [])},
    }


def build_network(key: str) -> dict:
    if key not in THEATERS:
        return network_from_graph(*load_graph(key))
    th = THEATERS[key]
    deps, zones, haz = th["depots"], th["zones"], th["hazards"]
    lat0 = np.mean([d[1] for d in deps + zones])
    lon0 = np.mean([d[2] for d in deps + zones])
    dp = [_xy(d[1], d[2], lat0, lon0) for d in deps]
    zp = [_xy(z[1], z[2], lat0, lon0) for z in zones]
    hp = [_xy(h[1], h[2], lat0, lon0) for h in haz]
    D, Z, H = len(deps), len(zones), len(haz)
    exists = np.zeros((D, Z), bool)
    hours = np.zeros((D, Z))
    cross = np.zeros((D, Z, H), bool)
    for d in range(D):
        for z in range(Z):
            km = float(np.linalg.norm(dp[d] - zp[z]))
            if km > th["max_km"]:
                continue
            exists[d, z] = True
            hours[d, z] = 1.0 + km * th["road_factor"] / th["speed_kmh"]
            for h in range(H):
                cross[d, z, h] = _seg_dist(hp[h], dp[d], zp[z]) <= haz[h][3]
    # every zone must have at least two candidate routes
    for z in range(Z):
        if exists[:, z].sum() < 2:
            raise ValueError(f"{key}: zone {zones[z][0]} has <2 routes")
    trips = np.where(exists, th["horizon_h"] / (2.0 * hours + 2.0), 0.0)
    cap = trips * th["truck_t_per_h"] * 6.0  # tonnes over the horizon
    base = np.array([z[3] for z in zones], float)
    demand = base[:, None] * TIER_SHARE[None, :] * 10.0  # (Z,T) tonnes
    stock = 1.15 * demand.sum(0)  # (T,)
    dcap = np.array([d[3] for d in deps], float)
    dcap = dcap / dcap.sum() * 1.6 * stock.sum()
    rng = np.random.default_rng(sum(map(ord, key)))  # stable across processes (no str hash)
    exposure = rng.uniform(0.5, 1.5, Z)
    return {
        "key": key, "label": th["label"], "D": D, "Z": Z, "H": H, "exists": exists, "hours": hours,
        "cross": cross, "cap": cap, "demand": demand, "stock": stock, "dcap": dcap, "exposure": exposure,
        "p_seg": np.array([h[4] for h in haz]), "cluster": np.array([h[5] for h in haz], int),
        "depots": deps, "zones": zones, "hazards": haz,
    }


def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2.0 * r * math.asin(min(1.0, math.sqrt(a)))


def attach_airlift(net: dict, *, fleet_frac: float = 0.40, n_hubs: int = 2, p_air_fail: float = 0.04) -> dict:
    """Attach constrained emergency helicopter/airlift staging from top-K regional hubs.

    Synthetic T0 planning assumptions (tagged L0/synthetic):
      * Top ``n_hubs`` depots by raw capacity act as helicopter staging hubs.
      * Total 72h fleet lift across hubs equals ``fleet_frac`` of total base demand tonnage,
        split proportionally to hub capacity.
      * Helicopters bypass road hazards (bridges/landslides/floods) and incur only an
        independent corridor weather/LZ disruption probability ``p_air_fail``.
    """
    D, Z = net["D"], net["Z"]
    k = max(1, min(int(n_hubs), D))
    hub_order = sorted(range(D), key=lambda d: (-float(net["depots"][d][3]), d))
    hubs = hub_order[:k]
    is_hub = np.zeros(D, bool)
    is_hub[hubs] = True
    raw_caps = np.array([float(net["depots"][d][3]) for d in range(D)], float)
    hub_cap = np.zeros(D, float)
    fleet_total = float(fleet_frac) * float(net["demand"].sum())
    hub_raw_sum = max(float(raw_caps[hubs].sum()), 1e-12)
    for d in hubs:
        hub_cap[d] = fleet_total * (raw_caps[d] / hub_raw_sum)
    air_exists = np.zeros((D, Z), bool)
    air_km = np.zeros((D, Z), float)
    air_hours = np.zeros((D, Z), float)
    air_cap = np.zeros((D, Z), float)
    zone_tot = net["demand"].sum(axis=1)
    for d in hubs:
        dlat, dlon = float(net["depots"][d][1]), float(net["depots"][d][2])
        for z in range(Z):
            zlat, zlon = float(net["zones"][z][1]), float(net["zones"][z][2])
            km = _haversine_km(dlat, dlon, zlat, zlon)
            air_exists[d, z] = True
            air_km[d, z] = km
            air_hours[d, z] = 0.75 + km / 180.0
            air_cap[d, z] = min(hub_cap[d], 1.25 * float(zone_tot[z]))
    net["airlift"] = {
        "hubs": hubs,
        "is_hub": is_hub,
        "hub_cap": hub_cap,
        "exists": air_exists,
        "km": air_km,
        "hours": air_hours,
        "cap": air_cap,
        "fleet_frac": float(fleet_frac),
        "fleet_total_t": fleet_total,
        "p_fail": float(p_air_fail),
    }
    return net


def generate_worlds(net: dict, n: int, seed: int) -> dict:
    """Correlated outage worlds (Gaussian copula). Returns route mask (n,D,Z) and demand (n,Z,T)."""
    rng = np.random.default_rng(seed)
    H = net["H"]
    n_cl = int(net["cluster"].max()) + 1
    storm = rng.standard_normal(n)
    clus = rng.standard_normal((n, n_cl))
    idio = rng.standard_normal((n, H))
    z = RHO_STORM * storm[:, None] + RHO_CLUSTER * clus[:, net["cluster"]] + math.sqrt(1 - RHO_STORM**2 - RHO_CLUSTER**2 + 1e-12) * idio
    thr = np.array([NormalDist().inv_cdf(p) for p in net["p_seg"]])
    seg_fail = z < thr[None, :]
    blocked = np.einsum("nh,dzh->ndz", seg_fail.astype(np.int32), net["cross"].astype(np.int32)) > 0
    local = rng.random((n,) + net["exists"].shape) < P_LOCAL * (1.0 + 0.5 * np.maximum(storm, 0))[:, None, None]
    mask = net["exists"][None] & ~blocked & ~local
    surge = 1.0 + 0.25 * np.maximum(storm, 0)[:, None] * net["exposure"][None, :]
    demand = net["demand"][None] * surge[:, :, None]
    out = {"mask": mask, "demand": demand, "storm": storm, "seg_fail": seg_fail}
    if "airlift" in net:
        air = net["airlift"]
        rng_air = np.random.default_rng(int(seed) + 7_777_777)
        air_open = rng_air.random((n,) + air["exists"].shape) >= air["p_fail"]
        out["air_mask"] = air["exists"][None] & air_open
    return out


# ----------------------------------------------------------------------------------------------
# Float64 exact pieces: LP recourse / oracle, greedy, verifier (host, numpy + scipy HiGHS)
# ----------------------------------------------------------------------------------------------
def _lp(net, mask, demand, x=None, oracle=False):
    """Max priority-weighted delivery. Fixed stock x (D,T) or (oracle) stock chosen per world."""
    from scipy.optimize import linprog  # noqa: PLC0415
    from scipy.sparse import coo_matrix  # noqa: PLC0415

    D, Z, T = net["D"], net["Z"], len(TIERS)
    routes = [(d, z) for d in range(D) for z in range(Z) if mask[d, z]]
    nf = len(routes) * T
    nx = D * T if oracle else 0
    if nf == 0:  # every route cut (real hazard graphs do produce such worlds): nothing can be delivered
        xs = np.zeros((D, T)) if oracle else np.asarray(x, float)
        return np.maximum(xs, 0.0), np.zeros((T, D, Z))
    cost = np.zeros(nf + nx)
    hmax = net["hours"].max()
    for r, (d, z) in enumerate(routes):
        for t in range(T):
            cost[r * T + t] = -TIER_W[t] + 1e-4 * net["hours"][d, z] / hmax
    rows, cols, vals, rhs = [], [], [], []
    ri = 0

    def add(entries, b):
        nonlocal ri
        for c, v in entries:
            rows.append(ri); cols.append(c); vals.append(v)
        rhs.append(b); ri += 1

    for d in range(D):
        for t in range(T):
            ent = [(r * T + t, 1.0) for r, (dd, _) in enumerate(routes) if dd == d]
            if oracle:
                add(ent + [(nf + d * T + t, -1.0)], 0.0)
            elif ent:
                add(ent, float(x[d, t]))
    for z in range(Z):
        for t in range(T):
            ent = [(r * T + t, 1.0) for r, (_, zz) in enumerate(routes) if zz == z]
            if ent:
                add(ent, float(demand[z, t]))
    for r, (d, z) in enumerate(routes):
        add([(r * T + t, 1.0) for t in range(T)], float(net["cap"][d, z]))
    if oracle:
        for t in range(T):
            add([(nf + d * T + t, 1.0) for d in range(D)], float(net["stock"][t]))
        for d in range(D):
            add([(nf + d * T + t, 1.0) for t in range(T)], float(net["dcap"][d]))
    A = coo_matrix((vals, (rows, cols)), shape=(ri, nf + nx)).tocsr()
    res = linprog(cost, A_ub=A, b_ub=np.array(rhs), bounds=(0, None), method="highs")
    if res.status != 0:
        raise RuntimeError(f"LP failed: {res.message}")
    F = np.zeros((T, D, Z))
    for r, (d, z) in enumerate(routes):
        F[:, d, z] = res.x[r * T:(r + 1) * T]
    xs = res.x[nf:].reshape(D, T) if oracle else np.asarray(x, float)
    return np.maximum(xs, 0.0), np.maximum(F, 0.0)


def project_stock(net, x):
    """Exact float64 projection of stock onto {x>=0, sum_d x_dt <= S_t, sum_t x_dt <= dcap_d}."""
    x = np.maximum(np.asarray(x, float), 0.0).copy()
    for t in range(x.shape[1]):
        s = x[:, t].sum()
        if s > net["stock"][t]:
            x[:, t] *= net["stock"][t] / s
    for _ in range(64):
        over = x.sum(1) - net["dcap"]
        if (over <= 1e-12).all():
            break
        for d in np.where(over > 1e-12)[0]:
            spill = x[d] * (over[d] / x[d].sum())
            x[d] -= spill
            room = np.maximum(net["dcap"] - x.sum(1), 0.0)
            room[d] = 0.0
            if room.sum() > 0:
                x += np.outer(room / room.sum(), spill) * np.minimum(1.0, room.sum() / max(spill.sum(), 1e-12))
    x = np.minimum(x, x * np.minimum(1.0, net["dcap"] / np.maximum(x.sum(1), 1e-12))[:, None])
    return x


def arm_a_stock(net):
    hrs = np.where(net["exists"], net["hours"], np.inf)
    nearest = hrs.argmin(0)
    x = np.zeros((net["D"], len(TIERS)))
    for z, d in enumerate(nearest):
        x[d] += net["demand"][z]
    x *= (net["stock"] / net["demand"].sum(0))[None, :]
    return project_stock(net, x)


def greedy_dispatch(net, x, mask, demand):
    """Arm A recourse: medical first; zones by weighted need; depots by travel time; open routes only."""
    D, Z, T = net["D"], net["Z"], len(TIERS)
    F = np.zeros((T, D, Z))
    left = x.copy()
    capl = net["cap"].copy()
    order_z = np.argsort(-(demand * TIER_W).sum(1), kind="stable")
    for t in range(T):
        for z in order_z:
            need = demand[z, t]
            for d in np.argsort(np.where(net["exists"][:, z], net["hours"][:, z], np.inf), kind="stable"):
                if need <= 0:
                    break
                if not mask[d, z]:
                    continue
                q = min(left[d, t], capl[d, z], need)
                if q > 0:
                    F[t, d, z] += q; left[d, t] -= q; capl[d, z] -= q; need -= q
    return F


def nominal_plan(net):
    return _lp(net, net["exists"], net["demand"], oracle=True)


def execute_nominal(net, F_nom, mask, demand):
    """Arm B recourse: the nominal plan as written. Flows on cut routes are lost; no rerouting."""
    F = F_nom * mask[None].astype(float)
    got = F.sum(1)  # (T,Z)
    scale = np.minimum(1.0, demand.T / np.maximum(got, 1e-15))
    return F * scale[:, None, :]


def repair_flows(net, F, x, mask, demand):
    """Float64 repair of approximate (Sinkhorn) flows: only scales down, so every bound holds."""
    F = np.maximum(np.asarray(F, float), 0.0) * mask[None].astype(float)
    F *= np.minimum(1.0, net["cap"] / np.maximum(F.sum(0), 1e-15))[None]
    F *= np.minimum(1.0, x.T / np.maximum(F.sum(2), 1e-15))[:, :, None]
    F *= np.minimum(1.0, demand.T / np.maximum(F.sum(1), 1e-15))[:, None, :]
    return F


TOL = 1e-7


def _lp_multimodal(net, mask, air_mask, demand, x=None, oracle=False):
    """Exact float64 multi-modal (road + constrained emergency airlift) LP."""
    from scipy.optimize import linprog  # noqa: PLC0415
    from scipy.sparse import coo_matrix  # noqa: PLC0415

    air = net["airlift"]
    D, Z, T = net["D"], net["Z"], len(TIERS)
    road_routes = [(d, z) for d in range(D) for z in range(Z) if mask[d, z]]
    air_routes = [(d, z) for d in range(D) for z in range(Z) if air_mask[d, z]]
    nr = len(road_routes) * T
    na = len(air_routes) * T
    nf = nr + na
    nx = D * T if oracle else 0
    if nf == 0:
        xs = np.zeros((D, T)) if oracle else np.asarray(x, float)
        return np.maximum(xs, 0.0), np.zeros((T, D, Z)), np.zeros((T, D, Z))
    cost = np.zeros(nf + nx)
    hmax = max(float(net["hours"].max()), 1e-6)
    ahmax = max(float(air["hours"].max()), 1e-6)
    for r, (d, z) in enumerate(road_routes):
        for t in range(T):
            cost[r * T + t] = -TIER_W[t] + 1e-4 * net["hours"][d, z] / hmax
    for r, (d, z) in enumerate(air_routes):
        for t in range(T):
            cost[nr + r * T + t] = -TIER_W[t] + 5e-4 * (1.0 + air["hours"][d, z] / ahmax)
    rows, cols, vals, rhs = [], [], [], []
    ri = 0

    def add(entries, b):
        nonlocal ri
        for c, v in entries:
            rows.append(ri); cols.append(c); vals.append(v)
        rhs.append(b); ri += 1

    for d in range(D):
        for t in range(T):
            ent = [(r * T + t, 1.0) for r, (dd, _) in enumerate(road_routes) if dd == d]
            ent += [(nr + r * T + t, 1.0) for r, (dd, _) in enumerate(air_routes) if dd == d]
            if oracle:
                add(ent + [(nf + d * T + t, -1.0)], 0.0)
            elif ent:
                add(ent, float(x[d, t]))
    for z in range(Z):
        for t in range(T):
            ent = [(r * T + t, 1.0) for r, (_, zz) in enumerate(road_routes) if zz == z]
            ent += [(nr + r * T + t, 1.0) for r, (_, zz) in enumerate(air_routes) if zz == z]
            if ent:
                add(ent, float(demand[z, t]))
    for r, (d, z) in enumerate(road_routes):
        add([(r * T + t, 1.0) for t in range(T)], float(net["cap"][d, z]))
    for r, (d, z) in enumerate(air_routes):
        add([(nr + r * T + t, 1.0) for t in range(T)], float(air["cap"][d, z]))
    for d in air["hubs"]:
        ent = [(nr + r * T + t, 1.0) for r, (dd, _) in enumerate(air_routes) if dd == d for t in range(T)]
        if ent:
            add(ent, float(air["hub_cap"][d]))
    if oracle:
        for t in range(T):
            add([(nf + d * T + t, 1.0) for d in range(D)], float(net["stock"][t]))
        for d in range(D):
            add([(nf + d * T + t, 1.0) for t in range(T)], float(net["dcap"][d]))
    A = coo_matrix((vals, (rows, cols)), shape=(ri, nf + nx)).tocsr()
    res = linprog(cost, A_ub=A, b_ub=np.array(rhs), bounds=(0, None), method="highs")
    if res.status != 0:
        raise RuntimeError(f"multimodal LP failed: {res.message}")
    F_road = np.zeros((T, D, Z))
    for r, (d, z) in enumerate(road_routes):
        F_road[:, d, z] = res.x[r * T:(r + 1) * T]
    F_air = np.zeros((T, D, Z))
    for r, (d, z) in enumerate(air_routes):
        F_air[:, d, z] = res.x[nr + r * T:nr + (r + 1) * T]
    xs = res.x[nf:].reshape(D, T) if oracle else np.asarray(x, float)
    return np.maximum(xs, 0.0), np.maximum(F_road, 0.0), np.maximum(F_air, 0.0)


def greedy_dispatch_multimodal(net, x, mask, air_mask, demand):
    """Arm A multi-modal recourse: road greedy first, then constrained helicopter airlift from hubs."""
    F_road = greedy_dispatch(net, x, mask, demand)
    air = net["airlift"]
    D, Z, T = net["D"], net["Z"], len(TIERS)
    F_air = np.zeros((T, D, Z))
    left = np.maximum(x - F_road.sum(2).T, 0.0)
    rem_dem = np.maximum(demand - F_road.sum(1).T, 0.0)
    air_capl = air["cap"].copy()
    hub_capl = air["hub_cap"].copy()
    order_z = np.argsort(-(rem_dem * TIER_W).sum(1), kind="stable")
    for t in range(T):
        for z in order_z:
            need = rem_dem[z, t]
            if need <= 1e-12:
                continue
            for d in np.argsort(np.where(air["exists"][:, z], air["hours"][:, z], np.inf), kind="stable"):
                if need <= 1e-12:
                    break
                if not air_mask[d, z]:
                    continue
                q = min(left[d, t], air_capl[d, z], hub_capl[d], need)
                if q > 0:
                    F_air[t, d, z] += q
                    left[d, t] -= q
                    air_capl[d, z] -= q
                    hub_capl[d] -= q
                    need -= q
    return F_road, F_air


def repair_flows_multimodal(net, F_road, F_air, x, mask, air_mask, demand):
    """Float64 scale-down repair of multi-modal Sinkhorn flows: guarantees 0 constraint violations."""
    air = net["airlift"]
    Fr = np.maximum(np.asarray(F_road, float), 0.0) * mask[None].astype(float)
    Fa = np.maximum(np.asarray(F_air, float), 0.0) * air_mask[None].astype(float)
    Fr *= np.minimum(1.0, net["cap"] / np.maximum(Fr.sum(0), 1e-15))[None]
    Fa *= np.minimum(1.0, air["cap"] / np.maximum(Fa.sum(0), 1e-15))[None]
    Fa *= np.minimum(1.0, air["hub_cap"] / np.maximum(Fa.sum((0, 2)), 1e-15))[None, :, None]
    used_dt = Fr.sum(2) + Fa.sum(2)
    s_dt = np.minimum(1.0, x.T / np.maximum(used_dt, 1e-15))
    Fr *= s_dt[:, :, None]
    Fa *= s_dt[:, :, None]
    got_tz = Fr.sum(1) + Fa.sum(1)
    s_tz = np.minimum(1.0, demand.T / np.maximum(got_tz, 1e-15))
    Fr *= s_tz[:, None, :]
    Fa *= s_tz[:, None, :]
    return Fr, Fa


def verify(net, x, F, mask, demand, F_air=None, air_mask=None) -> dict:
    """Independent float64 verifier. Returns violation counts, raw + reachable unmet %, and disconnected %."""
    if F_air is None:
        F_tot = F
        viol = {
            "negative": int((F < -TOL).sum() + (x < -TOL).sum()),
            "blocked_edge": int((np.abs(F) * (~mask)[None] > TOL).sum()),
            "route_capacity": int((F.sum(0) > net["cap"] * (1 + TOL) + TOL).sum()),
            "depot_conservation": int((F.sum(2) > x.T * (1 + TOL) + TOL).sum()),
            "over_delivery": int((F.sum(1) > demand.T * (1 + TOL) + TOL).sum()),
            "stock_total": int((x.sum(0) > net["stock"] * (1 + TOL) + TOL).sum()),
            "depot_capacity": int((x.sum(1) > net["dcap"] * (1 + TOL) + TOL).sum()),
        }
    else:
        air = net["airlift"]
        F_tot = F + F_air
        viol = {
            "negative": int((F < -TOL).sum() + (F_air < -TOL).sum() + (x < -TOL).sum()),
            "blocked_edge": int((np.abs(F) * (~mask)[None] > TOL).sum()),
            "blocked_air_edge": int((np.abs(F_air) * (~air_mask)[None] > TOL).sum()),
            "route_capacity": int((F.sum(0) > net["cap"] * (1 + TOL) + TOL).sum()),
            "air_route_capacity": int((F_air.sum(0) > air["cap"] * (1 + TOL) + TOL).sum()),
            "air_hub_capacity": int((F_air.sum((0, 2)) > air["hub_cap"] * (1 + TOL) + TOL).sum()),
            "depot_conservation": int((F_tot.sum(2) > x.T * (1 + TOL) + TOL).sum()),
            "over_delivery": int((F_tot.sum(1) > demand.T * (1 + TOL) + TOL).sum()),
            "stock_total": int((x.sum(0) > net["stock"] * (1 + TOL) + TOL).sum()),
            "depot_capacity": int((x.sum(1) > net["dcap"] * (1 + TOL) + TOL).sum()),
        }
    W = TIER_W[:, None] * demand.T  # (T,Z)
    total = float(W.sum())
    delivered = np.minimum(F_tot.sum(1), demand.T)  # (T,Z)
    unmet = float((TIER_W[:, None] * (demand.T - delivered)).sum())
    road_reach_z = mask.any(axis=0)
    road_reach_tot = float(W[:, road_reach_z].sum())
    disc_demand_pct = float(100.0 * (total - road_reach_tot) / max(total, 1e-15))
    disc_zone_frac = float((~road_reach_z).mean())
    eff_reach_z = road_reach_z if air_mask is None else (mask | air_mask).any(axis=0)
    eff_reach_tot = float(W[:, eff_reach_z].sum())
    if eff_reach_tot > 1e-12:
        reach_unmet = float((TIER_W[:, None] * (demand.T[:, eff_reach_z] - delivered[:, eff_reach_z])).sum())
        reachable_unmet_pct = float(100.0 * reach_unmet / eff_reach_tot)
    else:
        reachable_unmet_pct = None
    if F_air is not None:
        w_deliv = float((TIER_W[:, None] * delivered).sum())
        w_air = float((TIER_W[:, None] * np.minimum(F_air.sum(1), demand.T)).sum())
        air_share_pct = float(100.0 * min(w_air, w_deliv) / w_deliv) if w_deliv > 1e-12 else 0.0
    else:
        air_share_pct = 0.0
    return {
        "violations": viol,
        "unmet_pct": float(100.0 * unmet / max(total, 1e-15)),
        "reachable_unmet_pct": reachable_unmet_pct,
        "disconnected_demand_pct": disc_demand_pct,
        "disconnected_zone_frac": disc_zone_frac,
        "airlift_delivered_share_pct": air_share_pct,
    }


_WORKER_NET: dict | None = None


def _init_worker(net: dict):
    global _WORKER_NET
    _WORKER_NET = net


def _oracle_job(args):
    key, mask, demand = args
    net = _WORKER_NET if (_WORKER_NET is not None and _WORKER_NET["key"] == key) else build_network(key)
    x, F = _lp(net, mask, demand, oracle=True)
    v = verify(net, x, F, mask, demand)
    return v["unmet_pct"], v["reachable_unmet_pct"]


def _lp_recourse_job(args):
    key, x, mask, demand = args
    net = _WORKER_NET if (_WORKER_NET is not None and _WORKER_NET["key"] == key) else build_network(key)
    _, F = _lp(net, mask, demand, x=x)
    v = verify(net, x, F, mask, demand)
    return v["unmet_pct"], v["reachable_unmet_pct"], sum(v["violations"].values())


def _oracle_mm_job(args):
    key, mask, air_mask, demand = args
    net = _WORKER_NET
    x, Fr, Fa = _lp_multimodal(net, mask, air_mask, demand, oracle=True)
    v = verify(net, x, Fr, mask, demand, F_air=Fa, air_mask=air_mask)
    return v["unmet_pct"], v["reachable_unmet_pct"], v["airlift_delivered_share_pct"]


def _lp_mm_recourse_job(args):
    key, x, mask, air_mask, demand = args
    net = _WORKER_NET
    _, Fr, Fa = _lp_multimodal(net, mask, air_mask, demand, x=x)
    v = verify(net, x, Fr, mask, demand, F_air=Fa, air_mask=air_mask)
    return v["unmet_pct"], v["reachable_unmet_pct"], v["airlift_delivered_share_pct"], sum(v["violations"].values())


def _pmap_jobs(fn, jobs, workers, *, net=None):
    w = min(int(workers), 32)
    if net is not None:
        _init_worker(net)
    if w <= 1:
        return [fn(j) for j in jobs]
    with ThreadPoolExecutor(max_workers=w) as ex:
        return list(ex.map(fn, jobs))


# ----------------------------------------------------------------------------------------------
# JAX kernels: capacity-constrained log-domain Sinkhorn recourse + minimax-regret optimiser
# ----------------------------------------------------------------------------------------------
def make_kernels(net, eps: float, iters: int):
    jax = tc.jax_mod()
    jnp = jax.numpy
    D, Z, T = net["D"], net["Z"], len(TIERS)
    norm = float(net["demand"].sum())
    costn = jnp.asarray(np.where(net["exists"], net["hours"] / net["hours"].max(), 0.0), jnp.float32)
    capn = jnp.asarray(np.maximum(net["cap"], 1e-9) / norm, jnp.float32)
    w = jnp.asarray(TIER_W, jnp.float32)
    pen = 1.5 + 2.0 * w / w.max()  # unmet penalty per tier, > any route cost
    stockn = jnp.asarray(net["stock"] / norm, jnp.float32)
    dcapn = jnp.asarray(net["dcap"] / norm, jnp.float32)
    NEG = -1e9

    def logkernel(mask):
        L = jnp.zeros((T, D + 1, Z + 1), jnp.float32)
        real = jnp.where(mask > 0, -costn / eps, NEG)
        L = L.at[:, :D, :Z].set(jnp.broadcast_to(real, (T, D, Z)))
        L = L.at[:, D, :Z].set(jnp.broadcast_to((-pen / eps)[:, None], (T, Z)))
        return L

    def sinkhorn(x, n, mask):
        """x (D,T) stock, n (Z,T) demand, mask (D,Z) -> P (T,D+1,Z+1), all normalised by total demand."""
        tn, ts = n.sum(0), x.sum(0)
        la = jnp.log(jnp.concatenate([x.T, tn[:, None]], 1) + 1e-12)
        lb = jnp.log(jnp.concatenate([n.T, ts[:, None]], 1) + 1e-12)
        L = logkernel(mask)
        lcap = jnp.log(capn)

        def body(carry, _):
            f, g, h = carry
            H = jnp.zeros((D + 1, Z + 1), jnp.float32).at[:D, :Z].set(h)
            f = la - jax.nn.logsumexp(g[:, None, :] + L + H[None], axis=2)
            g = lb - jax.nn.logsumexp(f[:, :, None] + L + H[None], axis=1)
            s = jax.nn.logsumexp(f[:, :D, None] + g[:, None, :Z] + L[:, :D, :Z], axis=0)
            h = jnp.minimum(0.0, lcap - s)
            return (f, g, h), None

        init = (jnp.zeros((T, D + 1)), jnp.zeros((T, Z + 1)), jnp.zeros((D, Z)))
        (f, g, h), _ = jax.lax.scan(body, init, None, length=iters)
        H = jnp.zeros((D + 1, Z + 1), jnp.float32).at[:D, :Z].set(h)
        return jnp.exp(f[:, :, None] + g[:, None, :] + L + H[None])

    def unmet(x, n, mask):
        P = sinkhorn(x, n, mask)
        return (w[:, None] * P[:, D, :Z]).sum() / (w[:, None] * n.T).sum()

    def stock_from_logits(a):
        x = stockn[None, :] * jax.nn.softmax(a, axis=0)
        over = jax.nn.relu(x.sum(1) - dcapn)
        return x, (over**2).sum()

    def loss_one(a, n, mask):
        x, pen_c = stock_from_logits(a)
        return unmet(x, n, mask) + 50.0 * pen_c

    vg_one = jax.value_and_grad(loss_one)

    def batched_vg(a, n, mask):  # one stock vector, a batch of worlds -> per-world values and grads
        return jax.vmap(vg_one, in_axes=(None, 0, 0))(a, n, mask)

    def hindsight(a0, n, mask, steps, lr):  # per-world stock optimisation (vmapped Adam)
        def one(n1, m1):
            def body(carry, i):
                a, m, v = carry
                val, g = vg_one(a, n1, m1)
                m = 0.9 * m + 0.1 * g
                v = 0.999 * v + 0.001 * g * g
                k = i + 1.0
                a = a - lr * (m / (1 - 0.9**k)) / (jnp.sqrt(v / (1 - 0.999**k)) + 1e-8)
                return (a, m, v), val
            (a, _, _), vals = jax.lax.scan(body, (a0, jnp.zeros_like(a0), jnp.zeros_like(a0)), jnp.arange(steps, dtype=jnp.float32))
            final, _ = vg_one(a, n1, m1)
            return jnp.minimum(final, vals.min())
        return jax.vmap(one)(n, mask)

    def flows(a_or_x, n, mask, is_logits=False):
        x = stock_from_logits(a_or_x)[0] if is_logits else a_or_x
        return jax.vmap(sinkhorn, in_axes=(None, 0, 0))(x, n, mask)

    return {"norm": norm, "sinkhorn": sinkhorn, "unmet": unmet, "batched_vg": batched_vg,
            "hindsight": hindsight, "flows": flows, "stock_from_logits": stock_from_logits}


def optimise_theater(net, train, cfg, timings, prefix):
    """Minimax-regret pre-positioning on TPU (pmap over chips x vmap over worlds)."""
    jax = tc.jax_mod()
    jnp = jax.numpy
    ndev = jax.local_device_count()
    K = make_kernels(net, cfg["eps"], cfg["iters"])
    norm = K["norm"]
    n_tr = jnp.asarray(train["demand"] / norm, jnp.float32)
    m_tr = jnp.asarray(train["mask"].astype(np.float32))
    n_sh, m_sh = tc.shard_batch(n_tr, ndev), tc.shard_batch(m_tr, ndev)
    D, T = net["D"], len(TIERS)

    # Warm start from the nominal plan's stock (B), expressed as logits.
    xB, _ = nominal_plan(net)
    a0 = jnp.asarray(np.log(np.maximum(xB / net["stock"][None, :], 1e-4)), jnp.float32)

    p_hind = jax.pmap(lambda n, m: K["hindsight"](a0, n, m, cfg["inner_steps"], cfg["inner_lr"]))
    t0 = time.perf_counter()
    oracle = tc.block(p_hind(n_sh, m_sh))
    timings[f"{prefix}_hindsight_first_s"] = round(time.perf_counter() - t0, 3)
    oracle = tc.unshard(oracle)

    p_vg = jax.pmap(K["batched_vg"], in_axes=(None, 0, 0))
    a = a0
    m_ = jnp.zeros_like(a)
    v_ = jnp.zeros_like(a)
    tau = cfg["tau"]
    hist = []
    t1 = time.perf_counter()
    step_times = []
    for k in range(1, cfg["outer_steps"] + 1):
        ts = time.perf_counter()
        vals, grads = p_vg(a, n_sh, m_sh)
        vals, grads = tc.unshard(vals), tc.unshard(grads)
        regret = vals - oracle
        wts = jax.nn.softmax(regret / tau)
        g = jnp.tensordot(wts, grads, axes=1)
        m_ = 0.9 * m_ + 0.1 * g
        v_ = 0.999 * v_ + 0.001 * g * g
        a = a - cfg["outer_lr"] * (m_ / (1 - 0.9**k)) / (jnp.sqrt(v_ / (1 - 0.999**k)) + 1e-8)
        a.block_until_ready()
        step_times.append(time.perf_counter() - ts)
        if k == 1 or k % max(1, cfg["outer_steps"] // 10) == 0 or k == cfg["outer_steps"]:
            hist.append({"step": k, "max_regret_pct": float(100 * regret.max()), "mean_unmet_pct": float(100 * vals.mean())})
    timings[f"{prefix}_outer_total_s"] = round(time.perf_counter() - t1, 3)
    timings[f"{prefix}_outer_first_step_s"] = round(step_times[0], 3)
    steady = step_times[1:] or step_times
    timings[f"{prefix}_outer_steady_step_s"] = round(float(np.median(steady)), 5)
    timings[f"{prefix}_worlds_per_s_steady"] = round(train["mask"].shape[0] / float(np.median(steady)), 1)
    x = np.asarray(K["stock_from_logits"](a)[0], np.float64) * norm
    return project_stock(net, x), hist, K, np.asarray(oracle)


def tpu_recourse(net, K, x, worlds):
    """C's per-world dispatch: Sinkhorn on device (pmap x vmap), float64 repair on host."""
    jax = tc.jax_mod()
    jnp = jax.numpy
    ndev = jax.local_device_count()
    norm = K["norm"]
    n = worlds["demand"].shape[0]
    pad = (-n) % ndev
    dem = np.concatenate([worlds["demand"], worlds["demand"][:pad]]) if pad else worlds["demand"]
    msk = np.concatenate([worlds["mask"], worlds["mask"][:pad]]) if pad else worlds["mask"]
    f = jax.pmap(lambda nn, mm: K["flows"](jnp.asarray(x / norm, jnp.float32), nn, mm))
    P = f(tc.shard_batch(jnp.asarray(dem / norm, jnp.float32), ndev), tc.shard_batch(jnp.asarray(msk.astype(np.float32)), ndev))
    P = np.asarray(tc.unshard(P), np.float64)[:n]
    D, Z = net["D"], net["Z"]
    return P[:, :, :D, :Z] * norm


def make_kernels_multimodal(net, eps: float, iters: int):
    """Multi-modal (road + constrained emergency airlift) log-domain Sinkhorn kernels."""
    jax = tc.jax_mod()
    jnp = jax.numpy
    air = net["airlift"]
    D, Z, T = net["D"], net["Z"], len(TIERS)
    norm = float(net["demand"].sum())
    cost_road = jnp.asarray(np.where(net["exists"], net["hours"] / max(float(net["hours"].max()), 1e-6), 0.0), jnp.float32)
    ahmax = max(float(air["hours"].max()), 1e-6)
    cost_air = jnp.asarray(np.where(air["exists"], 1.15 + 0.25 * air["hours"] / ahmax, 0.0), jnp.float32)
    cap_road = jnp.asarray(np.maximum(net["cap"], 1e-9) / norm, jnp.float32)
    cap_air = jnp.asarray(np.maximum(air["cap"], 1e-9) / norm, jnp.float32)
    cap_hub = jnp.asarray(np.maximum(air["hub_cap"], 1e-9) / norm, jnp.float32)
    w = jnp.asarray(TIER_W, jnp.float32)
    pen = 1.5 + 2.0 * w / w.max()  # [3.5, 2.0] > cost_air (<=1.40) > cost_road (<=1.0)
    stockn = jnp.asarray(net["stock"] / norm, jnp.float32)
    dcapn = jnp.asarray(net["dcap"] / norm, jnp.float32)
    NEG = -1e9
    lcap_road = jnp.log(cap_road)
    lcap_air = jnp.log(cap_air)
    lcap_hub = jnp.log(cap_hub)
    L_unmet = jnp.broadcast_to((-pen / eps)[:, None], (T, Z))

    def sinkhorn_mm(x, n, mask, air_mask):
        tn, ts = n.sum(0), x.sum(0)
        la = jnp.log(jnp.concatenate([x.T, tn[:, None]], 1) + 1e-12)
        lb = jnp.log(jnp.concatenate([n.T, ts[:, None]], 1) + 1e-12)
        L_road = jnp.broadcast_to(jnp.where(mask > 0, -cost_road / eps, NEG), (T, D, Z))
        L_air = jnp.broadcast_to(jnp.where(air_mask > 0, -cost_air / eps, NEG), (T, D, Z))

        def body(carry, _):
            f, g, hr, ha, uh = carry
            A_eff = jnp.logaddexp(L_road + hr[None], L_air + ha[None] + uh[None, :, None])
            L_row = jnp.zeros((T, D + 1, Z + 1), jnp.float32)
            L_row = L_row.at[:, :D, :Z].set(A_eff)
            L_row = L_row.at[:, D, :Z].set(L_unmet)
            f = la - jax.nn.logsumexp(g[:, None, :] + L_row, axis=2)
            g = lb - jax.nn.logsumexp(f[:, :, None] + L_row, axis=1)
            fg = f[:, :D, None] + g[:, None, :Z]
            sr = jax.nn.logsumexp(fg + L_road, axis=0)
            hr = jnp.minimum(0.0, lcap_road - sr)
            sa = jax.nn.logsumexp(fg + L_air + uh[None, :, None], axis=0)
            ha = jnp.minimum(0.0, lcap_air - sa)
            sh = jax.nn.logsumexp(fg + L_air + ha[None], axis=(0, 2))
            uh = jnp.minimum(0.0, lcap_hub - sh)
            return (f, g, hr, ha, uh), None

        init = (jnp.zeros((T, D + 1)), jnp.zeros((T, Z + 1)),
                jnp.zeros((D, Z)), jnp.zeros((D, Z)), jnp.zeros((D,)))
        (f, g, hr, ha, uh), _ = jax.lax.scan(body, init, None, length=iters)
        fg = f[:, :D, None] + g[:, None, :Z]
        P_road = jnp.exp(fg + L_road + hr[None])
        P_air = jnp.exp(fg + L_air + ha[None] + uh[None, :, None])
        P_unmet = jnp.exp(f[:, D:D + 1] + g[:, :Z] + L_unmet)
        return P_road, P_air, P_unmet

    def unmet(x, n, mask, air_mask):
        _, _, P_unmet = sinkhorn_mm(x, n, mask, air_mask)
        return (w[:, None] * P_unmet).sum() / (w[:, None] * n.T).sum()

    def stock_from_logits(a):
        x = stockn[None, :] * jax.nn.softmax(a, axis=0)
        over = jax.nn.relu(x.sum(1) - dcapn)
        return x, (over**2).sum()

    def loss_one(a, n, mask, air_mask):
        x, pen_c = stock_from_logits(a)
        return unmet(x, n, mask, air_mask) + 50.0 * pen_c

    vg_one = jax.value_and_grad(loss_one)

    def batched_vg(a, n, mask, air_mask):
        return jax.vmap(vg_one, in_axes=(None, 0, 0, 0))(a, n, mask, air_mask)

    def hindsight(a0, n, mask, air_mask, steps, lr):
        def one(n1, m1, am1):
            def body(carry, i):
                a, m, v = carry
                val, g = vg_one(a, n1, m1, am1)
                m = 0.9 * m + 0.1 * g
                v = 0.999 * v + 0.001 * g * g
                k = i + 1.0
                a = a - lr * (m / (1 - 0.9**k)) / (jnp.sqrt(v / (1 - 0.999**k)) + 1e-8)
                return (a, m, v), val
            (a, _, _), vals = jax.lax.scan(
                body, (a0, jnp.zeros_like(a0), jnp.zeros_like(a0)), jnp.arange(steps, dtype=jnp.float32)
            )
            final, _ = vg_one(a, n1, m1, am1)
            return jnp.minimum(final, vals.min())
        return jax.vmap(one)(n, mask, air_mask)

    def flows(x, n, mask, air_mask):
        Pr, Pa, _ = jax.vmap(sinkhorn_mm, in_axes=(None, 0, 0, 0))(x, n, mask, air_mask)
        return Pr, Pa

    return {"norm": norm, "sinkhorn": sinkhorn_mm, "unmet": unmet, "batched_vg": batched_vg,
            "hindsight": hindsight, "flows": flows, "stock_from_logits": stock_from_logits}


def optimise_theater_multimodal(net, train, cfg, timings, prefix):
    """Multi-modal minimax-regret pre-positioning on TPU (road + constrained emergency airlift)."""
    jax = tc.jax_mod()
    jnp = jax.numpy
    ndev = jax.local_device_count()
    K = make_kernels_multimodal(net, cfg["eps"], cfg["iters"])
    norm = K["norm"]
    n_tr = jnp.asarray(train["demand"] / norm, jnp.float32)
    m_tr = jnp.asarray(train["mask"].astype(np.float32))
    am_tr = jnp.asarray(train["air_mask"].astype(np.float32))
    n_sh = tc.shard_batch(n_tr, ndev)
    m_sh = tc.shard_batch(m_tr, ndev)
    am_sh = tc.shard_batch(am_tr, ndev)

    # Warm start blending nominal stock with airlift hub capacity so hubs get gradients cleanly.
    xB, _ = nominal_plan(net)
    hub_prior = np.where(net["airlift"]["is_hub"][:, None], 0.35 * net["stock"][None, :] / max(len(net["airlift"]["hubs"]), 1), 0.0)
    x0 = project_stock(net, 0.65 * xB + hub_prior)
    a0 = jnp.asarray(np.log(np.maximum(x0 / net["stock"][None, :], 1e-4)), jnp.float32)

    p_hind = jax.pmap(lambda n, m, am: K["hindsight"](a0, n, m, am, cfg["inner_steps"], cfg["inner_lr"]))
    t0 = time.perf_counter()
    oracle = tc.block(p_hind(n_sh, m_sh, am_sh))
    timings[f"{prefix}_mm_hindsight_first_s"] = round(time.perf_counter() - t0, 3)
    oracle = tc.unshard(oracle)

    p_vg = jax.pmap(K["batched_vg"], in_axes=(None, 0, 0, 0))
    a = a0
    m_ = jnp.zeros_like(a)
    v_ = jnp.zeros_like(a)
    tau = cfg["tau"]
    hist = []
    t1 = time.perf_counter()
    step_times = []
    for k in range(1, cfg["outer_steps"] + 1):
        ts = time.perf_counter()
        vals, grads = p_vg(a, n_sh, m_sh, am_sh)
        vals, grads = tc.unshard(vals), tc.unshard(grads)
        regret = vals - oracle
        wts = jax.nn.softmax(regret / tau)
        g = jnp.tensordot(wts, grads, axes=1)
        m_ = 0.9 * m_ + 0.1 * g
        v_ = 0.999 * v_ + 0.001 * g * g
        a = a - cfg["outer_lr"] * (m_ / (1 - 0.9**k)) / (jnp.sqrt(v_ / (1 - 0.999**k)) + 1e-8)
        a.block_until_ready()
        step_times.append(time.perf_counter() - ts)
        if k == 1 or k % max(1, cfg["outer_steps"] // 10) == 0 or k == cfg["outer_steps"]:
            hist.append({"step": k, "max_regret_pct": float(100 * regret.max()), "mean_unmet_pct": float(100 * vals.mean())})
    timings[f"{prefix}_mm_outer_total_s"] = round(time.perf_counter() - t1, 3)
    timings[f"{prefix}_mm_outer_first_step_s"] = round(step_times[0], 3)
    steady = step_times[1:] or step_times
    timings[f"{prefix}_mm_outer_steady_step_s"] = round(float(np.median(steady)), 5)
    timings[f"{prefix}_mm_worlds_per_s_steady"] = round(train["mask"].shape[0] / float(np.median(steady)), 1)
    x = np.asarray(K["stock_from_logits"](a)[0], np.float64) * norm
    return project_stock(net, x), hist, K, np.asarray(oracle)


def tpu_recourse_multimodal(net, K, x, worlds):
    """C multi-modal per-world dispatch: road + emergency airlift Sinkhorn on TPU."""
    jax = tc.jax_mod()
    jnp = jax.numpy
    ndev = jax.local_device_count()
    norm = K["norm"]
    n = worlds["demand"].shape[0]
    pad = (-n) % ndev
    dem = np.concatenate([worlds["demand"], worlds["demand"][:pad]]) if pad else worlds["demand"]
    msk = np.concatenate([worlds["mask"], worlds["mask"][:pad]]) if pad else worlds["mask"]
    amsk = np.concatenate([worlds["air_mask"], worlds["air_mask"][:pad]]) if pad else worlds["air_mask"]
    f = jax.pmap(lambda nn, mm, am: K["flows"](jnp.asarray(x / norm, jnp.float32), nn, mm, am))
    Pr, Pa = f(
        tc.shard_batch(jnp.asarray(dem / norm, jnp.float32), ndev),
        tc.shard_batch(jnp.asarray(msk.astype(np.float32)), ndev),
        tc.shard_batch(jnp.asarray(amsk.astype(np.float32)), ndev),
    )
    return np.asarray(tc.unshard(Pr), np.float64)[:n] * norm, np.asarray(tc.unshard(Pa), np.float64)[:n] * norm


# ----------------------------------------------------------------------------------------------
# Evaluation + export
# ----------------------------------------------------------------------------------------------
def summarise(u, oracle, *, reach_u=None, reach_oracle=None, disc_pct=None, disc_z=None, air_share=None):
    u = np.asarray(u, float)
    o = np.asarray(oracle, float)
    reg = np.maximum(u - o, 0.0)
    out = {
        "mean_unmet_pct": float(u.mean()),
        "p95_unmet_pct": float(np.percentile(u, 95)),
        "max_unmet_pct": float(u.max()),
        "cvar95_unmet_pct": float(np.sort(u)[int(0.95 * len(u)):].mean()),
        "mean_regret_pct": float(reg.mean()),
        "p95_regret_pct": float(np.percentile(reg, 95)),
        "max_regret_pct": float(reg.max()),
    }
    if reach_u is not None and reach_oracle is not None:
        pairs = [(float(ru), float(ro)) for ru, ro in zip(reach_u, reach_oracle) if ru is not None and ro is not None]
        n_all_disc = int(len(reach_u) - len(pairs))
        out["reachable_worlds"] = len(pairs)
        out["all_disconnected_worlds"] = n_all_disc
        if pairs:
            ru_arr = np.array([p[0] for p in pairs], float)
            ro_arr = np.array([p[1] for p in pairs], float)
            rreg = np.maximum(ru_arr - ro_arr, 0.0)
            out["reachable_mean_unmet_pct"] = float(ru_arr.mean())
            out["reachable_p95_unmet_pct"] = float(np.percentile(ru_arr, 95))
            out["reachable_max_unmet_pct"] = float(ru_arr.max())
            out["reachable_cvar95_unmet_pct"] = float(np.sort(ru_arr)[int(0.95 * len(ru_arr)):].mean())
            out["reachable_mean_regret_pct"] = float(rreg.mean())
            out["reachable_p95_regret_pct"] = float(np.percentile(rreg, 95))
            out["reachable_max_regret_pct"] = float(rreg.max())
        else:
            for k in ("reachable_mean_unmet_pct", "reachable_p95_unmet_pct", "reachable_max_unmet_pct",
                      "reachable_cvar95_unmet_pct", "reachable_mean_regret_pct", "reachable_p95_regret_pct",
                      "reachable_max_regret_pct"):
                out[k] = 0.0
    if disc_pct is not None:
        dp = np.asarray(disc_pct, float)
        out["disconnected_demand_mean_pct"] = float(dp.mean())
        out["disconnected_demand_p95_pct"] = float(np.percentile(dp, 95))
        out["disconnected_demand_max_pct"] = float(dp.max())
    if disc_z is not None:
        dz = np.asarray(disc_z, float)
        out["disconnected_zone_mean_frac"] = float(dz.mean())
    if air_share is not None:
        ash = np.asarray(air_share, float)
        out["airlift_delivered_share_mean_pct"] = float(ash.mean())
        out["airlift_delivered_share_p95_pct"] = float(np.percentile(ash, 95))
    return out


def _add_regret_ratios(summ: dict) -> dict:
    base_max_reg = max(summ["A_greedy_nearest"]["max_regret_pct"], 1e-12)
    base_reach_reg = max(summ["A_greedy_nearest"].get("reachable_max_regret_pct", 0.0), 1e-12)
    for k in summ:
        summ[k]["outage_regret_ratio"] = summ[k]["max_regret_pct"] / base_max_reg
        if "reachable_max_regret_pct" in summ[k]:
            summ[k]["reachable_outage_regret_ratio"] = summ[k]["reachable_max_regret_pct"] / base_reach_reg
    return summ


def run(cfg) -> dict:
    out = Path(cfg["out_dir"])
    out.mkdir(parents=True, exist_ok=True)
    timings: dict = {}
    t_all = time.perf_counter()
    dev = tc.device_report()
    workers = cfg["workers"] or max(1, (os.cpu_count() or 2) - 2)
    use_airlift = bool(cfg.get("airlift", False))
    theaters = {}
    total_viol = 0

    for ti, key in enumerate(cfg["theaters"]):
        net = build_network(key)
        if use_airlift:
            attach_airlift(
                net,
                fleet_frac=cfg.get("airlift_fleet_frac", 0.40),
                n_hubs=cfg.get("airlift_hubs", 2),
                p_air_fail=cfg.get("airlift_p_fail", 0.04),
            )
        train = generate_worlds(net, cfg["worlds"], seed=1000 + ti)
        hold = generate_worlds(net, cfg["holdout"], seed=900_000 + ti)
        xB, FB = nominal_plan(net)
        xA = arm_a_stock(net)

        # --- Road-only track (always evaluated; reports raw + reachable unmet % + disconnected fraction) ---
        with tc.timed(timings, f"{key}_optimise_s"):
            xC_road, hist_road, K_road, oracle_tr_road = optimise_theater(net, train, cfg, timings, key)
        with tc.timed(timings, f"{key}_tpu_recourse_s"):
            FC1_r = tpu_recourse(net, K_road, xC_road, hold)
        with tc.timed(timings, f"{key}_tpu_recourse_rerun_s"):
            FC2_r = tpu_recourse(net, K_road, xC_road, hold)
        aa_road = bool(np.array_equal(FC1_r, FC2_r))
        with tc.timed(timings, f"{key}_verify_f64_s"):
            jobs = [(key, hold["mask"][i], hold["demand"][i]) for i in range(cfg["holdout"])]
            or_res = _pmap_jobs(_oracle_job, jobs, workers, net=net)
            oracle_r = np.array([r[0] for r in or_res], float)
            oracle_r_reach = [r[1] for r in or_res]
            arms_r = {"A_greedy_nearest": [], "B_nominal": [], "C_minimax_regret": []}
            arms_r_reach = {k: [] for k in arms_r}
            disc_pct_r, disc_z_r = [], []
            viol_r = {k: 0 for k in arms_r}
            for i in range(cfg["holdout"]):
                m, d = hold["mask"][i], hold["demand"][i]
                for idx_a, (name, x, F) in enumerate((
                    ("A_greedy_nearest", xA, greedy_dispatch(net, xA, m, d)),
                    ("B_nominal", xB, execute_nominal(net, FB, m, d)),
                    ("C_minimax_regret", xC_road, repair_flows(net, FC1_r[i], xC_road, m, d)),
                )):
                    v = verify(net, x, F, m, d)
                    arms_r[name].append(v["unmet_pct"])
                    arms_r_reach[name].append(v["reachable_unmet_pct"])
                    viol_r[name] += sum(v["violations"].values())
                    if idx_a == 0:
                        disc_pct_r.append(v["disconnected_demand_pct"])
                        disc_z_r.append(v["disconnected_zone_frac"])
            abl_b = _pmap_jobs(_lp_recourse_job, [(key, xB, hold["mask"][i], hold["demand"][i]) for i in range(cfg["holdout"])], workers, net=net)
            abl_c = _pmap_jobs(_lp_recourse_job, [(key, xC_road, hold["mask"][i], hold["demand"][i]) for i in range(cfg["holdout"])], workers, net=net)
            arms_r["B_reroute_lp"] = [u for u, _, _ in abl_b]
            arms_r_reach["B_reroute_lp"] = [ru for _, ru, _ in abl_b]
            arms_r["C_lp_recourse"] = [u for u, _, _ in abl_c]
            arms_r_reach["C_lp_recourse"] = [ru for _, ru, _ in abl_c]
            viol_r["B_reroute_lp"] = sum(v for _, _, v in abl_b)
            viol_r["C_lp_recourse"] = sum(v for _, _, v in abl_c)

        summ_r = _add_regret_ratios({
            k: summarise(arms_r[k], oracle_r, reach_u=arms_r_reach[k], reach_oracle=oracle_r_reach,
                         disc_pct=disc_pct_r, disc_z=disc_z_r)
            for k in arms_r
        })
        for k in summ_r:
            summ_r[k]["violations"] = viol_r[k]
        total_viol += sum(viol_r.values())
        oracle_r_summ = summarise(oracle_r, oracle_r, reach_u=oracle_r_reach, reach_oracle=oracle_r_reach,
                                  disc_pct=disc_pct_r, disc_z=disc_z_r)

        entry = {
            "net": net, "xA": xA, "xB": xB, "xC": xC_road, "xC_road": xC_road,
            "hist": hist_road, "summary": summ_r, "summary_road_only": summ_r,
            "oracle": oracle_r_summ, "oracle_road_only": oracle_r_summ,
            "aa_identical": aa_road, "aa_identical_road": aa_road,
            "train_oracle_mean_pct": float(100 * oracle_tr_road.mean()),
            "holdout_outage_rate": float(1 - hold["mask"].sum() / (net["exists"].sum() * cfg["holdout"])),
            "_arms_road": arms_r, "_arms_road_reach": arms_r_reach,
            "_oracle_road": oracle_r, "_oracle_road_reach": oracle_r_reach,
            "_disc_pct": disc_pct_r, "_disc_z": disc_z_r,
            "_arms": arms_r, "_arms_reach": arms_r_reach, "_oracle": oracle_r, "_oracle_reach": oracle_r_reach,
            "_air_share": None,
        }

        # --- Multi-modal road + emergency airlift track (when --airlift enabled) ---
        if use_airlift:
            with tc.timed(timings, f"{key}_mm_optimise_s"):
                xC_mm, hist_mm, K_mm, oracle_tr_mm = optimise_theater_multimodal(net, train, cfg, timings, key)
            with tc.timed(timings, f"{key}_mm_tpu_recourse_s"):
                FC1_mr, FC1_ma = tpu_recourse_multimodal(net, K_mm, xC_mm, hold)
            with tc.timed(timings, f"{key}_mm_tpu_recourse_rerun_s"):
                FC2_mr, FC2_ma = tpu_recourse_multimodal(net, K_mm, xC_mm, hold)
            aa_mm = bool(np.array_equal(FC1_mr, FC2_mr) and np.array_equal(FC1_ma, FC2_ma))
            with tc.timed(timings, f"{key}_mm_verify_f64_s"):
                mm_jobs = [(key, hold["mask"][i], hold["air_mask"][i], hold["demand"][i]) for i in range(cfg["holdout"])]
                or_mm = _pmap_jobs(_oracle_mm_job, mm_jobs, workers, net=net)
                oracle_m = np.array([r[0] for r in or_mm], float)
                oracle_m_reach = [r[1] for r in or_mm]
                oracle_m_air = [r[2] for r in or_mm]
                arms_m = {"A_greedy_nearest": [], "B_nominal": [], "C_minimax_regret": []}
                arms_m_reach = {k: [] for k in arms_m}
                arms_m_air = {k: [] for k in arms_m}
                viol_m = {k: 0 for k in arms_m}
                zero_air = np.zeros_like(FB)
                for i in range(cfg["holdout"]):
                    m, am, d = hold["mask"][i], hold["air_mask"][i], hold["demand"][i]
                    FA_r, FA_a = greedy_dispatch_multimodal(net, xA, m, am, d)
                    FB_r = execute_nominal(net, FB, m, d)
                    FC_r, FC_a = repair_flows_multimodal(net, FC1_mr[i], FC1_ma[i], xC_mm, m, am, d)
                    for name, x, Fr, Fa in (
                        ("A_greedy_nearest", xA, FA_r, FA_a),
                        ("B_nominal", xB, FB_r, zero_air),
                        ("C_minimax_regret", xC_mm, FC_r, FC_a),
                    ):
                        v = verify(net, x, Fr, m, d, F_air=Fa, air_mask=am)
                        arms_m[name].append(v["unmet_pct"])
                        arms_m_reach[name].append(v["reachable_unmet_pct"])
                        arms_m_air[name].append(v["airlift_delivered_share_pct"])
                        viol_m[name] += sum(v["violations"].values())
                abl_bm = _pmap_jobs(
                    _lp_mm_recourse_job,
                    [(key, xB, hold["mask"][i], hold["air_mask"][i], hold["demand"][i]) for i in range(cfg["holdout"])],
                    workers, net=net,
                )
                abl_cm = _pmap_jobs(
                    _lp_mm_recourse_job,
                    [(key, xC_mm, hold["mask"][i], hold["air_mask"][i], hold["demand"][i]) for i in range(cfg["holdout"])],
                    workers, net=net,
                )
                arms_m["B_reroute_lp"] = [u for u, _, _, _ in abl_bm]
                arms_m_reach["B_reroute_lp"] = [ru for _, ru, _, _ in abl_bm]
                arms_m_air["B_reroute_lp"] = [sh for _, _, sh, _ in abl_bm]
                arms_m["C_lp_recourse"] = [u for u, _, _, _ in abl_cm]
                arms_m_reach["C_lp_recourse"] = [ru for _, ru, _, _ in abl_cm]
                arms_m_air["C_lp_recourse"] = [sh for _, _, sh, _ in abl_cm]
                viol_m["B_reroute_lp"] = sum(v for _, _, _, v in abl_bm)
                viol_m["C_lp_recourse"] = sum(v for _, _, _, v in abl_cm)

            summ_m = _add_regret_ratios({
                k: summarise(arms_m[k], oracle_m, reach_u=arms_m_reach[k], reach_oracle=oracle_m_reach,
                             disc_pct=disc_pct_r, disc_z=disc_z_r, air_share=arms_m_air[k])
                for k in arms_m
            })
            for k in summ_m:
                summ_m[k]["violations"] = viol_m[k]
            total_viol += sum(viol_m.values())
            oracle_m_summ = summarise(oracle_m, oracle_m, reach_u=oracle_m_reach, reach_oracle=oracle_m_reach,
                                      disc_pct=disc_pct_r, disc_z=disc_z_r, air_share=oracle_m_air)
            entry.update({
                "xC": xC_mm, "hist": hist_mm, "hist_road": hist_road,
                "summary": summ_m, "oracle": oracle_m_summ,
                "aa_identical": bool(aa_road and aa_mm), "aa_identical_mm": aa_mm,
                "train_oracle_mm_mean_pct": float(100 * oracle_tr_mm.mean()),
                "holdout_airlift_outage_rate": float(1 - hold["air_mask"].sum() / max(net["airlift"]["exists"].sum() * cfg["holdout"], 1)),
                "_arms": arms_m, "_arms_reach": arms_m_reach, "_oracle": oracle_m, "_oracle_reach": oracle_m_reach,
                "_air_share": arms_m_air,
            })

        theaters[key] = entry

    timings["total_s"] = round(time.perf_counter() - t_all, 3)

    def _pool(arms_key, reach_key, oracle_key, oracle_reach_key, air_key=None):
        p = {}
        disc_all = np.concatenate([np.asarray(t["_disc_pct"]) for t in theaters.values()])
        discz_all = np.concatenate([np.asarray(t["_disc_z"]) for t in theaters.values()])
        o = np.concatenate([t[oracle_key] for t in theaters.values()])
        or_reach = [x for t in theaters.values() for x in t[oracle_reach_key]]
        for arm in theaters[cfg["theaters"][0]][arms_key]:
            u = np.concatenate([np.asarray(t[arms_key][arm]) for t in theaters.values()])
            ru = [x for t in theaters.values() for x in t[reach_key][arm]]
            ash = np.concatenate([np.asarray(t[air_key][arm]) for t in theaters.values()]) if (air_key and theaters[cfg["theaters"][0]][air_key]) else None
            p[arm] = summarise(u, o, reach_u=ru, reach_oracle=or_reach, disc_pct=disc_all, disc_z=discz_all, air_share=ash)
        return _add_regret_ratios(p)

    pooled_road = _pool("_arms_road", "_arms_road_reach", "_oracle_road", "_oracle_road_reach")
    pooled = _pool("_arms", "_arms_reach", "_oracle", "_oracle_reach", "_air_share") if use_airlift else pooled_road

    policy = build_policy_json(theaters, pooled, pooled_road, cfg, dev, timings)
    art = tc.write_json(out / "relief_policy_v1.json", policy, max_bytes=200_000)
    receipt = {
        "schema": "gev.tpu.hum15.receipt.v1", "device": dev, "config": {k: v for k, v in cfg.items() if k != "out_dir"},
        "timings_s": timings, "pooled": pooled, "pooled_road_only": pooled_road, "total_violations": total_viol,
        "aa_identical_all": all(t["aa_identical"] for t in theaters.values()),
        "theaters": {
            k: {
                "summary": t["summary"],
                "summary_road_only": t["summary_road_only"],
                "oracle": t["oracle"],
                "oracle_road_only": t["oracle_road_only"],
                "aa_identical": t["aa_identical"],
                "holdout_outage_rate": t["holdout_outage_rate"],
                **({"holdout_airlift_outage_rate": t["holdout_airlift_outage_rate"]} if "holdout_airlift_outage_rate" in t else {}),
                "history": t["hist"],
            }
            for k, t in theaters.items()
        },
        "artifact": art,
        "graphs": {k: {"sha256": t["net"]["graph"]["sha256"], "pinned_sha256": GRAPH_SHA256.get(k),
                       "road_graph": t["net"]["graph"]["road_graph"], "p_seg_scale": t["net"]["graph"]["p_seg_scale"],
                       "source_sha256": [s_["sha256"] for s_ in t["net"]["graph"]["sources"]]}
                   for k, t in theaters.items() if "graph" in t["net"]},
        "holdout_worlds_total": cfg["holdout"] * len(theaters),
    }
    rec = tc.write_json(out / "hum15_receipt.json", receipt)
    c, a, b = pooled["C_minimax_regret"], pooled["A_greedy_nearest"], pooled["B_nominal"]
    cr, ar, br = pooled_road["C_minimax_regret"], pooled_road["A_greedy_nearest"], pooled_road["B_nominal"]
    n_tot = cfg["holdout"] * len(theaters)
    claims = [
        {"id": "hum15.road_reachable.p95", "metric": "road_only.reachable_p95_unmet_pct",
         "baseline_A": ar["reachable_p95_unmet_pct"], "baseline_B": br["reachable_p95_unmet_pct"],
         "candidate_C": cr["reachable_p95_unmet_pct"],
         "disconnected_demand_mean_pct": cr["disconnected_demand_mean_pct"],
         "disconnected_demand_p95_pct": cr["disconnected_demand_p95_pct"],
         "all_disconnected_worlds": cr["all_disconnected_worlds"],
         "split": "holdout", "n_worlds": n_tot},
        {"id": "hum15.c_vs_a.p95", "metric": "worst_case_unmet_need_pct.p95", "mode": "multimodal_road_airlift" if use_airlift else "road_only",
         "baseline_A": a["p95_unmet_pct"], "baseline_B": b["p95_unmet_pct"], "candidate_C": c["p95_unmet_pct"],
         "split": "holdout", "n_worlds": n_tot},
        {"id": "hum15.c_vs_a.max", "metric": "worst_case_unmet_need_pct.max", "mode": "multimodal_road_airlift" if use_airlift else "road_only",
         "baseline_A": a["max_unmet_pct"], "baseline_B": b["max_unmet_pct"], "candidate_C": c["max_unmet_pct"],
         "split": "holdout"},
        {"id": "hum15.regret", "metric": "outage_regret_ratio", "mode": "multimodal_road_airlift" if use_airlift else "road_only",
         "baseline_A": 1.0, "baseline_B": b["outage_regret_ratio"], "candidate_C": c["outage_regret_ratio"],
         "split": "holdout"},
        {"id": "hum15.verifier", "metric": "float64_constraint_violations", "value": total_viol, "verified": total_viol == 0},
    ]
    graph_backed = any("graph" in t["net"] for t in theaters.values())
    if graph_backed:
        bundle = stratigraphic_bundle(theaters, claims, [art, rec], {"device": dev, "timings_s": timings})
    else:
        bundle = tc.claim_bundle("gev.hum15.relief.stage0", "HUM-15 minimax-regret relief pre-positioning (synthetic, L0)",
                                 claims, [art, rec], str(Path(__file__).resolve()), {"device": dev, "timings_s": timings})
    tc.write_json(out / "claim_bundle.v1.json", bundle)
    return receipt


def _route_out(net, d, z):
    r = {"d": int(d), "z": int(z), "hours": float(net["hours"][d, z]), "capacity_t": float(net["cap"][d, z]),
         "hazards": [int(h) for h in np.where(net["cross"][d, z])[0]]}
    if "graph" in net:
        r["km"] = float(net["graph"]["km"][d, z])
        r["path"] = net["graph"]["polylines"][(d, z)]  # [[lat, lon], ...] simplified road path
    return r

# synergy.ai Strata (kvnloo/synergy.ai strata-core.js @ 8888ab1): LAYER_ORDER and evaluateIndependence(), ported verbatim.
STRATA = (("L4", "Algorithmic Feed Crust"), ("L3", "Collective Story & Agency Sitrep"), ("L2", "Language & Spoken Cadence"),
          ("L1", "Perceptual Shell (Umwelt)"), ("L0", "Physical Ground (Monochrome)"))


def evaluate_independence(active_shells) -> dict:
    unique = list(dict.fromkeys(str(s or "").lower() for s in active_shells if s))
    l4 = [s for s in unique if s in ("feed", "ai")]
    grounded = [s for s in unique if s in ("agency", "local", "resident")]
    if not grounded:
        return {"independentRoots": 1 if l4 else 0, "echoClones": 10 if l4 else 0, "isEchoLoop": bool(l4),
                "canTriangulate": False, "statusCode": "echo-loop",
                "verdict": "1 shallow root \u00b7 10 illustrative L4 echoes (no bedrock contact)" if l4 else "No active observer shell"}
    has_macro = "agency" in grounded
    has_field = "local" in grounded or "resident" in grounded
    tri = has_macro and has_field
    n = len(grounded)
    return {"independentRoots": n, "echoClones": 0, "isEchoLoop": False, "canTriangulate": tri,
            "statusCode": "triangulated" if tri else "single-umwelt",
            "verdict": (f"{n} independent shells intersected (L3 \u2229 L1) \u00b7 invariant isolated" if tri
                        else f"{n} grounded shell{'' if n == 1 else 's'} \u00b7 missing cross-layer check")}


def stratigraphic_bundle(theaters, claims, artifacts, run_meta) -> dict:
    """claim_bundle.v1 with an explicit synergy.ai L4..L0 stack.

    Epistemic tags are kept apart: ``synthetic`` (Stage-0 "L0/synthetic": model parameters and the TPU
    simulation itself), ``public_map`` (OSM geometry), ``agency_hazard`` (FEMA NFHL model product) and
    ``field_observation`` (none). Synergy's L0 is *Physical Ground*; nothing synthetic is ever placed there.
    """
    srcs = {}
    for key, t in theaters.items():
        for s_ in t["net"].get("graph", {}).get("sources", []):
            e = srcs.setdefault((s_["source"], s_["epistemic"]), {"source": s_["source"], "license": s_["license"],
                                                                  "epistemic": s_["epistemic"], "files": []})
            e["files"].append({"theater": key, "file": s_["file"], "sha256": s_["sha256"]})
    osm = [v for (n, ep), v in srcs.items() if ep == "public_map"]
    agency = [v for (n, ep), v in srcs.items() if ep == "agency_hazard"]
    synthetic = {"epistemic": "synthetic", "stage0_tag": "L0/synthetic", "field_observation": False,
                 "items": ["depot capacity", "stock", "zone demand and storm surge", "per-element outage probability prior",
                           "Gaussian copula correlation", "truck throughput", "emergency helicopter/airlift fleet staging"]}
    layers = {
        "L4": {"shell": "ai", "entries": [{"kind": "tpu_policy", "epistemic": "synthetic", "stage0_tag": "L0/synthetic",
                                           "claims": [c["id"] for c in claims],
                                           "artifacts": [a["sha256"] for a in artifacts]}]},
        "L3": {"shell": "agency" if agency else None,
               "entries": [dict(a, shell="agency") for a in agency] + [dict(o, shell=None, note="collective infrastructure map; "
                           "not an observation of any disaster event") for o in osm]},
        "L2": {"shell": None, "entries": []},
        "L1": {"shell": None, "entries": [], "note": "no field / local observation used"},
        "L0": {"shell": None, "entries": [], "note": "no physical-ground (resident) observation used"},
    }
    active = ["ai"] + (["agency"] if agency else [])
    per_theater = {}
    for key, t in theaters.items():
        eps = {s_["epistemic"] for s_ in t["net"].get("graph", {}).get("sources", [])}
        sh = ["ai"] + (["agency"] if "agency_hazard" in eps else [])
        per_theater[key] = {"active_shells": sh, "independence": evaluate_independence(sh),
                            "epistemic_inputs": sorted(eps | {"synthetic"})}
    return {
        "schema": "claim_bundle.v1",
        "id": "gev.hum15.relief.stage1",
        "title": "HUM-15 minimax-regret relief pre-positioning on public road/hazard graphs (reachable + multi-modal airlift)",
        "layer": "L4",
        "layer_note": ("Model output (synergy L4, shell 'ai') over public map/agency inputs with synthetic parameters "
                       "(Stage-0 tag L0/synthetic). No field observation; not an operational plan or safety claim."),
        "claims": [dict(c, epistemic={"class": "synthetic", "stage0_tag": "L0/synthetic", "field_observation": False})
                   for c in claims],
        "strata": {"order": [lid for lid, _ in STRATA], "names": dict(STRATA), "layers": layers},
        "epistemic_tags": {"synthetic": synthetic, "public_map": [o["source"] for o in osm],
                           "agency_hazard": [a["source"] for a in agency], "field_observation": []},
        "independence": {
            "contract": "synergy.ai strata-core.js evaluateIndependence @ 8888ab1",
            "active_shells": active, "result": evaluate_independence(active), "per_theater": per_theater,
            "producer": "jax/xla float32 kernels", "checker": "numpy/scipy float64 verifier (separate code path)",
            "data_class": "T0",
        },
        "provenance": {
            "artifacts": artifacts,
            "verifier": {"path": str(Path(__file__).resolve()), "sha256": tc.sha256_file(Path(__file__).resolve()),
                         "dtype": "float64"},
            "run": run_meta,
        },
    }


def build_policy_json(theaters, pooled, pooled_road, cfg, dev, timings):
    use_airlift = bool(cfg.get("airlift", False))
    th_out = {}
    for key, t in theaters.items():
        net = t["net"]
        air = net.get("airlift")
        hrs = np.where(net["exists"], net["hours"], np.inf)
        depots_out = []
        for i, d in enumerate(net["depots"]):
            dp = {
                "name": d[0], "lat": d[1], "lon": d[2], "capacity_t": float(net["dcap"][i]),
                "prepositioned_t": {
                    "A": t["xA"][i].tolist(), "B": t["xB"][i].tolist(), "C": t["xC"][i].tolist(),
                    **({"C_road": t["xC_road"][i].tolist()} if use_airlift else {}),
                },
            }
            if air is not None:
                dp["airlift_hub"] = bool(air["is_hub"][i])
                dp["airlift_hub_cap_t"] = float(air["hub_cap"][i])
            depots_out.append(dp)
        th_out[key] = {
            "label": net["label"],
            "depots": depots_out,
            "zones": [{"name": z[0], "lat": z[1], "lon": z[2], "base_demand_t": net["demand"][j].tolist(),
                       "fallback_depots": [int(d) for d in np.argsort(hrs[:, j]) if np.isfinite(hrs[d, j])]}
                      for j, z in enumerate(net["zones"])],
            "routes": [_route_out(net, d, z) for d in range(net["D"]) for z in range(net["Z"]) if net["exists"][d, z]],
            "hazards": [{"name": h[0], "lat": h[1], "lon": h[2], "radius_km": h[3], "p_fail": float(net["p_seg"][i]), "cluster": h[5]}
                        for i, h in enumerate(net["hazards"])],
            "metrics_holdout": t["summary"],
            "metrics_holdout_road_only": t["summary_road_only"],
            "oracle_holdout": t["oracle"],
            "oracle_holdout_road_only": t["oracle_road_only"],
            "holdout_outage_rate": t["holdout_outage_rate"],
        }
        if air is not None:
            th_out[key]["airlift"] = {
                "hubs": [int(h) for h in air["hubs"]],
                "fleet_frac": air["fleet_frac"],
                "fleet_total_t": round(air["fleet_total_t"], 2),
                "p_fail_synthetic": air["p_fail"],
                "holdout_airlift_outage_rate": t.get("holdout_airlift_outage_rate", air["p_fail"]),
            }
        if "graph" in net:
            g = net["graph"]
            th_out[key]["graph"] = {"sha256": g["sha256"], "road_graph": g["road_graph"], "epistemic": g["epistemic"],
                                    "p_seg_scale_synthetic": g["p_seg_scale"], "outage_target_synthetic": g["outage_target"],
                                    "sources": [{k: s_[k] for k in ("source", "license", "sha256", "epistemic")} for s_ in g["sources"]]}
            for i, h in enumerate(th_out[key]["hazards"]):
                h["element_types"] = g["element_types"][i] if i < len(g["element_types"]) else {}
    return {
        "schema": "gev.relief_policy.v1",
        "tiers": [{"name": n, "priority_weight": float(w)} for n, w in zip(TIERS, TIER_W)],
        "units": {"stock": "tonnes", "unmet": "priority-weighted % of demand"},
        "mode": "multimodal_road_airlift" if use_airlift else "road_only",
        "data_class": ("T0: public road/hazard geometry (OSM, FEMA NFHL) where graph-backed; synthetic stock, demand, "
                       "airlift staging, and outage probabilities; planning aid, not an operational plan"),
        "outage_model": {"copula": "gaussian", "rho_storm": RHO_STORM, "rho_cluster": RHO_CLUSTER, "p_local": P_LOCAL},
        "arms": {"A_greedy_nearest": "nearest-depot stock + greedy dispatch (road then airlift if enabled)",
                 "B_nominal": "nominal-network LP plan, no rerouting",
                 "C_minimax_regret": "TPU minimax-regret stock + Sinkhorn reroute (road + emergency airlift if enabled), float64 repaired",
                 "B_reroute_lp": "ablation: B stock + LP reroute", "C_lp_recourse": "ablation: C stock + LP reroute"},
        "pooled_holdout": pooled, "pooled_holdout_road_only": pooled_road, "theaters": th_out,
        "solver": {"eps": cfg["eps"], "sinkhorn_iters": cfg["iters"], "train_worlds": cfg["worlds"], "holdout_worlds": cfg["holdout"],
                   "airlift": use_airlift,
                   **({"airlift_fleet_frac": cfg["airlift_fleet_frac"], "airlift_hubs": cfg["airlift_hubs"],
                       "airlift_p_fail": cfg["airlift_p_fail"]} if use_airlift else {}),
                   "device_kind": dev["device_kind"], "device_count": dev["device_count"]},
    }


def parse(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--worlds", type=int, default=4096)
    ap.add_argument("--holdout", type=int, default=1000)
    ap.add_argument("--iters", type=int, default=300)
    ap.add_argument("--eps", type=float, default=0.03)
    ap.add_argument("--outer-steps", type=int, default=200)
    ap.add_argument("--outer-lr", type=float, default=0.05)
    ap.add_argument("--inner-steps", type=int, default=40)
    ap.add_argument("--inner-lr", type=float, default=0.15)
    ap.add_argument("--tau", type=float, default=0.002)
    ap.add_argument("--theaters", default="idai,bhote_koshi,sudan")
    ap.add_argument("--workers", type=int, default=0)
    ap.add_argument("--airlift", action="store_true", help="enable multi-modal road + constrained emergency airlift staging")
    ap.add_argument("--airlift-fleet-frac", type=float, default=0.40)
    ap.add_argument("--airlift-hubs", type=int, default=2)
    ap.add_argument("--airlift-p-fail", type=float, default=0.04)
    ap.add_argument("--out-dir", default="octave_work/tpu/out")
    ap.add_argument("--smoke", action="store_true", help="tiny CPU config for tests")
    a = ap.parse_args(argv)
    cfg = {k.replace("-", "_"): v for k, v in vars(a).items()}
    cfg["theaters"] = cfg["theaters"].split(",")
    if cfg.pop("smoke"):
        cfg.update(worlds=8, holdout=6, iters=60, outer_steps=3, inner_steps=3, workers=1)
    return cfg


if __name__ == "__main__":
    r = run(parse())
    print(tc.json.dumps({"pooled": r["pooled"], "pooled_road_only": r["pooled_road_only"], "violations": r["total_violations"], "timings": r["timings_s"]}, indent=1))
