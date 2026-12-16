#!/usr/bin/env python3
"""Fail-closed verifier for Stage-0 Cloud TPU receipts.

Requires ALL of:
  1. DONE.json with exit_code == 0 (and matching run_id if provided).
  2. Fresh devices.json proving TPU backend, expected chip count, non-empty TPU device_kind,
     and matching run_id if provided.
  3. hum15_receipt.json proving TPU device execution, total_violations == 0,
     aa_identical_all == True (and every theater aa_identical == True), plus SHA-256 match
     for relief_policy_v1.json and valid claim_bundle.v1.json.
  4. usaciv_lod_receipt.json proving TPU device execution, civ.parity.pass == True,
     lod.parity.pass == True, plus SHA-256 matches for usaciv_pareto_v1.json and
     lodPrefetchPolicy.js and valid claim_bundle_usaciv_lod.v1.json.
  5. Stage-1 regime gate: lod.holdout.regime_gate.pass == True, i.e. the optimised LOD policy's held-out
     objective is no worse than baseline in every camera regime (orbit, zoom_dive, pan_sweep, fly_to).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path
from typing import Any


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _load_json(path: Path, errors: list[str], label: str) -> dict[str, Any] | None:
    if not path.is_file():
        errors.append(f"missing {label}: {path.name}")
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        errors.append(f"invalid JSON in {label} ({path.name}): {exc}")
        return None
    if not isinstance(data, dict):
        errors.append(f"{label} ({path.name}) is not a JSON object")
        return None
    return data


def _verify_artifact(results_dir: Path, entry: Any, errors: list[str], label: str) -> bool:
    if not isinstance(entry, dict):
        errors.append(f"{label}: missing artifact metadata object")
        return False
    raw_path = entry.get("path")
    expected_sha = entry.get("sha256")
    if not raw_path or not expected_sha:
        errors.append(f"{label}: artifact entry missing path or sha256")
        return False
    art_name = Path(str(raw_path)).name
    art_path = results_dir / art_name
    if not art_path.is_file():
        errors.append(f"{label}: missing artifact file {art_name}")
        return False
    got_sha = sha256_file(art_path)
    if got_sha != expected_sha:
        errors.append(f"{label}: sha256 mismatch for {art_name} (got {got_sha}, expected {expected_sha})")
        return False
    return True


def verify_stage0_results(
    results_dir: Path,
    *,
    expected_chips: int | None = None,
    expected_run_id: str | None = None,
    require_tpu: bool = True,
) -> dict[str, Any]:
    errors: list[str] = []
    checks: dict[str, bool] = {
        "done_exit_zero": False,
        "fresh_device_proof": False,
        "hum15_receipt": False,
        "hum15_zero_violations": False,
        "hum15_aa_identity": False,
        "usaciv_lod_receipt": False,
        "civ_parity": False,
        "lod_parity": False,
        "lod_regime_gate": False,
        "artifacts_sha256": False,
    }

    # 1. DONE.json
    done = _load_json(results_dir / "DONE.json", errors, "DONE.json")
    if done is not None:
        done_ok = done.get("exit_code") == 0
        if not done_ok:
            errors.append(f"DONE.json exit_code={done.get('exit_code')!r} (failed_phase={done.get('failed_phase')!r})")
        if expected_run_id and done.get("run_id") != expected_run_id:
            done_ok = False
            errors.append(f"DONE.json run_id={done.get('run_id')!r} != expected {expected_run_id!r}")
        checks["done_exit_zero"] = done_ok

    # 2. Fresh devices.json
    devices = _load_json(results_dir / "devices.json", errors, "devices.json")
    dev_count: int | None = None
    if devices is not None:
        dev_ok = True
        backend = str(devices.get("backend", "")).lower()
        count = devices.get("count")
        kind = str(devices.get("device_kind", "")).strip()
        dev_list = devices.get("devices")
        if not isinstance(count, int) or count < 1:
            dev_ok = False
            errors.append(f"devices.json invalid count={count!r}")
        else:
            dev_count = count
        if expected_chips is not None and count != expected_chips:
            dev_ok = False
            errors.append(f"devices.json count={count!r} != expected_chips={expected_chips}")
        if not isinstance(dev_list, list) or (dev_count is not None and len(dev_list) != dev_count):
            dev_ok = False
            errors.append(f"devices.json devices list length mismatch (count={count!r})")
        if not kind:
            dev_ok = False
            errors.append("devices.json missing device_kind")
        if require_tpu:
            if backend != "tpu":
                dev_ok = False
                errors.append(f"devices.json backend={backend!r} != 'tpu'")
            if "tpu" not in kind.lower():
                dev_ok = False
                errors.append(f"devices.json device_kind={kind!r} does not identify a TPU")
        if expected_run_id and devices.get("run_id") != expected_run_id:
            dev_ok = False
            errors.append(f"devices.json run_id={devices.get('run_id')!r} != expected {expected_run_id!r}")
        checks["fresh_device_proof"] = dev_ok

    artifacts_ok = True

    # 3. HUM-15 receipt
    hum15 = _load_json(results_dir / "hum15_receipt.json", errors, "hum15_receipt.json")
    if hum15 is not None:
        h_ok = True
        if hum15.get("schema") != "gev.tpu.hum15.receipt.v1":
            h_ok = False
            errors.append(f"hum15_receipt.json unexpected schema={hum15.get('schema')!r}")
        h_dev = hum15.get("device") if isinstance(hum15.get("device"), dict) else {}
        if require_tpu and str(h_dev.get("backend", "")).lower() != "tpu":
            h_ok = False
            errors.append(f"hum15_receipt.json device.backend={h_dev.get('backend')!r} != 'tpu'")
        if dev_count is not None and h_dev.get("device_count") != dev_count:
            h_ok = False
            errors.append(f"hum15_receipt.json device_count={h_dev.get('device_count')!r} != devices.json count={dev_count}")
        checks["hum15_receipt"] = h_ok

        # Zero violations
        total_v = hum15.get("total_violations")
        theaters = hum15.get("theaters") if isinstance(hum15.get("theaters"), dict) else {}
        v_ok = isinstance(total_v, int) and not isinstance(total_v, bool) and total_v == 0 and len(theaters) >= 1
        if not v_ok:
            errors.append(f"hum15_receipt.json total_violations={total_v!r} (theaters={len(theaters)})")
        for tname, tdata in theaters.items():
            summ = (tdata or {}).get("summary") if isinstance(tdata, dict) else {}
            if not isinstance(summ, dict) or not summ:
                v_ok = False
                errors.append(f"hum15_receipt.json theater {tname!r} missing summary")
                continue
            for arm_name, arm_stats in summ.items():
                av = (arm_stats or {}).get("violations") if isinstance(arm_stats, dict) else None
                if av != 0:
                    v_ok = False
                    errors.append(f"hum15_receipt.json theater {tname!r} arm {arm_name!r} violations={av!r}")
        checks["hum15_zero_violations"] = v_ok

        # A/A identity
        aa_all = hum15.get("aa_identical_all") is True
        aa_theaters = bool(theaters) and all(
            isinstance(td, dict) and td.get("aa_identical") is True for td in theaters.values()
        )
        checks["hum15_aa_identity"] = aa_all and aa_theaters
        if not checks["hum15_aa_identity"]:
            errors.append(f"hum15_receipt.json A/A identity failed (aa_identical_all={hum15.get('aa_identical_all')!r})")

        if not _verify_artifact(results_dir, hum15.get("artifact"), errors, "hum15.artifact"):
            artifacts_ok = False
        if _load_json(results_dir / "claim_bundle.v1.json", errors, "claim_bundle.v1.json") is None:
            artifacts_ok = False
    else:
        artifacts_ok = False

    # 4. USACiv + LOD receipt
    usaciv = _load_json(results_dir / "usaciv_lod_receipt.json", errors, "usaciv_lod_receipt.json")
    if usaciv is not None:
        u_ok = True
        if usaciv.get("schema") != "gev.tpu.usaciv_lod.receipt.v1":
            u_ok = False
            errors.append(f"usaciv_lod_receipt.json unexpected schema={usaciv.get('schema')!r}")
        u_dev = usaciv.get("device") if isinstance(usaciv.get("device"), dict) else {}
        if require_tpu and str(u_dev.get("backend", "")).lower() != "tpu":
            u_ok = False
            errors.append(f"usaciv_lod_receipt.json device.backend={u_dev.get('backend')!r} != 'tpu'")
        if dev_count is not None and u_dev.get("device_count") != dev_count:
            u_ok = False
            errors.append(f"usaciv_lod_receipt.json device_count={u_dev.get('device_count')!r} != devices.json count={dev_count}")
        checks["usaciv_lod_receipt"] = u_ok

        civ_parity = ((usaciv.get("civ") or {}).get("parity") or {}).get("pass") is True
        lod_parity = ((usaciv.get("lod") or {}).get("parity") or {}).get("pass") is True
        checks["civ_parity"] = civ_parity
        checks["lod_parity"] = lod_parity
        if not civ_parity:
            errors.append("usaciv_lod_receipt.json civ.parity.pass is not True")
        if not lod_parity:
            errors.append("usaciv_lod_receipt.json lod.parity.pass is not True")
        gate = ((usaciv.get("lod") or {}).get("holdout") or {}).get("regime_gate") or {}
        regimes = gate.get("regimes") if isinstance(gate.get("regimes"), dict) else {}
        need = {"orbit", "zoom_dive", "pan_sweep", "fly_to"}
        gate_ok = (gate.get("pass") is True and need <= set(regimes)
                   and all(isinstance(r, dict) and r.get("pass") is True for r in regimes.values()))
        checks["lod_regime_gate"] = gate_ok
        if not gate_ok:
            bad = sorted(k for k, r in regimes.items() if not (isinstance(r, dict) and r.get("pass") is True))
            errors.append(f"usaciv_lod_receipt.json lod.holdout.regime_gate failed (regimes not passing: {bad or 'missing'})")

        art_list = usaciv.get("artifacts")
        if not isinstance(art_list, list) or len(art_list) < 2:
            artifacts_ok = False
            errors.append("usaciv_lod_receipt.json missing artifacts list (expected >=2)")
        else:
            for idx, entry in enumerate(art_list):
                if not _verify_artifact(results_dir, entry, errors, f"usaciv_lod.artifacts[{idx}]"):
                    artifacts_ok = False
        if _load_json(results_dir / "claim_bundle_usaciv_lod.v1.json", errors, "claim_bundle_usaciv_lod.v1.json") is None:
            artifacts_ok = False
    else:
        artifacts_ok = False

    checks["artifacts_sha256"] = artifacts_ok
    ok = all(checks.values()) and not errors
    return {"ok": ok, "checks": checks, "errors": errors}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Fail-closed Stage-0 TPU receipt verifier.")
    ap.add_argument("--results-dir", required=True, help="Directory containing downloaded Stage-0 TPU outputs.")
    ap.add_argument("--expected-chips", type=int, default=None, help="Expected TPU chip count.")
    ap.add_argument("--expected-run-id", default=None, help="Expected run_id matching DONE.json and devices.json.")
    ap.add_argument("--require-tpu", action="store_true", default=True, help="Require TPU backend (default).")
    ap.add_argument("--allow-non-tpu", action="store_true", help="Allow CPU backend (for local dry tests only).")
    args = ap.parse_args(argv)

    res = verify_stage0_results(
        Path(args.results_dir),
        expected_chips=args.expected_chips,
        expected_run_id=args.expected_run_id,
        require_tpu=not args.allow_non_tpu,
    )
    print(json.dumps(res, indent=2, sort_keys=True))
    return 0 if res["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
