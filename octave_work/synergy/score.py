"""Reduce the complete preregistered panel. Reject missing runs or non-L4 samples."""

import json
import math
import operator
import sys
from pathlib import Path
from statistics import median

ROOT = Path(__file__).resolve().parents[1]
GUARDS = json.loads((ROOT / "guards.json").read_text())
COLD = ["desktop_local", "desktop_4g"]
CORE = {"scene-chrome", "cockpit", "display-controls", "command-dock", "layer-panels",
        "context", "welcome", "provider-settings", "intel-hud", "stories"}


def report(folder):
    groups = {"A": [], "B": [], "active": []}
    failures = []
    for block in range(1, 5):
        for label in ("A1", "B1", "B2", "A2", "active1", "active2"):
            name = f"{block}-{label}"
            data = json.loads((folder / f"{name}.json").read_text())
            active = label.startswith("active")
            scenarios = COLD[:1] if active else COLD
            rows = data["scenarios"]
            if not data["ok"] or [r["scenario"] for r in rows] != scenarios:
                raise ValueError(f"Incomplete panel at {name}")
            groups[label[:-1]].extend(rows)
            for row in rows:
                if not (folder / name / (row["scenario"] + ".png")).is_file():
                    raise ValueError(f"Missing screenshot at {name}")
                if not all(token in (row.get("renderer") or "") for token in ("NVIDIA", "L4")):
                    raise ValueError(f"Non-L4 browser at {name}")
                if (row["features"]["gpu_compositing"] != "enabled"
                        or row["features"]["webgl"] != "enabled"):
                    failures.append(f"{name} hardware compositing")
                if active:
                    probe = row["probe"]
                    if not all(token in (probe["renderer"] or "") for token in ("NVIDIA", "L4")):
                        raise ValueError(f"Non-L4 Cesium context at {name}")
                    if (probe["canvas"] != [1920, 1080] or probe["tiers"] != 5
                            or probe["contextLost"] or not probe["docked"] or not probe["tilesLoaded"]
                            or set(probe["mountedAtBoot"]) != CORE
                            or set(probe["hosts"]) != CORE | {"synergy"}
                            or probe["heading"] != "Kingwood" or probe["sites"] != 2 or probe["routes"] != 1
                            or abs(probe["end"] - probe["start"]) < 1e-6):
                        failures.append(f"{name} active view")
                    if not 0 < row["orbit_frame_p95_ms"] <= 20:
                        failures.append(f"{name} orbit_frame_p95_ms")
                    if not 55 <= row["orbit_fps"]:
                        failures.append(f"{name} orbit_fps")
                    if not 0 <= row["idle_gpu_fps"] <= 1:
                        failures.append(f"{name} idle_gpu_fps")
                for guard in GUARDS:
                    key = guard["metric"]
                    # The package boundary check runs separately in Boat.
                    if guard["split"] != "tier_s" or key == "boundaries_ok":
                        continue
                    value = row[key]
                    check = {"<=": operator.le, ">=": operator.ge}[guard["op"]]
                    if not math.isfinite(value) or not check(value, guard["bound"]):
                        failures.append(f"{name} {row['scenario']} {key}")
    cold = {}
    for scenario in COLD:
        cold[scenario] = {
            key: [median(row[key] for row in groups[arm] if row["scenario"] == scenario)
                  for arm in ("A", "B")]
            for key in ("cover_hidden_ms", "fcp_ms", "tbt_ms", "transfer_kb_js")
        }
        base, candidate = cold[scenario]["cover_hidden_ms"]
        if candidate > base:
            failures.append(f"{scenario} median cover_hidden_ms")
    samples = groups["active"]
    active = {key: [min(values), median(values), max(values)]
              for key in ("orbit_frame_p95_ms", "orbit_fps", "js_heap_used_mb",
                          "idle_gpu_fps", "console_errors", "page_errors", "hud_mounted_views",
                          "canvas_non_blank", "failed_local_requests")
              for values in [[r[key] for r in samples]]}
    return {"commit": (folder / "SCORING_COMMIT").read_text().strip(),
            "cold_medians_base_candidate": cold, "active_min_median_max": active,
            "settle_ms": [row["probe"]["settleMs"] for row in samples],
            "failures": failures}


if __name__ == "__main__":
    print(json.dumps(report(Path(sys.argv[1])), indent=2))
