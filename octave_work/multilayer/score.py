"""Check a complete same-device ABBA panel and report paired improvements."""
import itertools
import json
import math
import statistics as stats
import sys
from pathlib import Path

EXPECTED = dict(flights=3000, ships=800, traffic=1000, satellites=1500,
                events=250, cameras=250, flow=400, jam=200)
METRICS = ("orbit_p50_ms", "orbit_p95_ms", "orbit_p99_ms",
           "long_task_total_ms", "js_heap_used_mb", "idle_gpu_fps")


def paired(rows, key):
    arms = {side: [stats.mean(r[key] for r in rows
                             if r["block"] == block and r["side"] == side)
                   for block in range(1, 9)] for side in "AB"}
    differences = [a - b for a, b in zip(arms["A"], arms["B"])]
    delta = stats.mean(differences)
    half_width = 2.364624251 * stats.stdev(differences) / math.sqrt(8)
    extreme = sum(math.fsum(sign * d for sign, d in zip(signs, differences))
                  >= math.fsum(differences)
                  for signs in itertools.product((-1, 1), repeat=8))
    return {"A": stats.mean(arms["A"]), "B": stats.mean(arms["B"]),
            "A_minus_B": delta, "ci95": [delta - half_width, delta + half_width],
            "p_one_sided": extreme / 256}


def score(rows):
    order = [(b, side) for b in range(1, 9) for side in "ABBA"]
    if [(r["block"], r["side"]) for r in rows] != order:
        raise ValueError("expected exactly eight complete ABBA blocks")
    if not all(math.isfinite(r[key]) and r[key] >= 0
               for r in rows for key in METRICS):
        raise ValueError("invalid sample")
    metrics = {key: paired(rows, key) for key in METRICS}
    p95 = metrics["orbit_p95_ms"]
    long = metrics["long_task_total_ms"]
    candidate = [r for r in rows if r["side"] == "B"]
    guards = {
        "hardware": all("NVIDIA" in r["renderer"] and "L4" in r["renderer"]
                        and r["renderer"] == rows[0]["renderer"]
                        and r["compositing"].startswith("enabled") for r in rows),
        "errors": all(r["errors"] == [] for r in rows),
        "rows": all(r["rendered_entity_count"] == sum(EXPECTED.values()) and
                    r[point]["counts"] == EXPECTED
                    for r in rows for point in ("start", "finish")),
        "visible": all(r[point]["visible"] == rows[0][point]["visible"] and
                       set(r[point]["visible"]) == set(EXPECTED) and
                       all(0 < n <= EXPECTED[k] for k, n in r[point]["visible"].items())
                       for r in rows for point in ("start", "finish")),
        "heap": max(r["js_heap_used_mb"] for r in candidate) <= 150,
        "idle": max(r["idle_gpu_fps"] for r in candidate) <= 3,
        # v2 gates (gev-opt-multilayer-60fps-v2): p95 <= 20 ms with a cut of
        # at least 50% (p <= .05), and the candidate's long tasks <= 50 ms.
        "p95": p95["B"] <= 20 and p95["B"] <= .50 * p95["A"]
        and p95["p_one_sided"] <= .05,
        "long_tasks": long["B"] <= 50,
    }
    return {"verdict": "keep" if all(guards.values()) else "discard",
            "n": 8, "guards": guards, "metrics": metrics}


if __name__ == "__main__":
    records = [json.loads(line) for line in Path(sys.argv[1]).read_text().splitlines()]
    print(json.dumps(score(records), indent=2, allow_nan=False))
