#!/usr/bin/env python3
"""Fail-closed verifier for a WORKLOAD=jev TPU run (same CLI as verify_stage0_receipts.py).

Exit 0 only when:
  1. DONE.json exit_code == 0 and run_id matches;
  2. devices.json proves a TPU backend with the expected chip count and run_id;
  3. jev_train_receipt.json ran on that backend/count, has >= 2 seeds (A/A),
     and every params_seed*.npz on disk matches its recorded sha256.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path


def _load(p: Path, errors: list[str]) -> dict | None:
    try:
        return json.loads(p.read_text())
    except Exception as e:  # noqa: BLE001 - any unreadable receipt fails closed
        errors.append(f"{p.name}: {e}")
        return None


def verify(results: Path, expected_chips: int | None, run_id: str | None, require_tpu: bool) -> list[str]:
    errors: list[str] = []
    done = _load(results / "DONE.json", errors)
    if done is not None:
        if done.get("exit_code") != 0:
            errors.append(f"DONE.json exit_code={done.get('exit_code')!r} failed_phase={done.get('failed_phase')!r}")
        if run_id and done.get("run_id") != run_id:
            errors.append(f"DONE.json run_id={done.get('run_id')!r} != {run_id!r}")
    dev = _load(results / "devices.json", errors)
    count = None
    if dev is not None:
        count = dev.get("count")
        if expected_chips is not None and count != expected_chips:
            errors.append(f"devices.json count={count!r} != expected {expected_chips}")
        if require_tpu and (str(dev.get("backend")).lower() != "tpu" or "tpu" not in str(dev.get("device_kind", "")).lower()):
            errors.append(f"devices.json not a TPU: backend={dev.get('backend')!r} kind={dev.get('device_kind')!r}")
        if run_id and dev.get("run_id") != run_id:
            errors.append(f"devices.json run_id={dev.get('run_id')!r} != {run_id!r}")
    rec = _load(results / "jev_train_receipt.json", errors)
    if rec is not None:
        d = rec.get("device", {})
        if require_tpu and str(d.get("backend")).lower() != "tpu":
            errors.append(f"jev_train_receipt backend={d.get('backend')!r}")
        if count is not None and d.get("device_count") != count:
            errors.append(f"jev_train_receipt device_count={d.get('device_count')!r} != devices.json {count}")
        runs = rec.get("runs", {})
        if len(runs) < 2:
            errors.append(f"jev_train_receipt has {len(runs)} seed run(s); A/A needs >= 2")
        for seed, r in runs.items():
            p = results / f"params_seed{seed}.npz"
            if not p.exists():
                errors.append(f"missing {p.name}")
            elif hashlib.sha256(p.read_bytes()).hexdigest() != r.get("params_sha256"):
                errors.append(f"{p.name} sha256 does not match receipt")
            if not (0 < int(r.get("param_count", 0)) < 150_000_000):
                errors.append(f"seed {seed} param_count={r.get('param_count')!r} not in (0, 150M)")
    return errors


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--results-dir", type=Path, required=True)
    ap.add_argument("--expected-chips", type=int, default=None)
    ap.add_argument("--expected-run-id", default=None)
    ap.add_argument("--require-tpu", action="store_true")
    a = ap.parse_args(argv)
    errors = verify(a.results_dir, a.expected_chips, a.expected_run_id, a.require_tpu)
    for e in errors:
        print(f"FAIL: {e}", file=sys.stderr)
    print("OK" if not errors else f"{len(errors)} problem(s)")
    return 0 if not errors else 1


if __name__ == "__main__":
    raise SystemExit(main())
