"""Compile local-only overlays. Never serve the raw pack, source trees or private model inputs."""

import csv
import json
import math
import sys
from datetime import date, datetime, timedelta
from pathlib import Path

ROOT: Path


def read(file):
    return json.loads(file.read_text())


def point(key, lon, lat, **props):
    if not (-180 <= lon <= 180 and -90 <= lat <= 90):
        raise ValueError("Invalid coordinates")
    return {
        "type": "Feature",
        "id": str(key),
        "properties": props,
        "geometry": {"type": "Point", "coordinates": [lon, lat]},
    }


def emit(key, features, info, **more):
    if not features or len({str(f["id"]) for f in features}) != len(features):
        raise ValueError(f"{key}: missing or duplicate identifiers")
    payload = json.dumps(
        dict(features=features, info=info, **more),
        allow_nan=False,
        separators=(",", ":"),
    )
    target = ROOT / "site" / "twins" / (key + ".json")
    target.parent.mkdir(exist_ok=True)
    stage = target.with_suffix(".pending")
    stage.write_text(payload)
    stage.replace(target)
    print(key, len(features), info)


def pack(name):
    return read(ROOT / "inputs" / "pack" / (name + ".geojson"))["features"]


def traffic(roads, pins):
    # Adapt clipped way geometry to TrafficOpsIQ. Only exact shared vertices
    # connect. Negative topology keys are internal, never emitted as node IDs.
    from trafficgeom.corridor import ROAD_CLASSES, detect

    known = {
        tuple(f["geometry"]["coordinates"]): f["properties"]["osm_id"] for f in pins
    }
    nodes, ways, axis = {}, [], []
    for f in roads:
        p, g = f["properties"], f["geometry"]
        if (
            p.get("highway") not in ROAD_CLASSES
            or p.get("bridge")
            or p.get("layer", "0") not in ("0", 0)
        ):
            continue
        parts = [g["coordinates"]] if g["type"] == "LineString" else g["coordinates"]
        for coords in parts:
            ids = []
            for x, y in coords:
                if (x, y) not in nodes:
                    ident = known.get((x, y), -1 - len(nodes))
                    nodes[x, y] = {
                        "type": "node",
                        "id": ident,
                        "lon": x,
                        "lat": y,
                        "tags": {"highway": "traffic_signals"} if ident > 0 else {},
                    }
                ids.append(nodes[x, y]["id"])
            ways.append({"type": "way", "id": -1 - len(ways), "nodes": ids, "tags": p})
            if p.get("name") == "Naper Boulevard":
                axis.extend((lat, lon) for lon, lat in coords)
    # Median centerline in latitude slices along the north-south arterial.
    import statistics

    bands = {}
    for lat, lon in set(axis):
        bands.setdefault(round(lat, 3), []).append((lat, lon))
    axis = [
        tuple(map(statistics.median, zip(*pts))) for _, pts in sorted(bands.items())
    ]
    result = detect({"elements": [*nodes.values(), *ways]}, axis)
    if result.name != "Naper Boulevard":
        raise ValueError(f"Unexpected corridor: {result.name}")
    intersections, membership = [], {}
    for j in result.intersections:
        matched = [n for n in j.osm_node_ids if n in known.values()]
        for n in matched:
            if n in membership:
                raise ValueError("Signal with ambiguous intersection")
            membership[n] = j.id
        approaches = ", ".join(a.direction for a in j.approaches) or "unknown"
        intersections.append(
            point(
                j.id,
                j.lon,
                j.lat,
                name=f"{j.name} | {approaches}",
                control_estimate=j.control,
                approaches=approaches,
                matched_signal_nodes=", ".join(map(str, matched)) or "none",
                method="TrafficOpsIQ · reconstructed from clipped OSM ways",
                status="Geometry only; no measured periods",
                flags="; ".join(j.flags),
            )
        )
    for f in pins:
        p = f["properties"]
        p["intersection"] = membership.get(p["osm_id"], "unmatched")
    emit(
        "junctions",
        intersections,
        f"Naper Blvd · {len(membership)} signal node(s) matched · geometry only",
    )


def city():
    layers = {
        k: pack("Naperville-" + k + "-OSM") for k in ["roads", "signals", "buildings"]
    }
    traffic(layers["roads"], layers["signals"])
    for key, features in layers.items():
        for f in features:
            p = f["properties"]
            f["id"] = f"{p['osm_type']}/{p['osm_id']}"
            p.setdefault(
                "name", f"{p.get('highway', p.get('building', 'building'))} · {f['id']}"
            )
            if key == "roads":
                p.update({"stroke": "#8dbddd", "stroke-width": 2})
            elif key == "signals":
                p["name"] = f"Signal {p['osm_id']} · {p['intersection']}"
        emit(key, features, "Naperville extract · © OpenStreetMap contributors")
    routes = pack("Chicago-corridors-SCENARIO")
    for f in routes:
        p = f["properties"]
        f["id"] = p["id"]
        p.update(
            {"stroke": "#ff915d" if p["tti"] >= 1.5 else "#63cceb", "stroke-width": 5}
        )
    emit("corridors", routes, "SCENARIO · Mon 07:30 · not observed traffic")


def buildings():
    base = pack("Buffalo-building-loads-SIM-2017")
    design = pack("Buffalo-electrical-layout-DESIGN")
    for f in base + design:
        f["id"] = f["properties"]["id"]
    samples = []
    with (ROOT / "inputs/pack/Buffalo-hourly-SIM-2017.csv").open() as source:
        for i, row in enumerate(csv.DictReader(source), 1):
            tag = row["source_model_time"]
            if datetime.strptime(tag, "%Y/%m/%d %H:%M:%S") != datetime(
                2017, 1, 1
            ) + timedelta(hours=i):
                raise ValueError("Noncontiguous model clock")
            kw = [float(row["building_" + f["id"] + "_facility_kw"]) for f in base]
            if not all(0 <= v < math.inf for v in kw) or not math.isclose(
                sum(kw), float(row["combined_facility_kw"])
            ):
                raise ValueError("Facility demand mismatch")
            samples.append([tag, *kw])
    if len(samples) != 8760 or any(
        abs(sum(r[i] for r in samples) - f["properties"]["facility_kwh"]) > 1
        for i, f in enumerate(base, 1)
    ):
        raise ValueError("Missing hours or annual energy mismatch")
    peak = max(range(len(samples)), key=lambda i: sum(samples[i][1:]))
    emit(
        "demand",
        base,
        "SIM · facility kW · source hour ending",
        samples=samples,
        peak=peak,
    )
    emit("design", design, "Separate design · no flow or feeder assignment")


def counties():
    import shapefile
    from pyproj import Transformer
    from shapely import transform
    from shapely.geometry import Point, mapping, shape

    forward = Transformer.from_crs(4269, 4326, always_xy=True).transform
    records = {
        f["properties"]["geoid"]: f for f in pack("Illinois-county-estimates-ACS2024")
    }
    features = []
    with shapefile.Reader(str(ROOT / "inputs/cb2024.zip")) as reader:
        for row in reader.iterShapeRecords():
            if row.record.STATEFP != "17":
                continue
            fid = row.record.GEOID
            f = records[fid]
            area = transform(
                shape(row.shape.__geo_interface__), forward, interleaved=False
            )
            if not area.covers(Point(*f["geometry"]["coordinates"])):
                raise ValueError("County mismatch: " + fid)
            f["id"] = fid
            f["geometry"] = mapping(area)
            p = f["properties"]
            share = p["broadband_share"]
            p.update(
                {
                    "fill": "#28cebc"
                    if share >= 0.9
                    else "#42a5f5"
                    if share >= 0.8
                    else "#ffad5e",
                    "fill-opacity": 0.45,
                }
            )
            features.append(f)
    if len(features) != len(records) or len(features) != 102:
        raise ValueError("Incomplete Illinois county join")
    emit("counties", features, "ACS 2024 · 5-year · household broadband, not coverage")


def screened(passes, rate, cutoff):
    def stamp(p):
        return datetime.fromisoformat(p[0])

    valid = sorted(
        [
            p
            for p in passes
            if stamp(p).date() <= cutoff
            and p[4] >= 5
            and 0 <= p[3] <= 0.25
            and (p[5] is None or 0 <= p[5] <= 0.3)
            and math.isfinite(p[2])
        ],
        key=stamp,
    )
    while len(valid) > 2:
        scores = []
        for i in range(1, len(valid) - 1):
            a, b, c = valid[i - 1 : i + 2]
            gap = max(stamp(b) - stamp(a), stamp(c) - stamp(b)).total_seconds() / 86400
            deviation = max(min(a[2], c[2]) - b[2], b[2] - max(a[2], c[2]))
            scores.append((deviation - 1 - rate * gap, i))
        margin, i = max(scores)
        if margin <= 0:
            break
        valid.pop(i)
    return valid


def water():
    archive = read(ROOT / "inputs/wmarchive.json")
    cutoff = date.fromisoformat(archive["through"])
    features = []
    for loc in read(ROOT / "inputs/wmplaces.json")["reservoirs"]:
        key = loc["id"]
        passes = screened(
            archive["reservoirs"][key]["passes"],
            loc.get("despikePerGapDayM", 0.05),
            cutoff,
        )
        props = {
            "name": loc["name"],
            "cutoff": str(cutoff),
            "product": loc.get("product", "atl13").upper(),
            "valid_passes": len(passes),
            "status": "no valid observations",
            "country": loc["country"],
        }
        color = "#a4a4a4"
        if passes:
            stamp, _, height, mad, n, *_ = passes[-1]
            age = (cutoff - date.fromisoformat(stamp[:10])).days
            props.update(
                height_m=height,
                observed=stamp,
                mad_m=mad,
                samples=n,
                age_at_cutoff_days=age,
                status="stale at cutoff" if age > 90 else "archived",
            )
            props["name"] += f" | {height:.2f} m · {stamp[:10]}"
            if len(passes) > 1:
                delta = round(height - passes[-2][2], 3)
                props.update(previous=passes[-2][0], change_m=delta)
                props["name"] += f" | {delta:+.2f} m"
                if age <= 90:
                    color = "#53c5f7" if delta >= 0 else "#ff9b58"
        props["marker-color"] = color
        features.append(point(key, loc["lon"], loc["lat"], **props))
    emit("water", features, f"ICESat-2 · through {cutoff} · change vs previous pass")


def field():
    tasks = []
    for i, f in enumerate(read(ROOT / "inputs/hot.json")["features"], 1):
        if f["geometry"]["type"] != "Polygon":
            raise ValueError("Not a task boundary")
        tasks.append(
            {
                "type": "Feature",
                "id": str(i),
                "geometry": f["geometry"],
                "properties": {
                    "name": f"Kathmandu · fixture {i} · progress unknown",
                    "status": "unknown",
                },
            }
        )
    emit("tasks", tasks, "Kathmandu · geometry fixture · no progress reported")
    briefs = read(ROOT / "inputs/synergy.json")
    with (ROOT / "inputs/countries.csv").open() as stream:
        countries = {r["country"]: r for r in csv.DictReader(stream)}
    pins = []
    # Explicit editorial country mapping, never a geocode of article text.
    for slug, code in [("sudan-access", "SD")]:
        post = next(p for p in briefs["articles"] if p["id"] == slug)
        where = countries[code]
        pins.append(
            point(
                slug,
                float(where["longitude"]),
                float(where["latitude"]),
                name="DRAFT · " + post["title"],
                area=where["name"],
                summary=post["summary"],
                source="https://kvnloo.github.io/synergy.ai/",
                review_label=post["reviewed"],
                scope="Country context only; AI-assisted, not field evidence",
            )
        )
    emit("briefs", pins, "Sudan · editorial draft · no task association")


if __name__ == "__main__":
    ROOT = Path(sys.argv[1]).resolve()
    sys.path.insert(0, str(ROOT / "inputs"))
    city()
    buildings()
    counties()
    water()
    field()
