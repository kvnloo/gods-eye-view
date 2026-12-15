#!/usr/bin/env python3
"""Octave CommandTargetAdapter evaluator for God's Eye View.

    bench_gev.py --artifact <bundle file> --mode tier_s|tier_b|split [--split train|val|cert] [--seed N]

Materializes the candidate bundle (isolated build + check:boundaries, cached by sha), runs the Chromium
CDP benchmark (bench_gev.mjs) against `vite preview` of that build, and prints ONE Octave JSON line:

    {"ok": true, "value": <composite_ms, lower is better>,
     "metrics": {...worst-case guards + summaries...},
     "raw": [{"item_id", "group_id", "values"}...],
     "descriptor": {...}}

Fails closed ({"ok": false, "error": ...}, exit 1) on build / boundary / bench failure.
Benchmark runs are serialized with a file lock so Tier-S/B never measure under contention.
stdlib only.
"""
from __future__ import annotations

import argparse
import fcntl
import json
import math
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import bundle as gevbundle  # noqa: E402

REPO_ROOT = HERE.parent
CACHE_DIR = HERE / ".builds"
LOCK_PATH = HERE / ".bench.lock"

TIER_S_SCENARIOS = ("desktop_local", "desktop_4g")
TIER_B_SCENARIOS = ("desktop_local", "desktop_4g", "mobile_4g", "desktop_warm")
FAMILY = {"desktop_local": "local", "desktop_4g": "net4g", "mobile_4g": "mobile", "desktop_warm": "warm"}

# numeric per-scenario fields forwarded as `raw` values (reducer + item ledger inputs)
RAW_FIELDS = (
    "ttfb_ms", "fcp_ms", "first_canvas_ms", "cover_hidden_ms", "tbt_ms", "long_task_count",
    "transfer_kb_total", "transfer_kb_js", "transfer_kb_cesium", "transfer_kb_css", "request_count",
    "js_heap_used_mb", "dom_node_count", "orbit_frame_p95_ms", "orbit_fps", "idle_gpu_fps",
    "console_errors", "page_errors", "failed_local_requests", "canvas_non_blank",
    "hud_mounted_views", "hud_interactive_ok", "cover_dismissed",
)

# cert uses held-out seeds; the cert/val splits only relabel items (same app, same scenarios) but keep
# the SplitManifest disjointness machinery honest.
SPLIT_SEED_OFFSET = {"train": 0, "val": 1_000_003, "cert": 2_000_029}


def composite(rows: dict) -> float:
    """Weighted holistic objective (lower is better); same weights as bench_gev.mjs, recomputed here so we
    never trust the browser-side aggregate."""
    s = w = 0.0

    def add(v, wt):
        nonlocal s, w
        s += v * wt
        w += wt

    d4, m4, dl, dw = (rows.get(k) for k in ("desktop_4g", "mobile_4g", "desktop_local", "desktop_warm"))
    if d4:
        add(d4["fcp_ms"], 0.2); add(d4["cover_hidden_ms"], 0.35); add(d4["tbt_ms"], 0.15)
    if m4:
        add(m4["fcp_ms"], 0.15); add(m4["cover_hidden_ms"], 0.3); add(m4["tbt_ms"], 0.15)
    if dl:
        add(dl["cover_hidden_ms"], 0.15); add(dl["tbt_ms"], 0.1)
        add(dl["orbit_frame_p95_ms"] * 15, 0.1); add(dl["idle_gpu_fps"] * 30, 0.05)
    if dw:
        add(dw["cover_hidden_ms"], 0.15)
    return round(s / w, 2) if w else 0.0


def bucket(v: float, edges: tuple, labels: tuple) -> str:
    for e, lab in zip(edges, labels):
        if v < e:
            return lab
    return labels[-1]


def fail(msg: str, **extra) -> int:
    print(json.dumps({"ok": False, "error": msg, **extra}, sort_keys=True))
    return 1


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--artifact", required=True)
    ap.add_argument("--mode", required=True, choices=("tier_s", "tier_b", "split"))
    ap.add_argument("--split", default="train", choices=tuple(SPLIT_SEED_OFFSET))
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--repo-root", default=str(REPO_ROOT))
    ap.add_argument("--cache-dir", default=str(CACHE_DIR))
    ap.add_argument("--screenshot-dir", default=None)
    ap.add_argument("--timeout", type=float, default=900.0)
    a = ap.parse_args(argv)

    try:
        bundle_bytes = Path(a.artifact).read_bytes()
    except OSError as e:
        return fail(f"artifact unreadable: {type(e).__name__}")

    scenarios = TIER_S_SCENARIOS if a.mode == "tier_s" else TIER_B_SCENARIOS
    split = "train" if a.mode != "split" else a.split
    seed = a.seed + SPLIT_SEED_OFFSET[split]

    m = gevbundle.materialize_build(bundle_bytes, a.repo_root, a.cache_dir)
    if not m.get("ok"):
        return fail("build failed", stage=m.get("stage"), log=str(m.get("log", ""))[-600:])
    if not m.get("boundaries_ok"):
        return fail("check:boundaries failed", stage="boundaries")

    cmd = ["node", str(HERE / "bench_gev.mjs"), "--repo-root", m["dir"], "--scenarios", ",".join(scenarios),
           "--seed", str(seed)]
    if a.screenshot_dir:
        cmd += ["--screenshot-dir", a.screenshot_dir]
    LOCK_PATH.touch(exist_ok=True)
    with open(LOCK_PATH, "r+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            p = subprocess.run(cmd, capture_output=True, text=True, timeout=a.timeout, cwd=str(REPO_ROOT))
        except subprocess.TimeoutExpired:
            return fail("bench timeout", stage="bench")
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)
    out = None
    for line in reversed(p.stdout.splitlines()):
        if line.strip():
            try:
                out = json.loads(line)
            except json.JSONDecodeError:
                out = None
            break
    if p.returncode != 0 or not isinstance(out, dict) or out.get("ok") is not True:
        err = (out or {}).get("error") if isinstance(out, dict) else None
        return fail(f"bench failed: {err or p.stderr[-300:]}", stage="bench")

    rows = {}
    for r in out.get("scenarios", []):
        name = r.get("scenario")
        if name in scenarios:
            rows[name] = r
    if set(rows) != set(scenarios):
        return fail("bench missing scenarios", stage="bench")
    for name, r in rows.items():
        for f in RAW_FIELDS:
            v = r.get(f)
            if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
                return fail(f"non-numeric {name}.{f}", stage="bench")

    value = composite(rows)
    if not math.isfinite(value) or value <= 0:
        return fail("composite invalid", stage="bench")

    def worst(field, fn):
        return float(fn(rows[s][field] for s in scenarios))

    d4 = rows["desktop_4g"]
    dl = rows["desktop_local"]
    mb = rows.get("mobile_4g")
    metrics = {
        "console_errors": worst("console_errors", max),
        "page_errors": worst("page_errors", max),
        "failed_local_requests": worst("failed_local_requests", max),
        "canvas_non_blank": worst("canvas_non_blank", min),
        "cover_dismissed": worst("cover_dismissed", min),
        "hud_interactive_ok": worst("hud_interactive_ok", min),
        "hud_mounted_views": worst("hud_mounted_views", min),
        "js_heap_used_mb": worst("js_heap_used_mb", max),
        "idle_gpu_fps": worst("idle_gpu_fps", max),
        "boundaries_ok": 1.0,
        "fcp_4g_ms": float(d4["fcp_ms"]),
        "cover_4g_ms": float(d4["cover_hidden_ms"]),
        "tbt_local_ms": float(dl["tbt_ms"]),
        "transfer_kb_4g": float(d4["transfer_kb_total"]),
        "orbit_p95_ms": float(dl["orbit_frame_p95_ms"]),
    }
    if mb:
        metrics["cover_mobile_ms"] = float(mb["cover_hidden_ms"])

    raw = []
    for name in sorted(rows):
        raw.append({
            "item_id": f"{split}.{name}",
            "group_id": f"{split}.{FAMILY[name]}",
            "values": {**{f: float(rows[name][f]) for f in RAW_FIELDS}, "boundaries_ok": 1.0},
        })
    descriptor = {
        "transfer_bucket": bucket(d4["transfer_kb_total"], (4000, 6500), ("xfer_lt4mb", "xfer_lt6.5mb", "xfer_ge6.5mb")),
        "tbt_bucket": bucket(dl["tbt_ms"], (1500, 4000), ("tbt_lt1.5s", "tbt_lt4s", "tbt_ge4s")),
        "runtime_bucket": bucket(dl["orbit_frame_p95_ms"], (50, 150), ("orbit_lt50", "orbit_lt150", "orbit_ge150")),
    }
    print(json.dumps({"ok": True, "value": value, "metrics": metrics, "raw": raw, "descriptor": descriptor,
                      "sha16": m.get("bundle_sha16")}, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
