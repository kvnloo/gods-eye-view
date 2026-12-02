# /// script
# requires-python = ">=3.11"
# dependencies = ["h3>=4,<5", "countryinfo==0.1.2", "pycountry"]
# ///
"""uv run scripts/world/research.py [--refresh] builds private and receiver views."""

import json, sys, csv, re
from collections import defaultdict, Counter
from statistics import mean
from pathlib import Path
from countryinfo import CountryInfo
import h3, pycountry
from collect import root, save
import subprocess

if "--refresh" in sys.argv:
    subprocess.run(
        [sys.executable, str(Path(__file__).with_name("collect.py"))], check=True
    )


def load(file):
    return json.loads((root / file).read_text())


merges, releases, graph, asof = map(
    load, ["merges.json", "releases.json", "graph.json", "asof.json"]
)
assert set(merges) == set(releases)
world = load("../site/kardashev/replay.json")["world"]
assert len(world) == 15
base = "http://127.0.0.1:5198/"


def source(label, url):
    return {"label": label, "url": url}


def mission(
    key,
    title,
    repo,
    kind,
    place,
    stage,
    summary,
    next_step,
    sources,
    xy=None,
    link=None,
):
    m = dict(
        id=key,
        title=title,
        repo=repo,
        kind=kind,
        place=place,
        stage=stage,
        summary=summary,
        next=next_step,
        sources=sources,
    )
    if link:
        m["link"] = "/explore/" + link
    if xy:
        lon, lat = xy
        tile = h3.latlng_to_cell(lat, lon, 2)
        ring = [[x, y] for y, x in h3.cell_to_boundary(tile)]
        m.update(lat=lat, lon=lon, hex=ring + [ring[0]])
    return m


def trail(slug):
    top = merges[slug][0]
    tagged = releases[slug]
    links = [source("Latest merge · " + top["merged"][:10], top["url"])]
    if tagged:
        if tagged["url"] != top["url"]:
            links.append(source("Earlier ancestor", tagged["url"]))
        links.extend(
            [
                source("Release " + tagged["tag"], tagged["release"]),
                source("Ancestry", tagged["proof"]),
            ]
        )
    links.append(
        source(
            "All my merges",
            "https://github.com/"
            + slug
            + "/pulls?q=is%3Apr+author%3Akvnloo+is%3Amerged",
        )
    )
    return links


# Human-reviewed project use. Never infer an adopter's version or credit for an outcome.
uses = {
    "OpenFUSIONToolkit/OpenFUSIONToolkit": (
        "Devens, MA • SPARC",
        (-71.61, 42.54),
        "Engineers used TokaMaker to predict loads for SPARC and ARC. The analysis predates your spline fix.",
        "APS • SPARC design",
        "https://meetings-archive.aps.org/dpp/2024/to06/5/",
        "Reproduce a zero-axis profile on a public equilibrium. Compare the result before and after your fix.",
    ),
    "foxglove/mcap": (
        "Santa Monica, US",
        (-118.49, 34.02),
        "Coco uses MCAP to combine logs from its delivery robots in the Los Angeles area.",
        "Coco case study",
        "https://foxglove.dev/customers/coco",
        "Identify the reader and release Coco runs. Does it use the Python decoder?",
    ),
    "ada-url/ada": (
        "Node.js • global",
        None,
        "Node.js 18.16 switched URL parsing to Ada. That predates your optimization.",
        "Node.js release notes",
        "https://nodejs.org/en/blog/release/v18.16.0",
        "Check the vendored Ada revision in a current Node.js release, then benchmark URLSearchParams.",
    ),
    "AcademySoftwareFoundation/openexr": (
        "Film production",
        None,
        "OpenEXR is in the VFX Reference Platform. Its history in film predates these changes.",
        "ASWF • OpenEXR",
        "https://openexr.com/en/latest/about.html",
        "Find a VFX platform build that ships the Python attribute fix and test a round trip.",
    ),
    "PyPSA/PyPSA": (
        "Nigeria • simulation",
        (8.65, 9.1),
        "Our Nigeria run uses PyPSA-Earth. It does not establish use of your scenario fix by a utility.",
        "PyPSA-Earth",
        "https://github.com/pypsa-meets-earth/pypsa-earth",
        "Run the same line-loss case on both sides of the change. Compare outputs, not grid impact.",
    ),
}
traces = load("traces.json") if (root / "traces.json").exists() else {}
projects = []
for slug in [*uses, *(s for s in merges if s not in uses)]:
    if slug not in merges:
        continue
    prs = merges[slug]
    tag = releases[slug]
    links = trail(slug)
    stage = "Tag ancestry" if tag else "Merged"
    summary = f"{len(prs)} merged · Latest: {prs[0]['title']}."
    if tag:
        summary += f" {'An earlier merge' if tag['url'] != prs[0]['url'] else 'This merge'} is in the history of {tag['tag']}. Package inclusion needs verification."
    place, xy = "Location unknown", None
    step = (
        "Find a downstream deployment pinned to this release."
        if tag
        else "Check the next stable tag for this merge or a documented backport."
    )
    if slug in uses:
        place, xy, story, label, url, step = uses[slug]
        links.insert(0, source(label, url))
        summary = story + " " + summary
    if slug == "PyPSA/PyPSA" and (root / "probe.json").exists():
        proof = load("probe.json")
        if (
            proof["alignedFinite"]
            and proof["legacyError"]
            and proof["status"] == "optimal"
        ):
            stage = "Reproduced"
            summary = f"PyPSA {proof['version']} · Two scenarios solved. The removed conversion failed on the same 3-D loss array. Both flow tables are finite and aligned ({proof['shape'][0]} × {proof['shape'][1]}). This verifies the fix on a test grid, not utility adoption in Nigeria."
            links.insert(0, source("Regression · code and test", proof["diff"]))
            step = "Check whether a published grid study ran this version with both scenarios and transmission losses."
    if slug == "foxglove/mcap" and "mcap" in traces:
        t = traces["mcap"]
        if any(pr["url"] == t["merge"] for pr in prs):
            stage = "In package"
            summary = "Your 100k-chunk benchmark shipped in MCAP Rust 0.26.0. The decoder was reworked. Rerun 0.47.0 pins 0.25.0, before your change. Coco uses MCAP, but its version is unknown."
            step = "Compare indexed reads on the same robot log in both releases. Check Rerun’s next dependency update."
            links = [
                links[0],
                source("Your benchmark", t["merge"]),
                source("Published benchmark", t["package"]),
                source("Released reader", t["reader"]),
                source("Rerun · pinned dependencies", t["pin"]),
                source("0.26.0 ancestry", t["included"]),
                source("0.25.0 comparison", t["prior"]),
                links[-1],
            ]
    if slug == "ada-url/ada" and "ada" in traces:
        t = traces["ada"]
        if any(pr["url"] == t["merge"] for pr in prs):
            stage = "Older pin"
            summary = "Node.js 26.13.1 bundles Ada 4.0.0, which predates your change to sorting short URLSearchParams. The upstream optimization is real; it cannot be credited to this runtime."
            step = "Watch for a newer vendored Ada. Verify that Node uses this sort path before benchmarking it."
            links = [
                source("Bundled Ada · Node 26.13.1", t["pin"]),
                source("Compare against your change", t["prior"]),
                *links,
            ]
    projects.append(
        mission(
            "repo-" + slug.lower().replace("/", "--"),
            slug.split("/")[1],
            slug,
            "project",
            place,
            stage,
            summary,
            step,
            links,
            xy,
        )
    )

missions = [
    mission(
        "coco",
        "Sidewalk delivery",
        "foxglove/mcap",
        "field",
        "Santa Monica, US",
        "Project use",
        "Coco combined robot logs with MCAP. Your upstream Python change rejects mismatched schemas. No evidence yet connects that change to Coco’s fleet.",
        uses["foxglove/mcap"][-1],
        [source("Coco case study", uses["foxglove/mcap"][4]), *trail("foxglove/mcap")],
        (-118.49, 34.02),
    ),
    mission(
        "grid",
        "Power through the night",
        "PyPSA/PyPSA",
        "model",
        "Nigeria",
        "Simulation",
        "71 buses · 95 lines · 48 hours. Fixed AC checks passed 10 hours for the archived design versus 12 for nominal. Redispatch and 32.05 MWh more solar cuts cleared all 48 in the model.",
        "Inspect the constrained hours, then repeat on a held-out weather window.",
        [source("Grid replay", base + "?kardashev=1&frame=36"), *trail("PyPSA/PyPSA")],
        (8.65, 9.1),
        "?kardashev=1&frame=36#v=2&lat=9&lon=13&alt=2900000&pitch=-90",
    ),
]
counties = [
    f["properties"]
    for f in load("../site/twins/counties.json")["features"]
    if f["properties"].get("broadband_share") is not None
]
lo, hi = sorted(counties, key=lambda c: c["broadband_share"])[:: len(counties) - 1]
missions.append(
    mission(
        "illinois",
        "Where access falls short",
        "kvnloo/usaciv",
        "field",
        "Illinois, US",
        "ACS 2024",
        f"Across {len(counties)} counties, household broadband subscriptions range from {lo['broadband_share']:.1%} in {lo['name'].split(' |')[0]} to {hi['broadband_share']:.1%} in {hi['name'].split(' |')[0]}. This measures access, not software adoption.",
        "Compare margins of error and household counts before prioritizing a county.",
        [
            source(
                "ACS · Internet subscriptions",
                "https://data.census.gov/table/ACSST5Y2024.S2801",
            ),
            source("USACiv", "https://github.com/kvnloo/usaciv"),
        ],
        (-89.3, 40),
        "illinois",
    )
)
water = next(
    f
    for f in load("../site/twins/water.json")["features"]
    if "Grand Ethiopian Renaissance" in f["properties"]["name"]
)
w = water["properties"]
missions.append(
    mission(
        "water",
        "Nile reservoir watch",
        "WorldMonitor · ICESat-2",
        "field",
        "Ethiopia",
        "Observed",
        f"{w['observed'][:10]} · {w['height_m']:.2f} m, {w['change_m']:+.2f} m since {w['previous'][:10]}. An archived satellite measurement, not a flow estimate.",
        "Compare a later valid pass against the same season.",
        [source("ATL13", "https://nsidc.org/data/atl13")],
        water["geometry"]["coordinates"][:2],
        "water",
    )
)
missions.append(
    mission(
        "scigrid",
        "Grid bottlenecks",
        "PyPSA/PyPSA",
        "model",
        "Germany",
        "Simulation",
        "SciGRID-DE · 852 lines with hourly dispatch and ERA5 context. Explore flow, capacity and loading in the native layers.",
        "Switch scenarios at the same hour. Which lines cross 95%?",
        [source("European layer", base + "europe"), *trail("PyPSA/PyPSA")],
        (10, 51),
        "/",
    )
)
series = defaultdict(list)
for year in world:
    for c in year["countries"]:
        series[c["code"]].append(c)
for key, rows in sorted(
    series.items(), key=lambda it: -mean(r["gainPP"] for r in it[1])
):
    assert len(rows) == len(world)
    c = rows[0]
    n = sum(r["peakWorse"] for r in rows)
    missions.append(
        mission(
            "mix-" + key,
            "Wind × solar · " + c["name"],
            "Tong · Kardashev",
            "model",
            c["name"],
            "Simulation",
            f"2004–18 · Mean demand served: {mean(r['commonPct'] for r in rows):.2f}% common mix → {mean(r['localPct'] for r in rows):.2f}% local. Peak backup worsens in {n}/{len(rows)} weather years.",
            "Inspect the worst year. Can storage cut peak backup without giving up annual coverage?",
            [source("Weather study", "https://doi.org/10.5281/zenodo.5463202")],
            (c["lon"], c["lat"]),
            "?kardashev=1&view=world#v=2&lat=10&lon=20&alt=20000000&pitch=-90",
        )
    )
# No bulk geocoding service. Exact, manually reviewed location strings and country names only.
alias = {
    "england": "GB",
    "london": "GB",
    "tokyo": "JP",
    "philadelphia, pa": "US",
    "san francisco, ca": "US",
    "bay area, ca": "US",
    "rio de janeiro, brazil": "BR",
}
alias.update({c.name.casefold(): c.alpha_2 for c in pycountry.countries})
centres = {
    c.get("ISO", {}).get("alpha2"): c["latlng"][::-1]
    for c in CountryInfo().all().values()
    if len(c.get("latlng", [])) == 2
}
places = {}
for name, k, loc in graph["profiles"]:
    cc = alias.get(loc.strip().casefold())
    if cc in centres and cc:
        places[name, k] = cc
if (root / "countries.csv").exists():
    for row in csv.DictReader((root / "countries.csv").open()):
        name, k, cc = row["platform"], row["id"].lower(), row["country"].upper()
        if k in graph["contacts"][name] and cc in centres:
            places[name, k] = cc
networks = [
    dict(
        name=n,
        total=len(keys),
        mapped=sum(1 for key in keys if (n, key) in places),
        status="connections" if n == "LinkedIn" else "mutuals",
    )
    for n, keys in graph["contacts"].items()
]
private = []
shared = []
for cc in sorted(set(places.values())):
    records = [(n, k) for (n, k), country in places.items() if country == cc]
    place = pycountry.countries.get(alpha_2=cc).name
    urls = {
        "LinkedIn": "https://www.linkedin.com/in/",
        "X": "https://x.com/",
        "GitHub": "https://github.com/",
    }

    def cluster(redact):
        text = f"{len(records)} account links · Country marker, not a live location. Accounts may overlap."
        if not redact:
            text += " " + " · ".join(n + ": " + key for n, key in records)
        return mission(
            "circle-" + cc,
            place,
            "Nexus",
            "network",
            place,
            "Country only",
            text,
            "Check the connection before inviting a review. No outreach is automated.",
            [] if redact else [source(n + " · " + k, urls[n] + k) for n, k in records],
            centres[cc],
        )

    private.append(cluster(False))
    if len(records) >= 3:
        shared.append(cluster(True))
common = missions + projects
stats = dict(
    merged=sum(map(len, merges.values())),
    released=sum(bool(v) for v in releases.values()),
    projects=len(merges),
    regions=len(series),
)
assert len({m["id"] for m in common}) == len(common)
for audience, circles in [("private", private), ("tv", shared)]:
    out = dict(asOf=asof, stats=stats, networks=networks, missions=common + circles)
    if audience == "tv":
        for m in out["missions"]:
            m.pop("link", None)
            m["sources"] = [s for s in m["sources"] if s["url"].startswith("https://")]
    save(audience + ".json", out)
    print(audience, len(out["missions"]), "missions", len(circles), "country groups")
print(stats, networks)
