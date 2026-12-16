#!/usr/bin/env python3
"""Fail-closed GCP/TPU budget watchdog and launch validator for GEV Octave-X.

Safety invariants (NEVER bypassed):
- Only resources matching ^gev-opt-[a-z0-9][a-z0-9-]{0,54}$ may EVER be touched.
- Explicit deny-list refuses all protected sprint/production prefixes (ripple, bend-,
  bo-worker-, tgoct-, hobbylm-, fes-jepa-, jepa-, inkling-, pw-wave9-, tmf-, cua-,
  octave-field-, voltron-rd-bloch-, ephemeral-fabric-, creature-).
- Refuses GPUs in us-south1 / us-east5 (AB-04) and TPUs in europe-west4 / us-east5 (AB-03).
- Enforces Stage-0 ($80), Stage-1 hard kill ($460 of $500), and UTC cutoff 2026-12-20T22:00:00Z.
- Stdlib only (Python 3.11+).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable

HERE = Path(__file__).resolve().parent
DEFAULT_SPEND_LEDGER = HERE / "spend_ledger.jsonl"
DEFAULT_PROJECT = "kraj-gpu-credits"

ALLOWED_NAME_RE = re.compile(r"^gev-opt-[a-z0-9][a-z0-9-]{0,54}$")
REQUIRED_LABELS = {"sprint": "gev-opt", "owner": "kvnloo", "budget-cap": "500"}

PROTECTED_PREFIXES: tuple[str, ...] = (
    "ripple",
    "bend-",
    "bo-worker-",
    "tgoct-",
    "hobbylm-",
    "fes-jepa-",
    "jepa-",
    "inkling-",
    "pw-wave9-",
    "tmf-",
    "cua-",
    "octave-field-",
    "voltron-rd-bloch-",
    "ephemeral-fabric-",
    "creature-",
)

BANNED_GPU_REGIONS: frozenset[str] = frozenset({"us-south1", "us-east5"})
BANNED_TPU_REGIONS: frozenset[str] = frozenset({"europe-west4", "us-east5"})
BANNED_TPU_SKU_REGIONS: dict[tuple[str, str], str] = {
    ("v5litepod", "us-south1"): (
        "2.20x more expensive than us-central1 ($0.831151 vs $0.377295/chip-hr, SKU 8382-A5B0-C94F); "
        "prefer queued us-south1 v6e or us-central1 v5e"
    ),
    ("v5litepod", "us-east1"): "us-east1-d has no v5e hardware; use us-central1-a or us-west1-c",
}

APPROVED_TPU_POLL_ZONES: tuple[str, ...] = ("us-south1-a", "us-central1-a", "us-east1-d")

STAGE0_CAP_USD = 80.0
HARD_KILL_USD = 460.0
TOTAL_BUDGET_USD = 500.0
HARD_CUTOFF_UTC = "2026-12-20T22:00:00Z"
MAX_SPOT_DURATION_S = 3600
ABSOLUTE_MAX_DURATION_S = 14400

# Live Cloud Billing Catalog API verified Spot SKU rates (proof class a, 2026-12-16):
# Source: https://cloudbilling.googleapis.com/v1/services/6F81-5844-456A/skus
# - g2-standard-8 (Americas: us-east1, us-central1, us-west1):
#     1x Nvidia L4 Spot ($0.3352/hr) + 8x G2 Core Spot ($0.01495/hr) + 32x G2 RAM Spot ($0.001751/GiB-hr)
#     = $0.510832/hr (+ ~$0.014/hr 100GB pd-balanced boot disk => $0.525/hr conservative)
# - c2d-standard-32 (Dallas: us-south1):
#     32x C2D Core Spot ($0.00345/hr) + 128x C2D RAM Spot ($0.000462/GiB-hr)
#     = $0.169536/hr (+ ~$0.014/hr 100GB pd-balanced => $0.184/hr conservative)
# - c2d-standard-32 (Americas: us-east1, us-central1, us-west1):
#     32x C2D Core Spot ($0.01344/hr) + 128x C2D RAM Spot ($0.0018/GiB-hr)
#     = $0.660480/hr (+ ~$0.014/hr 100GB pd-balanced => $0.675/hr conservative)
# - TPU Spot rates (Cloud Billing Catalog 6F81-5844-456A effective 2026-12-15T08:00:00Z, proof class a):
#     v5litepod Spot (us-central1, us-west1, SKU A9FF-6143-F24B): $0.377295/chip-hr (v5litepod-4 = $1.509180/hr)
#     v5litepod Spot (us-south1, SKU 8382-A5B0-C94F, 2.20x TRAP): $0.831151/chip-hr (v5litepod-4 = $3.324604/hr)
#     v6e Spot (us-south1, SKU 6A77-B7ED-18AD):                   $0.459758/chip-hr (v6e-4 = $1.839032/hr)
#     v6e Spot (us-central1, us-east1, us-west1, 9A7C-D787-1EFD): $0.604165/chip-hr (v6e-4 = $2.416660/hr)
SKU_SPOT_RATES_USD_HR: dict[tuple[str, str], dict[str, Any]] = {
    ("g2-standard-8", "us-east1"): {"compute_usd_hr": 0.510832, "all_in_usd_hr": 0.525, "proof_class": "a"},
    ("g2-standard-8", "us-central1"): {"compute_usd_hr": 0.510832, "all_in_usd_hr": 0.525, "proof_class": "a"},
    ("g2-standard-8", "us-west1"): {"compute_usd_hr": 0.510832, "all_in_usd_hr": 0.525, "proof_class": "a"},
    ("g2-standard-8", "us-west4"): {"compute_usd_hr": 0.561915, "all_in_usd_hr": 0.580, "proof_class": "b"},
    ("g2-standard-8", "europe-west4"): {"compute_usd_hr": 0.561915, "all_in_usd_hr": 0.580, "proof_class": "b"},
    ("c2d-standard-32", "us-south1"): {"compute_usd_hr": 0.169536, "all_in_usd_hr": 0.184, "proof_class": "a"},
    ("c2d-standard-32", "us-east1"): {"compute_usd_hr": 0.660480, "all_in_usd_hr": 0.675, "proof_class": "a"},
    ("c2d-standard-32", "us-central1"): {"compute_usd_hr": 0.660480, "all_in_usd_hr": 0.675, "proof_class": "a"},
    ("c2d-standard-32", "us-west1"): {"compute_usd_hr": 0.660480, "all_in_usd_hr": 0.675, "proof_class": "a"},
    ("v5litepod-1", "us-central1"): {"compute_usd_hr": 0.377295, "all_in_usd_hr": 0.377295, "proof_class": "a"},
    ("v5litepod-4", "us-central1"): {"compute_usd_hr": 1.509180, "all_in_usd_hr": 1.509180, "proof_class": "a"},
    ("v5litepod-1", "us-west1"): {"compute_usd_hr": 0.377295, "all_in_usd_hr": 0.377295, "proof_class": "a"},
    ("v5litepod-4", "us-west1"): {"compute_usd_hr": 1.509180, "all_in_usd_hr": 1.509180, "proof_class": "a"},
    ("v5litepod-1", "us-south1"): {"compute_usd_hr": 0.831151, "all_in_usd_hr": 0.831151, "proof_class": "a"},
    ("v5litepod-4", "us-south1"): {"compute_usd_hr": 3.324604, "all_in_usd_hr": 3.324604, "proof_class": "a"},
    ("v6e-1", "us-south1"): {"compute_usd_hr": 0.459758, "all_in_usd_hr": 0.459758, "proof_class": "a"},
    ("v6e-4", "us-south1"): {"compute_usd_hr": 1.839032, "all_in_usd_hr": 1.839032, "proof_class": "a"},
    ("v6e-1", "us-central1"): {"compute_usd_hr": 0.604165, "all_in_usd_hr": 0.604165, "proof_class": "a"},
    ("v6e-4", "us-central1"): {"compute_usd_hr": 2.416660, "all_in_usd_hr": 2.416660, "proof_class": "a"},
    ("v6e-1", "us-east1"): {"compute_usd_hr": 0.604165, "all_in_usd_hr": 0.604165, "proof_class": "a"},
    ("v6e-4", "us-east1"): {"compute_usd_hr": 2.416660, "all_in_usd_hr": 2.416660, "proof_class": "a"},
    ("v6e-1", "us-west1"): {"compute_usd_hr": 0.604165, "all_in_usd_hr": 0.604165, "proof_class": "a"},
    ("v6e-4", "us-west1"): {"compute_usd_hr": 2.416660, "all_in_usd_hr": 2.416660, "proof_class": "a"},
}
UNKNOWN_SKU_FALLBACK_USD_HR = 2.50


class SafetyViolation(ValueError):
    """Raised when an operation attempts to touch a protected or disallowed resource."""


def parse_utc(value: str | datetime) -> datetime:
    if isinstance(value, datetime):
        dt = value
    else:
        s = str(value).strip()
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        dt = datetime.fromisoformat(s)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def region_of(zone: str) -> str:
    z = (zone or "").strip().lower().split("/")[-1]
    m = re.match(r"^([a-z]+-[a-z]+\d+)(?:-[a-z0-9]+)?$", z)
    return m.group(1) if m else z


def is_protected_name(name: str) -> bool:
    low = (name or "").strip().lower()
    return any(low.startswith(prefix) for prefix in PROTECTED_PREFIXES)


def assert_safe_target(name: str, labels: dict[str, str] | None = None) -> None:
    """Fail closed unless `name` is strictly an allowed gev-opt-* resource."""
    if not name or not isinstance(name, str):
        raise SafetyViolation("empty or non-string resource name")
    if is_protected_name(name):
        raise SafetyViolation(f"refused protected resource {name!r}")
    if not ALLOWED_NAME_RE.match(name):
        raise SafetyViolation(f"refused non-gev-opt resource {name!r} (must match {ALLOWED_NAME_RE.pattern})")
    if labels is not None:
        sprint = labels.get("sprint")
        if sprint != "gev-opt":
            raise SafetyViolation(f"refused resource {name!r} with sprint label {sprint!r} != 'gev-opt'")


def rate_for_sku(machine_or_accel: str, zone: str) -> tuple[float, str]:
    """Return (all_in_usd_per_hr, proof_class) for a GCE machine type or TPU accelerator."""
    sku = (machine_or_accel or "").strip().lower().split("/")[-1]
    reg = region_of(zone)
    entry = SKU_SPOT_RATES_USD_HR.get((sku, reg))
    if entry:
        return float(entry["all_in_usd_hr"]), str(entry["proof_class"])
    return UNKNOWN_SKU_FALLBACK_USD_HR, "c_fallback"


def validate_launch_target(
    *,
    kind: str,
    name: str,
    zone: str,
    machine_type: str = "",
    accelerator: str = "",
    max_run_duration_s: int = MAX_SPOT_DURATION_S,
    allow_long: bool = False,
    spent_usd: float = 0.0,
    stage: int = 0,
    now: datetime | None = None,
    cutoff_utc: str = HARD_CUTOFF_UTC,
) -> dict[str, Any]:
    """Fail-closed pre-launch validator for GCE Spot and TPU Spot launches."""
    assert_safe_target(name)
    k = kind.strip().lower()
    if k not in {"gce", "tpu"}:
        raise SafetyViolation(f"unknown resource kind {kind!r}")
    reg = region_of(zone)
    if not reg or "-" not in reg:
        raise SafetyViolation(f"invalid zone {zone!r}")

    sku_text = f"{machine_type} {accelerator}".lower()
    is_gpu = any(tok in sku_text for tok in ("g2-", "a2-", "a3-", "l4", "a100", "h100", "nvidia"))
    if k == "gce" and is_gpu and reg in BANNED_GPU_REGIONS:
        raise SafetyViolation(f"GPU launch refused in {zone!r}: no live GPU hardware in {reg} (AB-04)")
    if k == "tpu" and reg in BANNED_TPU_REGIONS:
        raise SafetyViolation(f"TPU launch refused in {zone!r}: banned trap/empty region {reg} (AB-03)")
    if k == "tpu":
        tpu_family = (accelerator or "").strip().lower().split("-")[0]
        trap_reason = BANNED_TPU_SKU_REGIONS.get((tpu_family, reg))
        if trap_reason:
            raise SafetyViolation(f"TPU launch refused for {accelerator!r} in {zone!r}: {trap_reason}")

    cap_s = ABSOLUTE_MAX_DURATION_S if allow_long else MAX_SPOT_DURATION_S
    if max_run_duration_s <= 0 or max_run_duration_s > cap_s:
        raise SafetyViolation(f"max_run_duration_s={max_run_duration_s} outside (0, {cap_s}]")

    now_dt = now or datetime.now(timezone.utc)
    cutoff_dt = parse_utc(cutoff_utc)
    if now_dt >= cutoff_dt:
        raise SafetyViolation(f"past hard cutoff {cutoff_utc}")
    if now_dt + timedelta(seconds=max_run_duration_s) > cutoff_dt:
        raise SafetyViolation(f"run deadline exceeds hard cutoff {cutoff_utc}")

    sku_key = accelerator if k == "tpu" else machine_type
    rate_hr, proof_class = rate_for_sku(sku_key, zone)
    est_cost = round(rate_hr * (max_run_duration_s / 3600.0), 4)
    budget_cap = STAGE0_CAP_USD if stage == 0 else HARD_KILL_USD
    if spent_usd + est_cost > budget_cap:
        raise SafetyViolation(
            f"projected spend ${spent_usd + est_cost:.2f} exceeds stage-{stage} cap ${budget_cap:.2f}"
        )

    return {
        "ok": True,
        "kind": k,
        "name": name,
        "zone": zone,
        "region": reg,
        "sku": sku_key,
        "rate_usd_hr": rate_hr,
        "proof_class": proof_class,
        "max_run_duration_s": max_run_duration_s,
        "estimated_max_cost_usd": est_cost,
        "spent_usd": round(spent_usd, 4),
        "budget_cap_usd": budget_cap,
        "cutoff_utc": cutoff_utc,
    }


def load_closed_spend(ledger_path: Path) -> float:
    if not ledger_path.exists():
        return 0.0
    total = 0.0
    for line in ledger_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue
        if rec.get("event") == "run_complete":
            total += float(rec.get("cost_usd", 0.0))
    return round(total, 6)


def append_spend_event(ledger_path: Path, event: dict[str, Any]) -> None:
    ledger_path.parent.mkdir(parents=True, exist_ok=True)
    rec = {"ts": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), **event}
    with ledger_path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(rec, sort_keys=True, separators=(",", ":")) + "\n")


def _default_run_cmd(argv: list[str]) -> tuple[int, str, str]:
    proc = subprocess.run(argv, capture_output=True, text=True, check=False)
    return proc.returncode, proc.stdout, proc.stderr


@dataclass
class LiveResource:
    kind: str  # "gce" or "tpu"
    name: str
    zone: str
    sku: str
    status: str
    created_at: str
    labels: dict[str, str] = field(default_factory=dict)
    uptime_hr: float = 0.0
    rate_usd_hr: float = 0.0
    accrued_usd: float = 0.0


def poll_live_resources(
    project: str,
    *,
    now: datetime | None = None,
    runner: Callable[[list[str]], tuple[int, str, str]] = _default_run_cmd,
    tpu_zones: tuple[str, ...] = APPROVED_TPU_POLL_ZONES,
) -> list[LiveResource]:
    """Poll ONLY gev-opt-* GCE VMs and TPUs; strictly ignore any other resource."""
    now_dt = now or datetime.now(timezone.utc)
    resources: list[LiveResource] = []

    rc, out, _ = runner([
        "gcloud", "compute", "instances", "list",
        f"--project={project}",
        "--filter=name~^gev-opt-",
        "--format=json",
    ])
    if rc == 0 and out.strip():
        for item in json.loads(out):
            name = str(item.get("name", ""))
            labels = dict(item.get("labels") or {})
            try:
                assert_safe_target(name, labels=labels if labels else None)
            except SafetyViolation:
                continue
            zone = str(item.get("zone", "")).split("/")[-1]
            mtype = str(item.get("machineType", "")).split("/")[-1]
            status = str(item.get("status", ""))
            created = str(item.get("creationTimestamp", ""))
            uptime_hr = 0.0
            if created and status in {"RUNNING", "PROVISIONING", "STAGING"}:
                uptime_hr = max(0.0, (now_dt - parse_utc(created)).total_seconds() / 3600.0)
            rate_hr, _ = rate_for_sku(mtype, zone)
            resources.append(LiveResource(
                kind="gce", name=name, zone=zone, sku=mtype, status=status,
                created_at=created, labels=labels,
                uptime_hr=round(uptime_hr, 4), rate_usd_hr=rate_hr,
                accrued_usd=round(uptime_hr * rate_hr, 4),
            ))

    for z in tpu_zones:
        rc, out, _ = runner([
            "gcloud", "compute", "tpus", "tpu-vm", "list",
            f"--project={project}",
            f"--zone={z}",
            "--format=json",
        ])
        if rc != 0 or not out.strip():
            continue
        for item in json.loads(out):
            name = str(item.get("name", "")).split("/")[-1]
            labels = dict(item.get("labels") or {})
            try:
                assert_safe_target(name, labels=labels if labels else None)
            except SafetyViolation:
                continue
            accel = str(item.get("acceleratorType", ""))
            status = str(item.get("state", ""))
            created = str(item.get("createTime", ""))
            uptime_hr = 0.0
            if created and status in {"READY", "CREATING", "STARTING"}:
                uptime_hr = max(0.0, (now_dt - parse_utc(created)).total_seconds() / 3600.0)
            rate_hr, _ = rate_for_sku(accel, z)
            resources.append(LiveResource(
                kind="tpu", name=name, zone=z, sku=accel, status=status,
                created_at=created, labels=labels,
                uptime_hr=round(uptime_hr, 4), rate_usd_hr=rate_hr,
                accrued_usd=round(uptime_hr * rate_hr, 4),
            ))
    return resources


def evaluate_and_enforce(
    *,
    project: str,
    ledger_path: Path,
    stage: int = 0,
    enforce: bool = False,
    dry_run: bool = True,
    now: datetime | None = None,
    cutoff_utc: str = HARD_CUTOFF_UTC,
    runner: Callable[[list[str]], tuple[int, str, str]] = _default_run_cmd,
) -> dict[str, Any]:
    now_dt = now or datetime.now(timezone.utc)
    cutoff_dt = parse_utc(cutoff_utc)
    closed_usd = load_closed_spend(ledger_path)
    live = poll_live_resources(project, now=now_dt, runner=runner)
    live_usd = round(sum(r.accrued_usd for r in live), 4)
    total_usd = round(closed_usd + live_usd, 4)

    reasons: list[str] = []
    if now_dt >= cutoff_dt:
        reasons.append(f"past_hard_cutoff:{cutoff_utc}")
    if total_usd >= HARD_KILL_USD:
        reasons.append(f"hard_kill_exceeded:${total_usd:.2f}>=${HARD_KILL_USD:.2f}")
    if stage == 0 and total_usd >= STAGE0_CAP_USD:
        reasons.append(f"stage0_cap_exceeded:${total_usd:.2f}>=${STAGE0_CAP_USD:.2f}")

    should_kill = bool(reasons)
    actions: list[dict[str, Any]] = []
    if should_kill and (enforce or dry_run):
        for r in live:
            # Double-check fail-closed safety invariant right before delete!
            assert_safe_target(r.name, labels=r.labels if r.labels else None)
            if r.kind == "gce":
                cmd = ["gcloud", "compute", "instances", "delete", r.name, f"--project={project}", f"--zone={r.zone}", "--quiet"]
            else:
                cmd = ["gcloud", "compute", "tpus", "tpu-vm", "delete", r.name, f"--project={project}", f"--zone={r.zone}", "--quiet"]
            if enforce and not dry_run:
                rc, _, err = runner(cmd)
                actions.append({"action": "deleted" if rc == 0 else "delete_failed", "kind": r.kind, "name": r.name, "zone": r.zone, "rc": rc, "err": err.strip()})
            else:
                actions.append({"action": "would_delete", "kind": r.kind, "name": r.name, "zone": r.zone, "cmd": cmd})

    summary = {
        "ts": now_dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "project": project,
        "stage": stage,
        "closed_spend_usd": closed_usd,
        "live_accrued_usd": live_usd,
        "total_spend_usd": total_usd,
        "stage0_cap_usd": STAGE0_CAP_USD,
        "hard_kill_usd": HARD_KILL_USD,
        "total_budget_usd": TOTAL_BUDGET_USD,
        "cutoff_utc": cutoff_utc,
        "live_count": len(live),
        "live_resources": [r.__dict__ for r in live],
        "breach": should_kill,
        "reasons": reasons,
        "mode": "enforce" if (enforce and not dry_run) else ("dry_run" if dry_run else "status"),
        "actions": actions,
    }
    append_spend_event(ledger_path, {
        "event": "watchdog_poll",
        "stage": stage,
        "total_spend_usd": total_usd,
        "live_count": len(live),
        "breach": should_kill,
        "reasons": reasons,
    })
    return summary


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="GEV Octave-X fail-closed GCP/TPU budget watchdog")
    ap.add_argument("--project", default=os.environ.get("GCP_PROJECT_ID", DEFAULT_PROJECT))
    ap.add_argument("--ledger", default=str(DEFAULT_SPEND_LEDGER))
    ap.add_argument("--stage", type=int, default=0, choices=[0, 1])
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--status", action="store_true", help="Poll live gev-opt-* resources and print status")
    mode.add_argument("--dry-run", action="store_true", help="Evaluate caps and print deletions without executing")
    mode.add_argument("--enforce", action="store_true", help="Delete gev-opt-* resources if any cap or cutoff breached")
    mode.add_argument("--validate-launch", action="store_true", help="Validate a single launch spec before gcloud create")
    mode.add_argument("--record-run", action="store_true", help="Record a completed run cost into spend_ledger.jsonl")

    ap.add_argument("--kind", choices=["gce", "tpu"], default="gce")
    ap.add_argument("--name", default="")
    ap.add_argument("--zone", default="")
    ap.add_argument("--machine-type", default="")
    ap.add_argument("--accelerator", default="")
    ap.add_argument("--max-run-duration-s", type=int, default=MAX_SPOT_DURATION_S)
    ap.add_argument("--allow-long", action="store_true")
    ap.add_argument("--elapsed-s", type=float, default=0.0)
    args = ap.parse_args(argv)
    ledger_path = Path(args.ledger)

    if args.validate_launch:
        spent = load_closed_spend(ledger_path)
        try:
            res = validate_launch_target(
                kind=args.kind, name=args.name, zone=args.zone,
                machine_type=args.machine_type, accelerator=args.accelerator,
                max_run_duration_s=args.max_run_duration_s, allow_long=args.allow_long,
                spent_usd=spent, stage=args.stage,
            )
        except SafetyViolation as exc:
            print(json.dumps({"ok": False, "error": str(exc)}))
            return 2
        print(json.dumps(res, indent=2))
        return 0

    if args.record_run:
        assert_safe_target(args.name)
        sku = args.accelerator if args.kind == "tpu" else args.machine_type
        rate_hr, proof_class = rate_for_sku(sku, args.zone)
        cost_usd = round(rate_hr * (max(0.0, args.elapsed_s) / 3600.0), 6)
        rec = {
            "event": "run_complete",
            "kind": args.kind,
            "name": args.name,
            "zone": args.zone,
            "sku": sku,
            "rate_usd_hr": rate_hr,
            "proof_class": proof_class,
            "elapsed_s": round(args.elapsed_s, 2),
            "cost_usd": cost_usd,
        }
        append_spend_event(ledger_path, rec)
        print(json.dumps(rec, indent=2))
        return 0

    summary = evaluate_and_enforce(
        project=args.project,
        ledger_path=ledger_path,
        stage=args.stage,
        enforce=args.enforce,
        dry_run=args.dry_run or not args.enforce,
    )
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
