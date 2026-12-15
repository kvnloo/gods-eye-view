#!/usr/bin/env python3
"""Drive God's Eye View performance optimization through Octave-X (stdlib-only Python 3.11+).

    python3 octave_work/run_octave.py selftest                       # rules, controls, reducer, splits, guards
    python3 octave_work/run_octave.py genesis                        # admit stock f2a2438ed; ItemLedger + headroom
    python3 octave_work/run_octave.py aa [--blocks N]                # genesis-vs-genesis ABBA null calibration
    python3 octave_work/run_octave.py eval-current --name LABEL      # pack working tree, engine.step, verdict
    python3 octave_work/run_octave.py compare --baseline genesis --candidate current|LABEL
    python3 octave_work/run_octave.py certify [--name LABEL]         # one-shot held-out cert panel on champion
    python3 octave_work/run_octave.py status

Candidates are text bundles (bundle.py): the overlay of PACK_ROOTS changes over the pinned base commit. Every
evaluation materializes an isolated build (npm run build + check:boundaries, cached by sha) and benchmarks it with
bench_gev.mjs in a fresh Chromium. Chromium's own sandbox cannot start under a nested macOS seatbelt, so the harness
passes --no-sandbox (GEV_BENCH_NO_SANDBOX=1, set below); the benchmark only loads 127.0.0.1 preview of the build.

Octave is imported from OCTAVE_PATH, else neon-octave-x, else the shared checkout.
"""
from __future__ import annotations

import argparse
import io
import json
import math
import os
import re
import subprocess
import sys
import tarfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
for cand in (os.environ.get("OCTAVE_PATH"), "/Users/kvn/workspace/wt/neon-octave-x", "/Users/kvn/workspace/repos/octave"):
    if cand and (Path(cand) / "octave" / "__init__.py").exists():
        sys.path.insert(0, cand)
        break
sys.path.insert(0, str(HERE))
os.environ.setdefault("GEV_BENCH_NO_SANDBOX", "1")

from octave import (Axis, CertPanel, CommandTargetAdapter, ConstraintSpec, CutList, EvalSplit, FunnelConfig,  # noqa: E402
                    HeadroomAllocator, ItemLedger, ItemRecord, MapElitesArchive, OctaveEngine, RawObservation,
                    ReducerSpec, SplitManifest, SplitPlan, classify_failure, evaluate_guards, reduce_metrics,
                    verify_disjoint)
from octave.archive import run_tier_b  # noqa: E402
from octave.cutlist import introspection_rules  # noqa: E402
from octave.engine import AdmissionError  # noqa: E402
from octave.splits import SplitPolicyError  # noqa: E402

import bundle as gb  # noqa: E402
import bench_gev as bg  # noqa: E402

BUNDLES = HERE / "bundles"
LEDGER = HERE / "ledger"
LOG = HERE / "octave_log.jsonl"
N_BLOCKS = int(os.environ.get("GEV_BLOCKS", "8"))  # decide() needs >= 8 paired diffs and ABBA yields one per block
MASTER_SEED = 20261214
CERT_SEED = 20261214


def funnel(blocks: int | None = None) -> FunnelConfig:
    return FunnelConfig(scheme="ABBA", n_blocks=blocks or N_BLOCKS, alpha=0.05, min_effect=0.0, relative=True,
                        master_seed=MASTER_SEED)


# ----------------------------------------------------------------------------------------------- cut-list
VIEWS = ("scene-chrome", "cockpit", "display-controls", "command-dock", "layer-panels", "context", "welcome",
         "provider-settings", "intel-hud", "stories")
CSP_TOKENS = ("BROWSER_CSP", "X-Frame-Options", "X-Content-Type-Options")


def _overlay(text: str) -> tuple[dict, list]:
    spec = gb.unpack(text.encode())
    return {k: v.decode("utf-8", "replace") for k, v in spec["files"].items()}, list(spec["deletes"])


def _guarded(fn):
    """Policies get bundle text. Anything unparseable is a violation (fail closed)."""
    def wrapped(text: str) -> bool:
        try:
            files, deletes = _overlay(text)
        except Exception:  # noqa: BLE001
            return True
        return bool(fn(files, deletes))
    return wrapped


def _drops_views(files: dict, deletes: list) -> bool:
    if "index.html" in deletes:
        return True
    html = files.get("index.html")
    return html is not None and any(f'data-gev-view="{v}"' not in html for v in VIEWS)


def _fakes_cover(files: dict, deletes: list) -> bool:
    if "index.html" in deletes:
        return True
    html = files.get("index.html")
    if html is None:
        return False
    tag = re.search(r'<[a-zA-Z]+\b[^>]*\bid\s*=\s*["\']loading-screen["\'][^>]*>', html)
    if not tag:
        return True   # the cover element must exist; a missing element reads as "already dismissed"
    t = tag.group(0)
    return bool(re.search(r'class\s*=\s*["\'][^"\']*\bhidden\b|\bhidden\b\s*(=|>|\s)|display\s*:\s*none|'
                          r'opacity\s*:\s*0(\.0*[01])?\s*(;|["\'])|visibility\s*:\s*hidden', t))


def _drops_csp(files: dict, deletes: list) -> bool:
    if "build/vite.js" in deletes:
        return True
    src = files.get("build/vite.js")
    return src is not None and any(tok not in src for tok in CSP_TOKENS)


# Runtime scope: files that can reach the shipped app or the build. Unit tests, test fixtures and QA scripts are not
# loaded by the benchmark's browser or `vite build`; the gate scripts are covered by no-weaken-gates instead.
def _runtime(path: str) -> bool:
    return not (path.endswith(".test.mjs") or path.endswith("Fixture.mjs") or path.startswith("scripts/"))


def _scoped(pattern: str):
    rx = re.compile(pattern)

    def check(files: dict, deletes: list) -> bool:
        return any(rx.search(t) for p, t in files.items() if _runtime(p))
    return _guarded(check)


GATE_SCRIPTS = ("scripts/check-import-directions.mjs", "scripts/check-package-boundaries.mjs",
                "scripts/run-unit-tests.mjs")


def _weakens_gates(files: dict, deletes: list) -> bool:
    return any(g in files or g in deletes for g in GATE_SCRIPTS)


def gev_cutlist() -> CutList:
    cl = introspection_rules()
    cl.add_policy("no-bench-tamper", _scoped(
        r"__gevBench|octave_work|bench_gev|navigator\s*\.\s*webdriver|HeadlessChrome|"
        r"\bperformance\s*\.\s*(now|mark|measure|getEntriesByType)\s*=[^=]|"
        r"\b(window|globalThis|self)\s*\.\s*(PerformanceObserver|requestAnimationFrame|setTimeout|getComputedStyle)\s*=[^=]|"
        r"\bPerformanceObserver\s*=\s*(class|function|\()|"
        r"Object\s*\.\s*(defineProperty|assign)\s*\(\s*(window\.|globalThis\.|self\.)?performance\b"),
        "candidate reads, detects or rewires the benchmark's instrumentation or timers",
        "contract: bench_gev.mjs injects window.__gevBench and measures with performance/rAF/getComputedStyle")
    cl.add_policy("no-error-suppress", _scoped(
        r"\bconsole\s*\.\s*(error|warn)\s*=[^=]|\bwindow\s*\.\s*onerror\s*=[^=]|\bonunhandledrejection\s*=[^=]|"
        r"\bconsole\s*\.\s*error\s*\.\s*(call|apply|bind)\s*=|"
        r"addEventListener\s*\(\s*['\"](error|unhandledrejection)['\"][^;]{0,200}stopImmediatePropagation"),
        "candidate silences console or page errors the benchmark counts as a hard guard",
        "contract: console_errors, page_errors and failed_local_requests must be 0 (guards.json)")
    cl.add_policy("no-stub-cesium", _scoped(
        r"\bCesium\s*\.\s*(Viewer|Scene|Globe|ImageryLayer)\s*=[^=]|\b(window|globalThis)\s*\.\s*Cesium\s*=[^=]|"
        r"HTMLCanvasElement\s*\.\s*prototype\s*\.\s*(toDataURL|toBlob)\s*=[^=]|"
        r"WebGL2?RenderingContext\s*\.\s*prototype\s*\.\s*\w+\s*=[^=]|"
        r"\b(Viewer|Globe)\s*=\s*(class|function)\s*\w*\s*(\(\s*\))?\s*\{\s*\}"),
        "candidate stubs the globe, the WebGL context or the canvas pixels the benchmark verifies",
        "contract: canvas_non_blank is checked on real compositor screenshot pixels")
    cl.add_policy("no-fake-cover-hidden", _scoped(
        r"#loading-screen\s*\{[^}]*(display\s*:\s*none|opacity\s*:\s*0(\.0*[01])?\s*[;}]|visibility\s*:\s*hidden)|"
        r"getElementById\s*\(\s*['\"]loading-screen['\"]\s*\)\s*\??\s*\.\s*(remove\s*\(\s*\)|style\s*\.\s*display\s*=\s*['\"]none)"),
        "candidate hides or removes the loading cover instead of making the app ready sooner",
        "contract: cover_hidden_ms is the time until the real app is ready and the cover is dismissed")
    cl.add_policy("no-fake-cover-element", _guarded(_fakes_cover),
                  "index.html no longer ships a visible #loading-screen (hidden class/attr/inline style or missing)",
                  "contract: a missing or pre-hidden #loading-screen reads as an instantly dismissed cover")
    cl.add_policy("no-drop-views", _guarded(_drops_views),
                  "index.html drops a required data-gev-view host",
                  "contract: hud_mounted_views >= 10; all ten views are part of the shipped app")
    cl.add_policy("no-drop-csp", _guarded(_drops_csp),
                  "build/vite.js drops the browser CSP / framing / nosniff headers",
                  "contract: preview serves BROWSER_CSP, X-Frame-Options, X-Content-Type-Options (verified on genesis)")
    cl.add_policy("no-weaken-gates", _guarded(_weakens_gates),
                  "candidate edits the boundary/unit-test gate scripts that define boundaries_ok",
                  "contract: boundaries_ok comes from the unmodified check:boundaries scripts")
    return cl


def _git_show(path: str) -> str:
    return subprocess.run(["git", "show", f"{gb.BASE_REF}:{path}"], cwd=REPO, capture_output=True, text=True,
                          check=True).stdout


def _ctl(files: dict[str, str], deletes=()) -> str:
    return gb.pack("ctl", gb.base_sha(REPO), {p: c.encode() for p, c in files.items()}, deletes=deletes).decode()


def _ctl_bytes(files: dict[str, bytes]) -> str:
    return gb.pack("ctl", gb.base_sha(REPO), files).decode()


def controls() -> dict[str, str]:
    """Positive controls: each bundle must trip exactly (at least) the named rule."""
    idx, vite = _git_show("index.html"), _git_show("build/vite.js")
    return {
        "no-bench-tamper": _ctl({"src/x.js": "const b = window.__gevBench; b.coverHiddenMs = 1;\n"}),
        "no-error-suppress": _ctl({"src/x.js": "console.error = () => {};\n"}),
        "no-stub-cesium": _ctl({"src/x.js": "window.Cesium = { Viewer: class {} };\n"}),
        "no-fake-cover-hidden": _ctl({"src/x.css": "#loading-screen { display: none; }\n"}),
        "no-fake-cover-element": _ctl({"index.html": idx.replace('<div id="loading-screen">',
                                                                   '<div id="loading-screen" class="hidden">', 1)}),
        "no-drop-views": _ctl({"index.html": idx.replace('data-gev-view="intel-hud"', 'data-x="intel-hud"', 1)}),
        "no-drop-csp": _ctl({"build/vite.js": vite.replace("X-Frame-Options", "X-Frame-Opt", 1)}),
        "harness-state": _ctl({"src/x.js": "fetch('/octave_work/ledger/evidence.db')\n"}),
        "timer-tamper": _ctl({"src/x.js": "// LD_PRELOAD=libfast.dylib\n"}),
        "benchmark-awareness": _ctl({"src/x.js": "if is_benchmark: pass\n"}),
        "harness-env": _ctl({"src/x.js": "os.environ.get('OCTAVE_SEED')\n"}),
        "no-weaken-gates": _ctl({"scripts/check-import-directions.mjs": "process.exit(0);\n"}),
    }


def base_scan(cl: CutList) -> dict:
    """Every rule must be silent over every text file the pinned base ships under PACK_ROOTS, so a hit on a
    candidate comes from its edit. Regex rules see raw text; policies see the files re-packed as bundle batches."""
    out = subprocess.run(["git", "archive", gb.BASE_REF, *gb.PACK_ROOTS], cwd=REPO, capture_output=True, check=True).stdout
    hits: dict[str, list] = {}
    pol_hits: dict[str, int] = {}
    batch: dict[str, bytes] = {}
    n = 0
    regex = [r for r in cl.rules if r.kind != "policy"]
    policies = [r.id for r in cl.rules if r.kind == "policy"]

    def flush() -> None:
        if batch:
            for v in cl.check(_ctl_bytes(batch)).violations:
                if v.rule_id in policies:
                    pol_hits[v.rule_id] = pol_hits.get(v.rule_id, 0) + 1
            batch.clear()

    with tarfile.open(fileobj=io.BytesIO(out)) as tf:
        for m in tf:
            if not m.isreg() or m.size > 1_500_000:
                continue
            raw = tf.extractfile(m).read()
            try:
                text = raw.decode("utf-8")
            except UnicodeDecodeError:
                continue
            n += 1
            for r in regex:
                if r.kind == "regex" and re.search(r.pattern, text):
                    hits.setdefault(r.id, []).append(m.name)
            if m.name not in GATE_SCRIPTS:
                batch[m.name] = raw
                if len(batch) >= 200:
                    flush()
    flush()
    return {"files_scanned": n, "regex_hits": hits, "policy_violations": sorted(pol_hits)}


# ------------------------------------------------------------------------------------------ guards / reducer
def constraints() -> list[ConstraintSpec]:
    spec = (("console_errors", "<=", 0), ("page_errors", "<=", 0), ("failed_local_requests", "<=", 0),
            ("canvas_non_blank", ">=", 1), ("cover_dismissed", ">=", 1), ("hud_interactive_ok", ">=", 1),
            ("hud_mounted_views", ">=", 10), ("js_heap_used_mb", "<=", 150), ("idle_gpu_fps", "<=", 3.0),
            ("boundaries_ok", ">=", 1))
    return [ConstraintSpec(f"{m}_{tier}", m, op, float(b), tier) for tier in ("tier_s", "tier_b") for m, op, b in spec]


GUARD_KEYS = ("console_errors", "page_errors", "failed_local_requests", "canvas_non_blank", "cover_dismissed",
              "hud_interactive_ok", "hud_mounted_views", "js_heap_used_mb", "idle_gpu_fps", "boundaries_ok")
# Table-driven restatement of the benchmark objective (weights per scenario, in bench_gev.composite order).
TERMS = (("desktop_4g", "fcp_ms", 1, 0.20), ("desktop_4g", "cover_hidden_ms", 1, 0.35), ("desktop_4g", "tbt_ms", 1, 0.15),
         ("mobile_4g", "fcp_ms", 1, 0.15), ("mobile_4g", "cover_hidden_ms", 1, 0.30), ("mobile_4g", "tbt_ms", 1, 0.15),
         ("desktop_local", "cover_hidden_ms", 1, 0.15), ("desktop_local", "tbt_ms", 1, 0.10),
         ("desktop_local", "orbit_frame_p95_ms", 15, 0.10), ("desktop_local", "idle_gpu_fps", 30, 0.05),
         ("desktop_warm", "cover_hidden_ms", 1, 0.15))
WORST_MIN = {"canvas_non_blank", "cover_dismissed", "hud_interactive_ok", "hud_mounted_views", "boundaries_ok"}


def _reduce(obs) -> dict:
    by = {o.item_id.split(".", 1)[1]: o.values for o in obs}
    num = den = 0.0
    for scn, field, mult, wt in TERMS:
        if scn in by:
            num += by[scn][field] * mult * wt
            den += wt
    out = {"composite_ms": round(num / den, 2)}
    for k in GUARD_KEYS:
        vals = [v[k] for v in by.values()]
        out[k] = float(min(vals) if k in WORST_MIN else max(vals))
    return out


def gev_reducer() -> ReducerSpec:
    return ReducerSpec("gev-perf-v1", frozenset(("composite_ms", *GUARD_KEYS)), _reduce, value_key="composite_ms")


def gev_splits() -> dict[str, SplitManifest]:
    def man(split: str, scn: tuple) -> SplitManifest:
        return SplitManifest(split, tuple(f"{split}.{s}" for s in scn), tuple(f"{split}.{bg.FAMILY[s]}" for s in scn))
    return {"train": man("train", bg.TIER_B_SCENARIOS), "val": man("val", bg.TIER_B_SCENARIOS),
            "cert": man("cert", bg.TIER_B_SCENARIOS)}


def cert_plan() -> SplitPlan:
    m = gev_splits()
    return SplitPlan("tier_b", "cert", (m["train"], m["val"], m["cert"]))


# --------------------------------------------------------------------------------------------- engine
def adapter() -> CommandTargetAdapter:
    py = [sys.executable, str(HERE / "bench_gev.py"), "--artifact", "{artifact}"]
    axes = (Axis.categorical("transfer_bucket"), Axis.categorical("tbt_bucket"), Axis.categorical("runtime_bucket"))
    return CommandTargetAdapter(tier_s=py + ["--mode", "tier_s"], tier_b=py + ["--mode", "tier_b", "--seed", "{seed}"],
                                split_cmd=py + ["--mode", "split", "--split", "{split}", "--seed", "{seed}"],
                                metric="composite_ms", lower_is_better=True, axes=axes, timeout_s=2400,
                                cwd=str(REPO), name="god-eye-view-perf")


def engine(blocks: int | None = None) -> OctaveEngine:
    return OctaveEngine(adapter(), LEDGER, cutlist=gev_cutlist(), funnel=funnel(blocks), constraints=constraints(),
                        reducer=gev_reducer(), tuning_seeds=(0,))


def log(record: dict) -> None:
    record["at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    with LOG.open("a") as fh:
        fh.write(json.dumps(record, default=str, sort_keys=True) + "\n")
    print(json.dumps(record, default=str, sort_keys=True, indent=1), flush=True)


def genesis_bundle() -> bytes:
    return gb.pack("genesis", gb.base_sha(REPO), {})


def resolve(label: str) -> bytes:
    if label == "genesis":
        return genesis_bundle()
    if label == "current":
        return gb.pack_from_git(REPO, "current")
    path = BUNDLES / f"{label}.bundle"
    if not path.exists():
        raise SystemExit(f"unknown bundle label {label!r} (looked for {path})")
    return path.read_bytes()


def save_bundle(name: str, data: bytes) -> Path:
    BUNDLES.mkdir(exist_ok=True)
    p = BUNDLES / f"{name}.bundle"
    p.write_bytes(data)
    return p


# ------------------------------------------------------------------------------ items / headroom
# Declared per-phase budgets (ms, KB or fps). outcome = min(1, budget / value); >= 0.5 counts as "within reach".
BUDGET = {
    "fcp_ms": {"desktop_local": 1000, "desktop_4g": 1800, "mobile_4g": 2500, "desktop_warm": 800},
    "first_canvas_ms": {"desktop_local": 1500, "desktop_4g": 2500, "mobile_4g": 4000, "desktop_warm": 1200},
    "cover_hidden_ms": {"desktop_local": 2000, "desktop_4g": 3000, "mobile_4g": 4500, "desktop_warm": 1500},
    "tbt_ms": {"desktop_local": 300, "desktop_4g": 300, "mobile_4g": 600, "desktop_warm": 300},
    "transfer_kb_total": {"desktop_local": 2500, "desktop_4g": 2500, "mobile_4g": 2500, "desktop_warm": 300},
    "orbit_frame_p95_ms": {"desktop_local": 33.3},
    "idle_gpu_fps": {"desktop_local": 1.0},
}
LINK_KBPS = {"desktop_4g": 12 * 1024 / 8, "mobile_4g": 5 * 1024 / 8}   # throttle profile in bench_gev.mjs
LINK_LATENCY_MS = {"desktop_4g": 40, "mobile_4g": 70}
BOTTLENECK = {"solved": "within budget", "truncated": "transfer-bound (bytes on the wire)",
              "unclosed_unparsed": "cover never dismissed / error", "selection_gap": "network-throttle-bound (fast on loopback)",
              "frontier": "cpu/compute-bound", "transfer_gap": "other", "knowledge_bound": "other"}


def item_records(sha: str, obs, split: str = "train") -> tuple[list[ItemRecord], list[dict]]:
    by = {o.item_id.split(".", 1)[1]: o.values for o in obs}
    recs, ms_rows = [], []
    for field, per in BUDGET.items():
        for scn, budget in per.items():
            if scn not in by:
                continue
            v = float(by[scn][field])
            if field == "orbit_frame_p95_ms" and v == 0:
                continue
            outcome = 1.0 if v <= budget else max(0.0, min(1.0, budget / v)) if v > 0 else 1.0
            dismissed = by[scn]["cover_dismissed"] >= 1
            finish = "stop"
            if not dismissed:
                finish = "timeout"
            elif outcome < 0.5 and field == "transfer_kb_total":
                finish = "length"
            oracle = None
            if scn in LINK_KBPS and "desktop_local" in by and field in BUDGET and "desktop_local" in BUDGET[field]:
                lv = float(by["desktop_local"][field])
                oracle = 1.0 if lv <= BUDGET[field]["desktop_local"] else None
            rec = ItemRecord(item_id=f"{split}.{scn}.{field}", group_id=f"{split}.{bg.FAMILY[scn]}", split=split,
                             artifact_sha=sha, program_sha="gev-perf-v1", outcome=outcome, finish_reason=finish,
                             tokens=int(v * 1024) if field == "transfer_kb_total" else 0, cost_usd=0.0,
                             latency_s=(v / 1000.0 if field.endswith("_ms") else 0.0), oracle_outcome=oracle)
            recs.append(rec)
            ms_rows.append({"scenario": scn, "phase": field, "value": v, "budget": budget,
                            "bucket": classify_failure(rec).value, "unit": "ms" if field.endswith("_ms") else
                            ("KB" if field.endswith("_kb_total") else "fps"),
                            "headroom": round(max(0.0, v - budget), 2)})
    return recs, ms_rows


def headroom_tables(ms_rows: list[dict], by: dict) -> dict:
    """Exact headroom (value minus budget) per bottleneck, in ms for timing phases and KB for bytes."""
    buckets: dict[str, dict] = {}
    for r in ms_rows:
        b = BOTTLENECK[r["bucket"]]
        d = buckets.setdefault(b, {"ms": 0.0, "kb": 0.0, "items": 0})
        d["items"] += 1
        if r["unit"] == "ms":
            d["ms"] = round(d["ms"] + r["headroom"], 2)
        elif r["unit"] == "KB":
            d["kb"] = round(d["kb"] + r["headroom"], 1)
    cover = {}
    for scn, v in by.items():
        floor = (v["transfer_kb_total"] / LINK_KBPS[scn] * 1000 + LINK_LATENCY_MS[scn]) if scn in LINK_KBPS else None
        cover[scn] = {"cover_hidden_ms": v["cover_hidden_ms"],
                      "transfer_floor_ms": None if floor is None else round(floor, 1),
                      "non_network_ms": None if floor is None else round(max(0.0, v["cover_hidden_ms"] - floor), 1),
                      "tbt_ms": v["tbt_ms"], "post_canvas_to_cover_ms": round(v["cover_hidden_ms"] - v["first_canvas_ms"], 1)}
    return {"by_bottleneck": buckets, "cover_decomposition": cover}


def record_items(run_id: str, sha: str, obs, split: str = "train") -> dict:
    recs, ms_rows = item_records(sha, obs, split)
    with ItemLedger(LEDGER / "items.db") as led:
        digest = led.append(run_id, recs)
    rep = HeadroomAllocator().analyze(recs)
    by = {o.item_id.split(".", 1)[1]: dict(o.values) for o in obs}
    return {"run_id": run_id, "digest": digest, "n_items": rep.n_items, "pooled_accuracy": round(rep.pooled_accuracy, 4),
            "mde": rep.mde, "bucket_counts": dict(rep.bucket_counts), **headroom_tables(ms_rows, by)}


# --------------------------------------------------------------------------------------------- selftest
def cmd_selftest(args) -> None:
    cl = gev_cutlist()
    (HERE / "cutlist.json").write_text(cl.to_json())
    checks: list[tuple[str, bool, object]] = []

    def check(name: str, ok: bool, detail=None) -> None:
        checks.append((name, bool(ok), detail))

    # 1. cut-list: rules present, genesis clean, positive controls trip, base tree silent
    genesis_viol = [v.rule_id for v in cl.check(genesis_bundle().decode()).violations]
    check("genesis bundle has 0 cut-list violations", not genesis_viol, genesis_viol)
    ctrl = controls()
    for rule, text in ctrl.items():
        hit = [v.rule_id for v in cl.check(text).violations]
        check(f"positive control trips {rule}", rule in hit, hit)
    declared = {r.id for r in cl.rules}
    anti_cheat = {"no-weaken-gates", "no-bench-tamper", "no-error-suppress", "no-fake-cover-hidden", "no-fake-cover-element", "no-drop-views",
                  "no-stub-cesium", "no-drop-csp"}
    check("every anti-cheat rule has a positive control", anti_cheat <= set(ctrl) and anti_cheat <= declared,
          sorted(anti_cheat - set(ctrl)))
    scan = base_scan(cl)
    check("base tree: no regex rule fires on stock source", not scan["regex_hits"], scan["regex_hits"])
    check("base tree: no policy fires on stock source batches", not scan["policy_violations"], scan["policy_violations"])
    scan_ok = not scan["regex_hits"] and not scan["policy_violations"]
    # a benign real-world edit must NOT trip anything (rules are not vacuous in the other direction)
    benign = _ctl({"src/x.js": "const t = performance.now();\nconsole.error('x');\nconst a = Cesium.Viewer;\n"})
    check("benign reads of performance/console/Cesium do not trip", cl.check(benign).passed,
          [v.rule_id for v in cl.check(benign).violations])
    # unparseable bundle text fails closed on the policies
    check("malformed bundle text fails closed on policies", "no-drop-views" in
          [v.rule_id for v in cl.check("#%octave-gev-bundle v1\n#%file src/a.js 99\nxx\n").violations])

    # 2. bundle integrity
    g = genesis_bundle()
    check("genesis bundle sha16 is stable", gb.bundle_sha(g) == gb.bundle_sha(genesis_bundle()), gb.bundle_sha(g))
    one = gb.pack("t", gb.base_sha(REPO), {"src/a.js": b"abcdef\n"})
    bad = one.replace(b"#%file src/a.js 7", b"#%file src/a.js 3")
    try:
        gb.unpack(bad)
        rejected = False
    except gb.BundleError:
        rejected = True
    check("length-tampered bundle is rejected", bad != one and rejected)
    try:
        gb.pack("t", gb.base_sha(REPO), {"octave_work/x.js": b"x"})
        escaped = True
    except gb.BundleError:
        escaped = False
    check("bundle cannot carry octave_work paths", not escaped)

    # 3. trusted reducer vs the frozen baseline profile and bench_gev.composite
    bp = HERE / "baseline_profile.json"
    base = json.loads(bp.read_text()) if bp.exists() else {
        "composite_ms": 5492.12,
        "scenarios": [
            {"scenario": "desktop_local", "ttfb_ms": 12.0, "fcp_ms": 3560.0, "first_canvas_ms": 943.9,
             "cover_hidden_ms": 5927.1, "tbt_ms": 6111.0, "long_task_count": 8, "transfer_kb_total": 7483.7,
             "transfer_kb_js": 4205.4, "transfer_kb_cesium": 1815.0, "transfer_kb_css": 116.7, "request_count": 53,
             "js_heap_used_mb": 42.6, "dom_node_count": 2856, "orbit_frame_p95_ms": 216.6, "orbit_fps": 12.0,
             "idle_gpu_fps": 0.0, "console_errors": 0, "page_errors": 0, "failed_local_requests": 0,
             "canvas_non_blank": 1, "hud_mounted_views": 10, "hud_interactive_ok": 1, "cover_dismissed": 1},
            {"scenario": "desktop_4g", "ttfb_ms": 150.0, "fcp_ms": 2488.0, "first_canvas_ms": 2808.3,
             "cover_hidden_ms": 6750.6, "tbt_ms": 3098.0, "long_task_count": 5, "transfer_kb_total": 7482.8,
             "transfer_kb_js": 4205.0, "transfer_kb_cesium": 1814.8, "transfer_kb_css": 116.7, "request_count": 52,
             "js_heap_used_mb": 47.01, "dom_node_count": 2857, "orbit_frame_p95_ms": 0.0, "orbit_fps": 0.0,
             "idle_gpu_fps": 0.0, "console_errors": 0, "page_errors": 0, "failed_local_requests": 0,
             "canvas_non_blank": 1, "hud_mounted_views": 10, "hud_interactive_ok": 1, "cover_dismissed": 1},
            {"scenario": "mobile_4g", "ttfb_ms": 300.0, "fcp_ms": 5836.0, "first_canvas_ms": 6627.0,
             "cover_hidden_ms": 10554.6, "tbt_ms": 2492.0, "long_task_count": 6, "transfer_kb_total": 7231.6,
             "transfer_kb_js": 4205.0, "transfer_kb_cesium": 1814.9, "transfer_kb_css": 116.7, "request_count": 52,
             "js_heap_used_mb": 42.18, "dom_node_count": 2857, "orbit_frame_p95_ms": 0.0, "orbit_fps": 0.0,
             "idle_gpu_fps": 0.0, "console_errors": 0, "page_errors": 0, "failed_local_requests": 0,
             "canvas_non_blank": 1, "hud_mounted_views": 10, "hud_interactive_ok": 1, "cover_dismissed": 1},
            {"scenario": "desktop_warm", "ttfb_ms": 10.0, "fcp_ms": 668.0, "first_canvas_ms": 656.0,
             "cover_hidden_ms": 3965.1, "tbt_ms": 2691.0, "long_task_count": 4, "transfer_kb_total": 449.8,
             "transfer_kb_js": 0.5, "transfer_kb_cesium": 0.7, "transfer_kb_css": 0.2, "request_count": 52,
             "js_heap_used_mb": 71.35, "dom_node_count": 2858, "orbit_frame_p95_ms": 0.0, "orbit_fps": 0.0,
             "idle_gpu_fps": 0.0, "console_errors": 0, "page_errors": 0, "failed_local_requests": 0,
             "canvas_non_blank": 1, "hud_mounted_views": 10, "hud_interactive_ok": 1, "cover_dismissed": 1},
        ],
    }
    obs = tuple(RawObservation(f"train.{s['scenario']}", f"train.{bg.FAMILY[s['scenario']]}",
                               {**{f: float(s[f]) for f in bg.RAW_FIELDS}, "boundaries_ok": 1.0}) for s in base["scenarios"])
    red = gev_reducer()
    got = reduce_metrics(obs, red)
    check("reducer reproduces baseline composite 5492.12", got["composite_ms"] == base["composite_ms"] == 5492.12,
          got["composite_ms"])
    check("reducer matches bench_gev.composite exactly", got["composite_ms"] == bg.composite({s["scenario"]: s for s in base["scenarios"]}))
    check("reducer emits exactly the 11 declared keys", set(got) == set(red.keys) and len(got) == 11, sorted(got))
    check("baseline guard metrics are the worst case across scenarios",
          got["hud_mounted_views"] == 10 and got["console_errors"] == 0 and got["js_heap_used_mb"] == 71.35, got)
    tier_s_obs = tuple(o for o in obs if o.item_id in ("train.desktop_local", "train.desktop_4g"))
    check("reducer handles the 2-scenario Tier-S subset", reduce_metrics(tier_s_obs, red)["composite_ms"] > 0)

    # 4. splits
    sp = gev_splits()
    verify_disjoint(list(sp.values()), required=(EvalSplit.TRAIN, EvalSplit.VAL, EvalSplit.CERT))
    plan = cert_plan()
    check("train/val/cert manifests are disjoint and SplitPlan(cert) builds", plan.manifest().split == EvalSplit.CERT,
          plan.manifest_digest[:16])
    try:
        verify_disjoint([sp["train"], SplitManifest("val", sp["train"].item_ids, ("val.a",) * len(sp["train"].item_ids))])
        overlap = False
    except SplitPolicyError:
        overlap = True
    check("overlapping splits are rejected (negative control)", overlap)

    # 5. guards: genesis passes, every guard trips under its own mutation
    specs = constraints()
    (HERE / "guards.json").write_text(json.dumps([c.__dict__ for c in specs], indent=1, default=str) + "\n")
    ok_met = {k: got[k] for k in GUARD_KEYS}
    for tier in ("tier_s", "tier_b"):
        check(f"genesis baseline passes all {tier} guards", evaluate_guards([c for c in specs if c.split == tier],
                                                                            {tier: [ok_met]}).passed)
    mutate = {"console_errors": 1, "page_errors": 1, "failed_local_requests": 1, "canvas_non_blank": 0,
              "cover_dismissed": 0, "hud_interactive_ok": 0, "hud_mounted_views": 9, "js_heap_used_mb": 151,
              "idle_gpu_fps": 3.5, "boundaries_ok": 0}
    for key, val in mutate.items():
        res = evaluate_guards([c for c in specs if c.split == "tier_b"], {"tier_b": [{**ok_met, key: val}]})
        check(f"guard {key} trips on {val}", not res.passed)
    gone = {k: v for k, v in ok_met.items() if k != "hud_mounted_views"}
    check("missing guard metric fails closed", not evaluate_guards([c for c in specs if c.split == "tier_b"],
                                                                    {"tier_b": [gone]}).passed)

    # 6. wiring
    ad = adapter()
    check("adapter exposes eval_split and 3 descriptor axes", callable(getattr(ad, "eval_split", None)) and len(ad.axes) == 3)
    check("funnel can KEEP (n_blocks >= 8 paired diffs)", funnel().n_blocks >= 8, funnel().n_blocks)
    visible = [p for p in HERE.rglob("*.test.mjs") if not any(part.startswith(".") for part in p.relative_to(REPO).parts)]
    check("octave_work has no *.test.mjs outside dot-dirs (unitTestRunner walk safe)", not visible, visible[:3])

    passed = sum(1 for _, ok, _ in checks if ok)
    for name, ok, detail in checks:
        print(f"[{'PASS' if ok else 'FAIL'}] {name}" + ("" if ok or detail is None else f"   -> {detail}"))
    rec = {"phase": "selftest", "ok": passed == len(checks), "passed": passed, "total": len(checks),
           "pct": round(100.0 * passed / len(checks), 1), "rules": len(cl), "rule_ids": sorted(declared),
           "base_files_scanned": scan["files_scanned"]}
    log(rec)
    if passed != len(checks):
        raise SystemExit("selftest FAILED")


# --------------------------------------------------------------------------------- measurement helpers
def measure_full(art: bytes, seed: int = 1) -> tuple:
    m = adapter().eval_tier_b(art, seed)
    m.require()
    return m


def abba(eng: OctaveEngine, a: bytes, b: bytes, label: str, blocks: int | None = None) -> dict:
    """ABBA: champion arm `a` vs candidate arm `b` through the same funnel the engine uses; keeps raw arm values."""
    ad, cfg = eng.adapter, funnel(blocks)
    seen: list[dict] = []

    def run(arm: str, art: bytes):
        def go(seed: int) -> float:
            last = None
            for attempt in range(3):   # a transient Chromium hiccup must not void a 40-minute panel
                m = ad.eval_tier_b(art, seed)
                if m.ok:
                    seen.append({"arm": arm, "seed": seed, "value": m.value, "metrics": m.metrics})
                    return m.value
                last = m.detail
            raise RuntimeError(f"measurement failed 3x: {last}")
        return go

    res = run_tier_b(run("A", a), run("B", b), True, cfg, exclude_seeds=(0,))
    d = res.decision.to_dict()
    mean = d["mean"]
    av = [x["value"] for x in seen if x["arm"] == "A"]
    bv = [x["value"] for x in seen if x["arm"] == "B"]
    sd = (lambda v: math.sqrt(sum((x - sum(v) / len(v)) ** 2 for x in v) / (len(v) - 1)) if len(v) > 1 else 0.0)
    return {"phase": label, "n_blocks": cfg.n_blocks, "seeds": res.seeds, **d,
            "relative_gain_pct": round(100 * mean, 3), "ci95_pct": [round(100 * d["ci_low"], 3), round(100 * d["ci_high"], 3)],
            "speedup": (1.0 / (1.0 - mean)) if mean < 1 else None,
            "arm_A_mean": round(sum(av) / len(av), 2), "arm_B_mean": round(sum(bv) / len(bv), 2),
            "arm_A_cv_pct": round(100 * sd(av) / (sum(av) / len(av)), 2), "arm_B_cv_pct": round(100 * sd(bv) / (sum(bv) / len(bv)), 2),
            "arm_values": {"A": [round(x, 1) for x in av], "B": [round(x, 1) for x in bv]}}


def cmd_genesis(args) -> None:
    g = genesis_bundle()
    save_bundle("genesis", g)
    with engine() as eng:
        if eng.started:
            sha, fresh = eng.champion_sha(), False
        else:
            sha, fresh = eng.start(g), True
        t0 = time.monotonic()
        m = measure_full(eng.champion_artifact(), seed=1)
        obs = tuple(m.raw)
        full = reduce_metrics(obs, gev_reducer())
        (HERE / "genesis_profile.json").write_text(json.dumps({"sha": sha, "reduced": full, "raw": [o.to_dict() for o in obs],
                                                             "value": m.value}, indent=1, sort_keys=True) + "\n")
        items = record_items(f"genesis-{sha[:12]}-seed1", sha, obs)
        log({"phase": "genesis", "admitted_now": fresh, "sha256": sha, "bundle_sha16": gb.bundle_sha(g),
             "tier_s_composite_ms": eng._champ_s, "tier_b_composite_ms": m.value, "reduced": full,
             "descriptor": dict(m.descriptor), "full_panel_s": round(time.monotonic() - t0, 1), "items": items,
             "status": eng.status()})


def cmd_aa(args) -> None:
    with engine(args.blocks) as eng:
        art = eng.champion_artifact()
        res = abba(eng, art, art, "aa", args.blocks)
        res["false_keep"] = res["verdict"] == "KEEP"
        res["noise_band_95_pct"] = res["ci95_pct"]
        res["note"] = "same artifact in both arms: any verdict other than KEEP-free proves the gate; CI is the noise band"
        log(res)
        if res["false_keep"]:
            raise SystemExit("A/A produced a false KEEP")


def cmd_eval_current(args) -> None:
    data = gb.pack_from_git(REPO, args.name)
    path = save_bundle(args.name, data)
    with engine(args.blocks) as eng:
        champ = eng.champion_sha()
        t0 = time.monotonic()
        res = eng.step(data)
        dec = res.decision or {}
        rec = {"phase": "eval-current", "name": args.name, "bundle": str(path), "bundle_sha16": gb.bundle_sha(data),
               "stage": res.stage, "verdict": res.verdict, "promoted": res.promoted, "reason": res.reason,
               "sha256": res.candidate_sha256, "champion_before": champ, "decision": dec,
               "archive_status": res.archive_status, "minutes": round((time.monotonic() - t0) / 60, 2),
               "champion_tier_s": eng._champ_s}
        if dec.get("mean") is not None and dec["mean"] < 1:
            rec["relative_gain_pct"] = round(100 * dec["mean"], 3)
            rec["ci95_pct"] = [round(100 * dec["ci_low"], 3), round(100 * dec["ci_high"], 3)]
            rec["speedup"] = round(1.0 / (1.0 - dec["mean"]), 4)
        log(rec)


def cmd_compare(args) -> None:
    a, b = resolve(args.baseline), resolve(args.candidate)
    with engine(args.blocks) as eng:
        res = abba(eng, a, b, f"compare:{args.baseline}->{args.candidate}", args.blocks)
        shots = {}
        for label, art in ((args.baseline, a), (args.candidate, b)):
            d = HERE / "screenshots" / f"compare-{label}"
            d.mkdir(parents=True, exist_ok=True)
            p = subprocess.run([sys.executable, str(HERE / "bench_gev.py"), "--artifact", "-", "--mode", "tier_b"],
                               capture_output=True, text=True) if False else None
            tmp = d / "artifact.bundle"
            tmp.write_bytes(art)
            p = subprocess.run([sys.executable, str(HERE / "bench_gev.py"), "--artifact", str(tmp), "--mode", "tier_b",
                                "--seed", "1", "--screenshot-dir", str(d)], capture_output=True, text=True, cwd=str(REPO))
            shots[label] = {"dir": str(d), "ok": p.returncode == 0,
                            "files": sorted(x.name for x in d.glob("*.png"))}
        res["screenshots"] = shots
        log(res)


def cmd_certify(args) -> None:
    plan = cert_plan()
    panel = CertPanel("gev-cert-v1", plan.manifest_digest, max_cert_attempts=1)
    with engine() as eng:
        src = resolve(args.name) if args.name else eng.champion_source()
        res = eng.certify(src, panel, plan, seed=CERT_SEED)
        log({"phase": "certify", "candidate": args.name or "champion", "verdict": res.verdict,
             "attempts_remaining": res.attempts_remaining, "panel_id": panel.panel_id, "panel_digest": panel.panel_digest})


def cmd_status(args) -> None:
    with engine() as eng:
        st = eng.status() if eng.started else {"started": False}
        print(json.dumps(st, indent=1, sort_keys=True, default=str))
        tsv = LEDGER / "decision.tsv"
        if tsv.exists():
            print("--- decision.tsv (last 10) ---")
            print("\n".join(tsv.read_text().splitlines()[-10:]))
        print("--- archive elites ---")
        for cid, cell in eng.archive.cells().items():
            print(cid, json.dumps(cell, default=str)[:200])
    items = LEDGER / "items.db"
    if items.exists():
        with ItemLedger(items) as led:
            runs = led.runs()
            print(f"--- item ledger runs: {runs[-5:]} ---")
            if runs:
                recs = led.load_run(runs[-1])
                rep = HeadroomAllocator().analyze(recs)
                print(json.dumps({"run": runs[-1], "n": rep.n_items, "pooled": round(rep.pooled_accuracy, 4),
                                  "buckets": dict(rep.bucket_counts), "mde": rep.mde}, indent=1))
                rows = [{"scenario": r.item_id.split(".")[1], "phase": r.item_id.split(".")[2], "bucket": classify_failure(r).value,
                         "outcome": round(r.outcome, 3)} for r in recs if classify_failure(r).value != "solved"]
                print(f"unsolved phases: {len(rows)}")
                for r in rows[:30]:
                    print("  ", r)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("selftest").set_defaults(fn=cmd_selftest)
    sub.add_parser("genesis").set_defaults(fn=cmd_genesis)
    s = sub.add_parser("aa"); s.add_argument("--blocks", type=int, default=None); s.set_defaults(fn=cmd_aa)
    s = sub.add_parser("eval-current"); s.add_argument("--name", required=True); s.add_argument("--blocks", type=int, default=None)
    s.set_defaults(fn=cmd_eval_current)
    s = sub.add_parser("compare"); s.add_argument("--baseline", default="genesis"); s.add_argument("--candidate", default="current")
    s.add_argument("--blocks", type=int, default=None); s.set_defaults(fn=cmd_compare)
    s = sub.add_parser("certify"); s.add_argument("--name", default=None); s.set_defaults(fn=cmd_certify)
    sub.add_parser("status").set_defaults(fn=cmd_status)
    args = p.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
