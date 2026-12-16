#!/usr/bin/env python3
"""HUM-15 Stage-1: build compact relief graphs from T0 public road + hazard data (pinned SHA-256).

Two steps, both deterministic given the raw inputs:

  fetch   download raw OpenStreetMap road / waterway / hazard extracts (Overpass API) and FEMA NFHL
          Special Flood Hazard Area polygons into a raw cache; record SHA-256 of every raw file.
  build   turn the raw cache into one compact ``graphs/<theater>.graph.json`` per theater:
          depots and zones snapped to the largest connected road component, one shortest
          travel-time road path per depot->zone pair, and the public hazard elements each path
          crosses (bridges, fords, waterway/wadi crossings, mapped landslides, FEMA SFHA flood
          zones) grouped into spatial hazard segments.

``hum15_relief_jax.py`` loads only the compact graphs and refuses any graph whose SHA-256 differs
from its pin. The guest TPU VM never touches the network for inputs.

Epistemic classes (kept separate all the way into claim_bundle.v1.json):
  public_map      road geometry, bridges, fords, waterways, landslide tags (OSM, ODbL)
  agency_hazard   FEMA NFHL SFHA polygons (US federal flood-hazard model product)
  synthetic       stock, demand, depot capacity, per-type outage probabilities, copula weights
No field observations are used anywhere.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
GRAPH_DIR = HERE / "graphs"
SCHEMA = "gev.hum15.graph.v1"
UA = "gev-hum15-relief/1.0 (+https://github.com/kvnloo/gods-eye-view)"
OVERPASS = ("https://overpass.private.coffee/api/interpreter", "https://overpass.kumi.systems/api/interpreter",
            "https://overpass-api.de/api/interpreter")
FEMA_NFHL = "https://hazards.fema.gov/arcgis/rest/services/public/NFHL/MapServer/28/query"

# km/h by OSM highway class before the theater's terrain factor
SPEED = {"motorway": 90, "trunk": 70, "primary": 55, "secondary": 45, "tertiary": 35, "unclassified": 25,
         "motorway_link": 40, "trunk_link": 40, "primary_link": 35, "secondary_link": 30, "tertiary_link": 25,
         "residential": 20, "road": 20, "service": 15, "track": 15}
# synthetic planning prior: probability an element of this type cuts a route in a disaster world
P_TYPE = {"bridge": 0.20, "ford": 0.45, "water_crossing": 0.35, "landslide": 0.50, "sfha_flood": 0.35}

# name, lat, lon, capacity_t  /  name, lat, lon, base_demand_t   (approximate public gazetteer points)
THEATERS = {
    "rasuwa": {
        "label": "Rasuwa landslide corridor, Nepal (OSM road graph; Gorkha 2015-style)",
        "bbox": (27.78, 85.00, 28.32, 85.60),
        "highway": "motorway|trunk|primary|secondary|tertiary|unclassified|residential|road|service|trunk_link|primary_link|secondary_link|tertiary_link|track",
        "waterway": "river|stream",
        "hazard_sources": ["osm"],
        "terrain": 0.45, "horizon_h": 72.0, "truck_t_per_h": 4.0, "max_km": 160.0,
        "depots": [("Bidur (Trishuli Bazar)", 27.897, 85.150, 600), ("Betrawati", 27.968, 85.185, 200),
                   ("Dhunche", 28.112, 85.297, 250), ("Kakani", 27.817, 85.256, 150),
                   ("Syaphrubesi", 28.160, 85.339, 120)],
        "zones": [("Timure", 28.253, 85.383, 20), ("Rasuwagadhi", 28.278, 85.381, 15), ("Gatlang", 28.200, 85.290, 25),
                  ("Chilime", 28.180, 85.325, 20), ("Goljung", 28.170, 85.305, 20), ("Haku", 28.100, 85.235, 25),
                  ("Laharepauwa", 28.030, 85.210, 25), ("Kalikasthan", 27.980, 85.155, 30), ("Bhorle", 28.085, 85.265, 20),
                  ("Ramche", 28.080, 85.205, 20), ("Dhaibung", 27.965, 85.205, 25), ("Saramthali", 28.030, 85.270, 20),
                  ("Thade", 28.120, 85.250, 15), ("Brabal", 28.060, 85.185, 15)],
    },
    "harvey": {
        "label": "Hurricane Harvey-style flood, Harris County TX (OSM roads + FEMA NFHL SFHA)",
        "bbox": (29.40, -95.95, 30.40, -94.95),
        "highway": "motorway|trunk|primary|secondary|motorway_link|trunk_link|primary_link",
        "waterway": "",
        "hazard_sources": ["osm", "fema_nfhl"],
        "terrain": 0.60, "horizon_h": 72.0, "truck_t_per_h": 12.0, "max_km": 140.0,
        "depots": [("George R. Brown Convention Center", 29.752, -95.358, 900), ("NRG Center", 29.685, -95.410, 600),
                   ("Katy", 29.786, -95.824, 250), ("Pasadena", 29.691, -95.209, 250), ("Humble", 29.999, -95.262, 250)],
        "zones": [("Kingwood", 30.050, -95.180, 60), ("Meyerland", 29.687, -95.460, 50), ("Cypress", 29.970, -95.690, 50),
                  ("Baytown", 29.735, -94.977, 50), ("Friendswood", 29.529, -95.201, 40), ("Pearland", 29.563, -95.286, 50),
                  ("Spring", 30.080, -95.420, 50), ("Aldine", 29.930, -95.380, 50), ("Channelview", 29.776, -95.115, 40),
                  ("Sugar Land", 29.620, -95.635, 50), ("Addicks / Bear Creek", 29.820, -95.650, 45),
                  ("Galena Park", 29.740, -95.230, 30), ("Dickinson", 29.460, -95.051, 35), ("Tomball", 30.097, -95.616, 30),
                  ("Clear Lake", 29.560, -95.100, 40), ("Alief", 29.711, -95.596, 50)],
    },
    "darfur": {
        "label": "Darfur / Chad border corridor, Sudan (OSM road graph, wadi crossings)",
        "bbox": (11.00, 20.60, 15.30, 26.50),
        "highway": "motorway|trunk|primary|secondary|tertiary|unclassified|trunk_link|primary_link",
        "waterway": "river|wadi",
        "hazard_sources": ["osm"],
        "terrain": 0.55, "horizon_h": 240.0, "truck_t_per_h": 3.0, "max_km": 900.0,
        "depots": [("Adre (Chad)", 13.47, 22.20, 900), ("Tine (Chad)", 14.98, 22.81, 300), ("Abeche (Chad)", 13.83, 20.83, 500),
                   ("Ed Daein", 11.46, 26.13, 200), ("Nyala depot", 12.05, 24.88, 300)],
        "zones": [("El Geneina", 13.45, 22.45, 80), ("Zalingei", 12.91, 23.47, 50), ("El Fasher", 13.63, 25.35, 90),
                  ("Kutum", 14.20, 24.67, 30), ("Tawila", 13.50, 24.98, 60), ("Mornei", 13.00, 22.88, 35),
                  ("Kreinik", 13.37, 22.95, 25), ("Kebkabiya", 13.63, 24.09, 30), ("Um Dukhun", 11.20, 22.40, 20),
                  ("Sirba", 13.75, 22.60, 20), ("Kalma", 12.00, 24.95, 50), ("Foro Baranga", 12.07, 22.13, 25),
                  ("Shangil Tobaya", 13.28, 25.08, 25), ("Kass", 12.50, 24.28, 30)],
    },
}
MAX_SNAP_KM = 6.0


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def sha256_file(p: Path) -> str:
    return sha256_bytes(p.read_bytes())


# ----------------------------------------------------------------------------------------------
# fetch
# ----------------------------------------------------------------------------------------------
def overpass_query(th: dict) -> str:
    s, w, n, e = th["bbox"]
    bb = f"({s},{w},{n},{e})"
    parts = [f'way["highway"~"^({th["highway"]})$"]{bb}->.r;', ".r out body;", ".r >;", "out skel qt;",
             f'node["ford"="yes"]{bb};out;', f'node["natural"="landslide"]{bb};out;',
             f'node["hazard"="landslide"]{bb};out;']
    q = "[out:json][timeout:600];" + "".join(parts)
    return q


def overpass_waterways(th: dict) -> str:
    s, w, n, e = th["bbox"]
    return f'[out:json][timeout:600];way["waterway"~"^({th["waterway"]})$"]({s},{w},{n},{e});out geom qt;'


def _post_overpass(q: str) -> bytes:
    """Public Overpass mirrors are flaky (HTML error pages, 406/429/504): rotate mirrors, POST then GET, retry."""
    last = None
    for attempt in range(8):
        for url in OVERPASS:
            for method in ("POST", "GET"):
                try:
                    body = urllib.parse.urlencode({"data": q})
                    req = (urllib.request.Request(url, data=body.encode(), headers={"User-Agent": UA}) if method == "POST"
                           else urllib.request.Request(url + "?" + body, headers={"User-Agent": UA}))
                    with urllib.request.urlopen(req, timeout=900) as r:
                        b = r.read()
                    if not json.loads(b).get("elements"):
                        raise ValueError("empty Overpass result")
                    return b
                except Exception as exc:  # next mirror / method
                    last = f"{url} {method}: {str(exc)[:160]}"
                    print("overpass retry:", last, file=sys.stderr, flush=True)
        time.sleep(30 * (attempt + 1))
    raise RuntimeError(f"all Overpass mirrors failed: {last}")


def fetch_fema(th: dict, out: Path) -> list[Path]:
    s, w, n, e = th["bbox"]
    base = {"where": "SFHA_TF='T'", "geometry": f"{w},{s},{e},{n}", "geometryType": "esriGeometryEnvelope",
            "inSR": "4326", "spatialRel": "esriSpatialRelIntersects", "outFields": "FLD_ZONE,SFHA_TF",
            "returnGeometry": "true", "outSR": "4326", "geometryPrecision": "4", "maxAllowableOffset": "0.0005",
            "orderByFields": "OBJECTID", "resultRecordCount": "1000", "f": "geojson"}
    paths, off = [], 0
    while True:
        q = dict(base, resultOffset=str(off))
        req = urllib.request.Request(FEMA_NFHL + "?" + urllib.parse.urlencode(q), headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=180) as r:
            b = r.read()
        p = out / f"fema_sfha_{off:05d}.geojson"
        p.write_bytes(b)
        paths.append(p)
        if len(json.loads(b).get("features", [])) < 1000:
            return paths
        off += 1000


def cmd_fetch(args) -> int:
    raw = Path(args.raw_dir)
    for key in args.theaters.split(","):
        th = THEATERS[key]
        d = raw / key
        d.mkdir(parents=True, exist_ok=True)
        if "osm" in th["hazard_sources"] and not args.fema_only:
            (d / "osm_roads.json").write_bytes(_post_overpass(overpass_query(th)))
            if th["waterway"]:
                (d / "osm_waterways.json").write_bytes(_post_overpass(overpass_waterways(th)))
        if "fema_nfhl" in th["hazard_sources"] and not args.osm_only:
            fetch_fema(th, d)
        for p in sorted(d.iterdir()):
            print(f"{key}/{p.name} {p.stat().st_size} {sha256_file(p)}")
    return 0

# Geofabrik extracts (ODbL) used when public Overpass mirrors are unavailable; same element model as Overpass JSON.
GEOFABRIK = {"rasuwa": ["asia/nepal"], "harvey": ["north-america/us/texas"], "darfur": ["africa/sudan", "africa/chad"]}


def pbf_to_overpass_json(th: dict, pbfs: list[Path]) -> tuple[bytes, bytes | None]:
    """Cut a theater bbox out of Geofabrik PBFs into Overpass-shaped JSON (roads, ford/landslide nodes, waterways)."""
    import osmium

    s, w, n, e = th["bbox"]
    hw = set(th["highway"].split("|"))
    ww = set(th["waterway"].split("|")) if th["waterway"] else set()
    inside = lambda la, lo: s <= la <= n and w <= lo <= e  # noqa: E731
    nodes, ways, wways, tagged = {}, {}, {}, {}
    for pbf in pbfs:
        fp = osmium.FileProcessor(str(pbf)).with_locations().with_filter(osmium.filter.KeyFilter("highway", "waterway", "ford", "natural", "hazard"))
        for o in fp:
            if o.is_node():
                t = dict(o.tags)
                if (t.get("ford") == "yes" or t.get("natural") == "landslide" or t.get("hazard") == "landslide") and o.location.valid() \
                        and inside(o.location.lat, o.location.lon):
                    tagged[o.id] = {"type": "node", "id": o.id, "lat": round(o.location.lat, 7), "lon": round(o.location.lon, 7), "tags": t}
            elif o.is_way():
                t = dict(o.tags)
                locs = [(nd.ref, nd.location) for nd in o.nodes]
                if not any(l.valid() and inside(l.lat, l.lon) for _, l in locs):
                    continue
                if t.get("highway") in hw and o.id not in ways:
                    ways[o.id] = {"type": "way", "id": o.id, "nodes": [r for r, _ in locs], "tags": t}
                    for r, l in locs:
                        if l.valid():
                            nodes.setdefault(r, {"type": "node", "id": r, "lat": round(l.lat, 7), "lon": round(l.lon, 7)})
                    if t.get("ford") == "yes":
                        pass
                elif ww and t.get("waterway") in ww and o.id not in wways:
                    g = [{"lat": round(l.lat, 7), "lon": round(l.lon, 7)} for _, l in locs if l.valid()]
                    if len(g) >= 2:
                        wways[o.id] = {"type": "way", "id": o.id, "tags": {"waterway": t["waterway"]}, "geometry": g}
    for k, v in tagged.items():
        nodes[k] = dict(nodes.get(k, {}), **v)
    els = [ways[k] for k in sorted(ways)] + [nodes[k] for k in sorted(nodes)]
    dump = lambda x: (json.dumps({"elements": x}, sort_keys=True, separators=(",", ":")) + "\n").encode()  # noqa: E731
    return dump(els), (dump([wways[k] for k in sorted(wways)]) if ww else None)


def cmd_fetch_pbf(args) -> int:
    raw = Path(args.raw_dir)
    pbf_dir = Path(args.pbf_dir)
    for key in args.theaters.split(","):
        th = THEATERS[key]
        d = raw / key
        d.mkdir(parents=True, exist_ok=True)
        pbfs = [pbf_dir / f"{r.split('/')[-1]}-latest.osm.pbf" for r in GEOFABRIK[key]]
        roads, water = pbf_to_overpass_json(th, pbfs)
        (d / "osm_roads.json").write_bytes(roads)
        if water is not None:
            (d / "osm_waterways.json").write_bytes(water)
        (d / "osm_pbf_sources.json").write_text(json.dumps(
            [{"url": f"https://download.geofabrik.de/{r}-latest.osm.pbf", "bytes": p_.stat().st_size, "sha256": sha256_file(p_)}
             for r, p_ in zip(GEOFABRIK[key], pbfs)], indent=1, sort_keys=True) + "\n")
        for p_ in sorted(d.iterdir()):
            print(f"{key}/{p_.name} {p_.stat().st_size} {sha256_file(p_)}", flush=True)
    return 0


# ----------------------------------------------------------------------------------------------
# build
# ----------------------------------------------------------------------------------------------
def _hav_km(lat1, lon1, lat2, lon2):
    r = 6371.0088
    p1, p2 = np.radians(lat1), np.radians(lat2)
    dp, dl = p2 - p1, np.radians(lon2) - np.radians(lon1)
    a = np.sin(dp / 2) ** 2 + np.cos(p1) * np.cos(p2) * np.sin(dl / 2) ** 2
    return 2 * r * np.arcsin(np.sqrt(np.minimum(a, 1.0)))


def _kmeans(xy: np.ndarray, k: int, seed: int, iters: int = 60) -> np.ndarray:
    """Deterministic k-means++ (fixed seed) on local km coordinates; returns labels."""
    n = len(xy)
    k = max(1, min(k, n))
    rng = np.random.default_rng(seed)
    cent = [xy[int(rng.integers(n))]]
    for _ in range(1, k):
        d2 = np.min([np.sum((xy - c) ** 2, 1) for c in cent], axis=0)
        if d2.sum() <= 0:
            break
        cent.append(xy[int(rng.choice(n, p=d2 / d2.sum()))])
    cent = np.array(cent)
    lab = np.zeros(n, int)
    for _ in range(iters):
        lab = np.argmin(((xy[:, None, :] - cent[None]) ** 2).sum(-1), 1)
        new = np.array([xy[lab == j].mean(0) if np.any(lab == j) else cent[j] for j in range(len(cent))])
        if np.allclose(new, cent):
            break
        cent = new
    # relabel by first appearance so labels are stable
    order = {v: i for i, v in enumerate(dict.fromkeys(lab.tolist()))}
    return np.array([order[v] for v in lab])


def _simplify(coords: list[tuple[float, float]], max_pts: int) -> list[list[float]]:
    if len(coords) <= max_pts:
        idx = range(len(coords))
    else:
        idx = sorted(set(np.linspace(0, len(coords) - 1, max_pts).round().astype(int).tolist()))
    return [[round(coords[i][0], 4), round(coords[i][1], 4)] for i in idx]


def build_theater(key: str, raw: Path) -> dict:
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components, dijkstra
    import shapely
    from shapely import STRtree

    th = THEATERS[key]
    d = raw / key
    sources = []

    def src(p: Path, name: str, lic: str, query: str):
        sources.append({"file": p.name, "bytes": p.stat().st_size, "sha256": sha256_file(p), "source": name,
                        "license": lic, "query": query, "epistemic": "agency_hazard" if "FEMA" in name else "public_map"})

    roads_p = d / "osm_roads.json"
    pbf_src = d / "osm_pbf_sources.json"
    osm_name = "OpenStreetMap (Geofabrik extract)" if pbf_src.exists() else "OpenStreetMap via Overpass API"
    osm_query = (f"bbox={th['bbox']} highway~{th['highway']}; from " + ", ".join(x["url"] + " sha256=" + x["sha256"]
                 for x in json.loads(pbf_src.read_text()))) if pbf_src.exists() else overpass_query(th)
    src(roads_p, osm_name, "ODbL-1.0", osm_query)
    osm = json.loads(roads_p.read_bytes())["elements"]
    node_ll, ways, fords, slides = {}, [], [], []
    for el in osm:
        if el["type"] == "node":
            node_ll[el["id"]] = (el["lat"], el["lon"])
            tags = el.get("tags") or {}
            if tags.get("ford") == "yes":
                fords.append((el["id"], el["lat"], el["lon"]))
            if tags.get("natural") == "landslide" or tags.get("hazard") == "landslide":
                slides.append((el["id"], el["lat"], el["lon"]))
        elif el["type"] == "way" and "highway" in (el.get("tags") or {}):
            ways.append(el)
    # road edges (undirected)
    ids = sorted(node_ll)
    ix = {n: i for i, n in enumerate(ids)}
    lat = np.array([node_ll[n][0] for n in ids])
    lon = np.array([node_ll[n][1] for n in ids])
    eu, ev, eh, ebridge, eford, eway = [], [], [], [], [], []
    for w in ways:
        tags = w["tags"]
        sp = SPEED.get(tags["highway"], 20) * th["terrain"]
        br = tags.get("bridge") not in (None, "no")
        fd = tags.get("ford") == "yes"
        ns = [ix[n] for n in w["nodes"] if n in ix]
        for a, b in zip(ns[:-1], ns[1:]):
            if a == b:
                continue
            km = float(_hav_km(lat[a], lon[a], lat[b], lon[b]))
            eu.append(a); ev.append(b); eh.append(km / sp); ebridge.append(br); eford.append(fd); eway.append(w["id"])
    eu, ev = np.array(eu), np.array(ev)
    eh = np.maximum(np.array(eh), 1e-6)
    ekm = _hav_km(lat[eu], lon[eu], lat[ev], lon[ev])
    N = len(ids)
    G = coo_matrix((np.r_[eh, eh], (np.r_[eu, ev], np.r_[ev, eu])), shape=(N, N)).tocsr()
    ncomp, comp = connected_components(G, directed=False)
    big = np.argmax(np.bincount(comp))
    in_big = comp == big

    # hazard elements per edge: list of (type, element_key, lat, lon)
    edge_el: dict[int, list[tuple]] = {}

    def add(e, typ, ekey, la, lo):
        edge_el.setdefault(int(e), []).append((typ, ekey, float(la), float(lo)))

    mid_lat, mid_lon = (lat[eu] + lat[ev]) / 2, (lon[eu] + lon[ev]) / 2
    for e in np.where(np.array(ebridge))[0]:
        add(e, "bridge", f"bridge:w{eway[e]}", mid_lat[e], mid_lon[e])
    for e in np.where(np.array(eford))[0]:
        add(e, "ford", f"ford:w{eway[e]}", mid_lat[e], mid_lon[e])
    ford_nodes = {ix[f[0]]: f for f in fords if f[0] in ix}
    slide_nodes = {ix[s[0]]: s for s in slides if s[0] in ix}
    for e in range(len(eu)):
        for nn in (int(eu[e]), int(ev[e])):
            if nn in ford_nodes:
                add(e, "ford", f"ford:n{ford_nodes[nn][0]}", lat[nn], lon[nn])
    edge_lines = shapely.linestrings(np.stack([np.c_[lon[eu], lat[eu]], np.c_[lon[ev], lat[ev]]], 1))
    etree = STRtree(edge_lines)
    if slides:
        pts = shapely.points([s[2] for s in slides], [s[1] for s in slides])
        pi, ei = etree.query(pts, predicate="dwithin", distance=0.003)  # ~300 m
        for a, e in zip(pi, ei):
            s = slides[a]
            add(e, "landslide", f"landslide:n{s[0]}", s[1], s[2])
    if th["waterway"]:
        wp = d / "osm_waterways.json"
        src(wp, osm_name, "ODbL-1.0", osm_query.replace(f"highway~{th['highway']}", f"waterway~{th['waterway']}"))
        wels = [el for el in json.loads(wp.read_bytes())["elements"] if el["type"] == "way" and el.get("geometry")]
        wels = [el for el in wels if len(el["geometry"]) >= 2]
        wlines = np.array([shapely.LineString([(g["lon"], g["lat"]) for g in el["geometry"]]) for el in wels], dtype=object)
        wi, ei = etree.query(wlines, predicate="intersects")
        for a, e in zip(wi, ei):
            if ebridge[e]:
                continue  # a bridge already carries this crossing
            pt = shapely.intersection(edge_lines[e], wlines[a])
            c = shapely.centroid(pt)
            kind = wels[a]["tags"].get("waterway", "water")
            add(e, "water_crossing", f"{kind}:w{wels[a]['id']}:{round(c.y, 2)},{round(c.x, 2)}", c.y, c.x)
    if "fema_nfhl" in th["hazard_sources"]:
        polys = []
        for p in sorted(d.glob("fema_sfha_*.geojson")):
            src(p, "FEMA National Flood Hazard Layer (NFHL) layer 28, SFHA_TF='T'", "US public domain",
                f"{FEMA_NFHL} bbox={th['bbox']} where SFHA_TF='T'")
            for f in json.loads(p.read_bytes()).get("features", []):
                g = f.get("geometry")
                if g:
                    polys.append(shapely.geometry.shape(g))
        polys = shapely.make_valid(np.array(polys, dtype=object))
        ptree = STRtree(polys)
        mids = shapely.points(mid_lon, mid_lat)
        mi, pi = ptree.query(mids, predicate="within")
        for e, pidx in zip(mi, pi):
            add(e, "sfha_flood", f"sfha:p{pidx}", mid_lat[e], mid_lon[e])

    # snap sites to the giant component
    big_idx = np.where(in_big)[0]

    def snap(site):
        dist = _hav_km(site[1], site[2], lat[big_idx], lon[big_idx])
        j = int(np.argmin(dist))
        return int(big_idx[j]), float(dist[j])

    deps, zones, dropped = [], [], []
    for s in th["depots"]:
        n_, km = snap(s)
        (deps if km <= MAX_SNAP_KM else dropped).append({"site": s, "node": n_, "snap_km": round(km, 3), "role": "depot"})
    for s in th["zones"]:
        n_, km = snap(s)
        (zones if km <= MAX_SNAP_KM else dropped).append({"site": s, "node": n_, "snap_km": round(km, 3), "role": "zone"})

    dist, pred = dijkstra(G, directed=False, indices=[x["node"] for x in deps], return_predecessors=True)
    # edge lookup for path reconstruction
    elookup = {}
    for e in range(len(eu)):
        a, b = int(eu[e]), int(ev[e])
        k = (min(a, b), max(a, b))
        if k not in elookup or eh[e] < eh[elookup[k]]:
            elookup[k] = e
    routes = []
    for di, dep in enumerate(deps):
        for zi, zn in enumerate(zones):
            t = zn["node"]
            if not np.isfinite(dist[di, t]):
                continue
            path = [t]
            while path[-1] != dep["node"]:
                path.append(int(pred[di, path[-1]]))
            path = path[::-1]
            pe = [elookup[(min(a, b), max(a, b))] for a, b in zip(path[:-1], path[1:])]
            km = float(ekm[pe].sum()) if pe else 0.0
            if km > th["max_km"]:
                continue
            els = sorted({x[1]: x for e in pe for x in edge_el.get(e, [])}.values())
            routes.append({"d": di, "z": zi, "km": round(km, 3), "drive_h": round(float(dist[di, t]), 4),
                           "elements": [x[1] for x in els],
                           "polyline": _simplify([(float(lat[n]), float(lon[n])) for n in path], 24)})
            for x in els:
                edge_el.setdefault(("__el__", x[1]), x)  # remember element coordinates
    # every zone needs >= 2 candidate routes, else drop it (recorded)
    keep = []
    for zi, zn in enumerate(zones):
        if sum(1 for r in routes if r["z"] == zi) >= 2:
            keep.append(zi)
        else:
            dropped.append(dict(zn, role="zone", reason="<2 routes"))
    remap = {old: new for new, old in enumerate(keep)}
    zones = [zones[i] for i in keep]
    routes = [dict(r, z=remap[r["z"]]) for r in routes if r["z"] in remap]

    # hazard groups from the elements actually crossed by at least one route
    el_used = sorted({k for r in routes for k in r["elements"]})
    el_info = {k: edge_el[("__el__", k)] for k in el_used}
    lat0 = float(np.mean([s["site"][1] for s in deps + zones]))
    lon0 = float(np.mean([s["site"][2] for s in deps + zones]))
    kx = 111.32 * math.cos(math.radians(lat0))
    hazards, el_group = [], {}
    if el_used:
        xy = np.array([[(el_info[k][3] - lon0) * kx, (el_info[k][2] - lat0) * 111.32] for k in el_used])
        H = min(12, len(el_used))
        lab = _kmeans(xy, H, seed=sum(map(ord, key)))
        H = int(lab.max()) + 1
        cxy = np.array([xy[lab == h].mean(0) for h in range(H)])
        clus = _kmeans(cxy, min(3, H), seed=7 + sum(map(ord, key)))
        for h in range(H):
            mem = [el_used[i] for i in np.where(lab == h)[0]]
            types = {}
            for k in mem:
                types[el_info[k][0]] = types.get(el_info[k][0], 0) + 1
            c = cxy[h]
            rad = float(np.max(np.linalg.norm(xy[lab == h] - c, axis=1))) if len(mem) > 1 else 0.5
            dom = max(types, key=lambda t: (types[t], P_TYPE[t]))
            hazards.append({"name": f"{dom.replace('_', ' ')} segment {h + 1}", "lat": round(lat0 + c[1] / 111.32, 5),
                            "lon": round(lon0 + c[0] / kx, 5), "radius_km": round(max(rad, 0.5), 3),
                            "p_fail": max(P_TYPE[t] for t in types), "cluster": int(clus[h]),
                            "element_types": dict(sorted(types.items())), "n_elements": len(mem)})
            for k in mem:
                el_group[k] = h
    for r in routes:
        r["hazards"] = sorted({el_group[k] for k in r["elements"]})
        r["n_elements"] = len(r["elements"])
        del r["elements"]
    graph = {
        "schema": SCHEMA, "key": key, "label": th["label"], "bbox": list(th["bbox"]),
        "params": {k: th[k] for k in ("terrain", "horizon_h", "truck_t_per_h", "max_km")},
        "speed_kmh": SPEED, "p_type_synthetic": P_TYPE,
        "road_graph": {"nodes": N, "edges": int(len(eu)), "components": int(ncomp), "giant_nodes": int(in_big.sum()),
                       "hazard_edges": int(sum(1 for k in edge_el if isinstance(k, int)))},
        "depots": [{"name": x["site"][0], "lat": x["site"][1], "lon": x["site"][2], "capacity_t": x["site"][3],
                    "snap_km": x["snap_km"]} for x in deps],
        "zones": [{"name": x["site"][0], "lat": x["site"][1], "lon": x["site"][2], "base_demand_t": x["site"][3],
                   "snap_km": x["snap_km"]} for x in zones],
        "dropped_sites": [{"name": x["site"][0], "role": x["role"], "snap_km": x["snap_km"], "reason": x.get("reason", "snap>max")}
                          for x in dropped],
        "routes": routes, "hazards": hazards, "sources": sources,
        "epistemic": {"road_geometry": "public_map", "hazard_elements": sorted({s["epistemic"] for s in sources}),
                      "outage_probabilities": "synthetic", "stock_demand_capacity": "synthetic",
                      "field_observation": False},
    }
    if len(deps) < 2 or len(zones) < 4:
        raise ValueError(f"{key}: too few connected sites (depots={len(deps)}, zones={len(zones)})")
    return graph


def cmd_build(args) -> int:
    out = Path(args.out_dir)
    out.mkdir(parents=True, exist_ok=True)
    for key in args.theaters.split(","):
        g = build_theater(key, Path(args.raw_dir))
        b = (json.dumps(g, sort_keys=True, separators=(",", ":")) + "\n").encode()
        p = out / f"{key}.graph.json"
        p.write_bytes(b)
        print(f"{key}: depots={len(g['depots'])} zones={len(g['zones'])} routes={len(g['routes'])} "
              f"hazards={len(g['hazards'])} nodes={g['road_graph']['nodes']} bytes={len(b)} sha256={sha256_bytes(b)}")
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    f = sub.add_parser("fetch")
    f.add_argument("--raw-dir", required=True)
    f.add_argument("--theaters", default=",".join(THEATERS))
    f.add_argument("--osm-only", action="store_true")
    f.add_argument("--fema-only", action="store_true")
    fp = sub.add_parser("fetch-pbf")
    fp.add_argument("--raw-dir", required=True)
    fp.add_argument("--pbf-dir", required=True)
    fp.add_argument("--theaters", default=",".join(THEATERS))
    b = sub.add_parser("build")
    b.add_argument("--raw-dir", required=True)
    b.add_argument("--out-dir", default=str(GRAPH_DIR))
    b.add_argument("--theaters", default=",".join(THEATERS))
    a = ap.parse_args(argv)
    return {"fetch": cmd_fetch, "fetch-pbf": cmd_fetch_pbf, "build": cmd_build}[a.cmd](a)


if __name__ == "__main__":
    sys.exit(main())
