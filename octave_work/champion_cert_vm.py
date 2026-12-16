#!/usr/bin/env python3
"""VM-side executor for the gev-champion-stack-v1 certification (runs on a Spot L4).

Three trees sit side by side under --trees, each with a prebuilt keyless `dist/` and a
bench-key `dist_photoreal/`:

  gen    upstream-main-20261215-f2a2438e (genesis)
  base   bab2cc08e (feat/octave-gcp-tpu-factory)
  champ  the champion stack

The frozen bench scripts are always the champion's copies, so every arm is measured by
identical instruments. Jobs:

  gev    --blocks A-B    one block = G C B B C G (each pair is ABBA-nested), bench_gev.mjs
                         against each tree, all four scenarios per run.
  photo  --pair gc|bc|aa --blocks A-B   bench_photoreal.mjs --scenario 8k --reduced-motion,
                         one ABBA block per call. gc = gen vs champ, bc = base vs champ,
                         aa = champ vs champ (A/A calibration). Block ids are the global
                         ones, so jobs on several VMs merge into one 8-block design.
  smoke                  champion_smoke.mjs against the champion dist/.

Every finished run is written to --out immediately and, with --sync, copied to GCS so a
preempted VM loses at most one run.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

GEV_ORDER = ("gen", "champ", "base", "base", "champ", "gen")
SCENARIOS = "desktop_local,desktop_4g,mobile_4g,desktop_warm"
PAIRS = {"gc": ("gen", "champ"), "bc": ("base", "champ"), "aa": ("champ", "champ")}


def blocks(spec: str) -> list[int]:
    lo, _, hi = spec.partition("-")
    return list(range(int(lo), int(hi or lo) + 1))


def sync(out: Path, dest: str | None) -> None:
    if dest:
        subprocess.run(["gcloud", "storage", "rsync", "-r", str(out), dest], check=False,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def run_json(cmd: list[str], cwd: Path, env: dict, timeout: int) -> tuple[dict | None, str]:
    """Run a bench command and parse the last stdout line as JSON."""
    started = time.time()
    try:
        proc = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        return None, f"timeout after {timeout}s: {(exc.stderr or '')[-400:]}"
    lines = [ln for ln in proc.stdout.splitlines() if ln.strip()]
    if proc.returncode != 0 or not lines:
        return None, f"rc={proc.returncode} {proc.stderr[-600:]}"
    try:
        data = json.loads(lines[-1])
    except json.JSONDecodeError as exc:
        return None, f"bad json: {exc}"
    data["_wall_s"] = round(time.time() - started, 1)
    data["_stderr_tail"] = proc.stderr[-300:]
    return data, ""


def job_gev(args, env) -> int:
    champ = args.trees / "champ"
    bad = 0
    for block in blocks(args.blocks):
        for pos, arm in enumerate(GEV_ORDER):
            target = args.out / "gev" / f"b{block}_p{pos}_{arm}.json"
            if target.exists():
                continue
            cmd = ["node", "octave_work/bench_gev.mjs", "--repo-root", str(args.trees / arm),
                   "--seed", str(20261216 + block), "--scenarios", SCENARIOS]
            data, err = None, ""
            for attempt in range(2):
                data, err = run_json(cmd, champ, env, timeout=900)
                if data and data.get("ok"):
                    break
                print(f"[gev] block {block} pos {pos} {arm} attempt {attempt} failed: {err}", flush=True)
            record = {"block": block, "pos": pos, "arm": arm, "result": data, "error": None if data else err}
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(json.dumps(record))
            bad += 0 if data and data.get("ok") else 1
            print(f"[gev] block {block} pos {pos} {arm} composite={data and data.get('composite_ms')}", flush=True)
            sync(args.out, args.sync)
    return 1 if bad else 0


def run_clean(row: dict) -> bool:
    """A photoreal run counts only when it rendered on the NVIDIA GPU with no page/GL errors."""
    renderer = str(row.get("gl_renderer") or "").lower()
    return (not row.get("errors") and not row.get("page_errors")
            and "nvidia" in renderer and not any(w in renderer for w in ("swiftshader", "llvmpipe")))


def job_photo(args, env) -> int:
    champ = args.trees / "champ"
    control, candidate = PAIRS[args.pair]
    bad = 0
    for block in blocks(args.blocks):
        target = args.out / "photo" / f"{args.pair}_b{block}.json"
        if target.exists():
            continue
        cmd = ["node", "octave_work/bench_photoreal.mjs", "--label", f"{args.pair}-b{block}",
               "--dist", str(args.trees / control / "dist_photoreal"),
               "--compare-dist", str(args.trees / candidate / "dist_photoreal"),
               "--repo-root", str(champ), "--scenario", "8k", "--reduced-motion", "--runs", "1"]
        data, err = None, ""
        for attempt in range(3):
            data, err = run_json(cmd, champ, env, timeout=1500)
            if data and len(data.get("runs", [])) == 4:
                dirty = [i for i, row in enumerate(data["runs"]) if not run_clean(row)]
                if not dirty:
                    break
                # A cold GPU can lose the first page's context or fail a shader compile;
                # that is an instrument failure, not a measurement. Re-run the whole block
                # (same ABBA order, same fixture) rather than keep or drop single runs.
                err = f"dirty runs {dirty}: " + "; ".join(
                    f"{data['runs'][i].get('arm')}:{str(data['runs'][i].get('errors'))[:120]}" for i in dirty[:2])
            print(f"[photo] {args.pair} block {block} attempt {attempt} failed: {err}", flush=True)
            data = None
        if data:
            for row in data["runs"]:
                row["block"] = block  # keep the global block id
        record = {"pair": args.pair, "block": block, "control": control, "candidate": candidate,
                  "result": data, "error": None if data else err}
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(record))
        bad += 0 if data else 1
        first = data["runs"][0] if data else {}
        print(f"[photo] {args.pair} block {block} first_tile={first.get('first_tile_ms')} settled={first.get('settled_ms')}", flush=True)
        sync(args.out, args.sync)
    return 1 if bad else 0


def job_smoke(args, env) -> int:
    """champion_smoke.mjs `--repeat` times against `--arm` (the champion's script, any tree)."""
    champ = args.trees / "champ"
    rc = 0
    for i in range(args.repeat):
        out = args.out / "smoke" / f"{args.tag}_{args.arm}_{i}.json"
        out.parent.mkdir(parents=True, exist_ok=True)
        proc = subprocess.run(["node", "octave_work/champion_smoke.mjs", "--repo-root", str(args.trees / args.arm),
                               "--out", str(out)], cwd=champ, env=env, capture_output=True, text=True, timeout=900)
        print(f"[smoke] {args.arm} #{i} rc={proc.returncode} {proc.stderr[-200:]}", flush=True)
        rc = rc or proc.returncode
        sync(args.out, args.sync)
    return rc


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("job", choices=("gev", "photo", "smoke"))
    ap.add_argument("--trees", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--blocks", default="0-0")
    ap.add_argument("--pair", choices=tuple(PAIRS), default="gc")
    ap.add_argument("--tag", default="vm")
    ap.add_argument("--arm", choices=("gen", "base", "champ"), default="champ", help="smoke: tree to serve")
    ap.add_argument("--repeat", type=int, default=1, help="smoke: repetitions")
    ap.add_argument("--sync", help="GCS prefix to rsync --out into after each run")
    args = ap.parse_args()
    env = dict(os.environ)
    env.setdefault("GEV_BENCH_NO_SANDBOX", "1")
    return {"gev": job_gev, "photo": job_photo, "smoke": job_smoke}[args.job](args, env)


if __name__ == "__main__":
    sys.exit(main())
