"""Cache ERA5 reanalysis for explicit PyPSA model hour labels, interpreted as UTC."""

import json
import math
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import urlencode

ROOT = Path(sys.argv[1])
CACHE = ROOT / "inputs" / "era5"
CACHE.mkdir(exist_ok=True)
VARIABLES = ["temperature_2m", "wind_speed_100m", "shortwave_radiation"]


def fetch(day, coords):
    import hashlib

    params = {
        "latitude": ",".join(str(y) for x, y in coords),
        "longitude": ",".join(str(x) for x, y in coords),
        "start_date": day,
        "end_date": day,
        "hourly": ",".join(VARIABLES),
        "timezone": "GMT",
        "wind_speed_unit": "ms",
        "models": "era5",
        "cell_selection": "nearest",
        "elevation": ",".join(["nan"] * len(coords)),
    }
    url = "https://archive-api.open-meteo.com/v1/archive?" + urlencode(params, safe=",")
    file = CACHE / (day + "-" + hashlib.sha256(url.encode()).hexdigest()[:16] + ".json")
    if not file.exists():
        data = json.loads(
            subprocess.check_output(["curl", "-fsS", "--max-time", "40", url])
        )
        if not isinstance(data, list):
            data = [data]
        if len(data) != len(coords):
            raise ValueError("Weather location count mismatch")
        file.write_text(json.dumps(data))
        time.sleep(0.4)
    return json.loads(file.read_text())


def build(grid):
    site = ROOT / "site" / "pypsa" / grid
    index = json.loads((site / "index.json").read_text())
    cells = sorted(
        {(round(lon * 4) / 4, round(lat * 4) / 4) for _, lon, lat in index["buses"]}
    )
    if grid == "eur":
        # Small, explicitly sampled continental overview. No interpolation across days.
        sample = [cells[len(cells) // 2]]
        while len(sample) < 8:
            sample.append(
                max(cells, key=lambda p: min(math.dist(p, s) for s in sample))
            )
        cells = sample
    frames = {stamp: [] for stamp, _ in index["snapshots"]}
    for day in sorted({stamp[:10] for stamp in frames}):
        stations = {}
        for i in range(0, len(cells), 30):
            for row in fetch(day, cells[i : i + 30]):
                if row["utc_offset_seconds"] != 0 or [
                    row["hourly_units"][v] for v in VARIABLES
                ] != ["°C", "m/s", "W/m²"]:
                    raise ValueError("Unexpected ERA5 units")
                stations[row["longitude"], row["latitude"]] = row["hourly"]
        for stamp, readings in frames.items():
            if not stamp.startswith(day):
                continue
            for (lon, lat), hourly in stations.items():
                hour = hourly["time"].index(stamp[:16])
                values = [hourly[v][hour] for v in VARIABLES]
                if not all(
                    isinstance(v, (int, float)) and math.isfinite(v) for v in values
                ):
                    raise ValueError(f"Missing ERA5 data for {stamp} at {lon},{lat}")
                readings.append([lon, lat, *values])
        print(grid, day, len(stations), "ERA5 cells", flush=True)
    target = site / "weather.json"
    stage = target.with_suffix(".pending")
    stage.write_text(
        json.dumps(
            {"frames": frames, "inputSha256": index["inputSha256"]},
            separators=(",", ":"),
        )
    )
    stage.replace(target)


for grid in sys.argv[2:] or ("de", "eur"):
    build(grid)
