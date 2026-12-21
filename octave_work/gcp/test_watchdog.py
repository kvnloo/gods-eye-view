#!/usr/bin/env python3
"""Unit tests for octave_work/gcp/watchdog.py (zero cloud mutations)."""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import watchdog as wd  # noqa: E402


class TestWatchdogSafety(unittest.TestCase):
    def test_allowlist_accepts_valid_gev_opt_names(self) -> None:
        wd.assert_safe_target("gev-opt-s0-l4-canary", {"sprint": "gev-opt"})
        wd.assert_safe_target("gev-opt-1a-entry-js-20261216", {"sprint": "gev-opt"})

    def test_denylist_rejects_every_protected_prefix(self) -> None:
        protected_examples = [
            "ripple",
            "ripple-prod",
            "bend-exp17a-a100-001",
            "bo-worker-chromium",
            "tgoct-p3-l4-main-r1",
            "hobbylm-cf11-embed-12152113",
            "fes-jepa-g9-1216-035726",
            "jepa-tpu-w1-v6e-4",
            "inkling-tpu-exp1-w4q",
            "pw-wave9-kevin-tier2",
            "tmf-w3-t2-wr212",
            "cua-cf12-ardia-12160339",
            "octave-field-vm",
            "voltron-rd-bloch-1",
            "ephemeral-fabric-1",
            "creature-r4",
            "random-other-vm",
        ]
        for name in protected_examples:
            with self.assertRaises(wd.SafetyViolation, msg=f"should refuse {name}"):
                wd.assert_safe_target(name)

    def test_rejects_wrong_sprint_label(self) -> None:
        with self.assertRaises(wd.SafetyViolation):
            wd.assert_safe_target("gev-opt-s0-l4-canary", {"sprint": "scifi"})

    def test_banned_gpu_and_tpu_regions_refused(self) -> None:
        now = datetime(2026, 12, 16, 4, 0, tzinfo=timezone.utc)
        for bad_gpu_zone in ("us-south1-a", "us-east5-a"):
            with self.assertRaises(wd.SafetyViolation):
                wd.validate_launch_target(
                    kind="gce", name="gev-opt-s0-l4-test", zone=bad_gpu_zone,
                    machine_type="g2-standard-8", max_run_duration_s=3600, now=now,
                )
        for bad_tpu_zone in ("europe-west4-a", "us-east5-b"):
            with self.assertRaises(wd.SafetyViolation):
                wd.validate_launch_target(
                    kind="tpu", name="gev-opt-s0-tpu-test", zone=bad_tpu_zone,
                    accelerator="v5litepod-4", max_run_duration_s=3600, now=now,
                )

    def test_approved_gpu_and_cpu_launches_pass(self) -> None:
        now = datetime(2026, 12, 16, 4, 0, tzinfo=timezone.utc)
        res_gpu = wd.validate_launch_target(
            kind="gce", name="gev-opt-s0-l4-canary", zone="us-east1-b",
            machine_type="g2-standard-8", max_run_duration_s=3600, now=now,
        )
        self.assertTrue(res_gpu["ok"])
        self.assertEqual(res_gpu["proof_class"], "a")
        self.assertAlmostEqual(res_gpu["rate_usd_hr"], 0.525, places=3)

        res_cpu = wd.validate_launch_target(
            kind="gce", name="gev-opt-1a-cpu-1", zone="us-south1-a",
            machine_type="c2d-standard-32", max_run_duration_s=3600, now=now,
        )
        self.assertTrue(res_cpu["ok"])
        self.assertEqual(res_cpu["proof_class"], "a")
        self.assertAlmostEqual(res_cpu["rate_usd_hr"], 0.184, places=3)

    def test_cutoff_and_budget_caps_fail_closed(self) -> None:
        past_cutoff = datetime(2026, 12, 22, 22, 1, tzinfo=timezone.utc)
        with self.assertRaises(wd.SafetyViolation):
            wd.validate_launch_target(
                kind="gce", name="gev-opt-s0-l4-late", zone="us-east1-b",
                machine_type="g2-standard-8", max_run_duration_s=600, now=past_cutoff,
            )
        now = datetime(2026, 12, 16, 4, 0, tzinfo=timezone.utc)
        with self.assertRaises(wd.SafetyViolation):
            wd.validate_launch_target(
                kind="gce", name="gev-opt-s0-l4-over", zone="us-east1-b",
                machine_type="g2-standard-8", max_run_duration_s=3600, spent_usd=79.90, stage=0, now=now,
            )

    def test_enforce_only_deletes_gev_opt_never_protected(self) -> None:
        deleted_cmds: list[list[str]] = []

        def fake_runner(argv: list[str]) -> tuple[int, str, str]:
            if argv[:4] == ["gcloud", "compute", "instances", "list"]:
                payload = [
                    {
                        "name": "ripple",
                        "zone": "projects/p/zones/us-central1-a",
                        "machineType": "projects/p/zones/us-central1-a/machineTypes/e2-medium",
                        "status": "RUNNING",
                        "creationTimestamp": "2026-12-10T00:00:00Z",
                        "labels": {"sprint": "prod"},
                    },
                    {
                        "name": "gev-opt-s0-l4-canary",
                        "zone": "projects/p/zones/us-east1-b",
                        "machineType": "projects/p/zones/us-east1-b/machineTypes/g2-standard-8",
                        "status": "RUNNING",
                        "creationTimestamp": "2026-12-16T00:00:00Z",
                        "labels": {"sprint": "gev-opt", "owner": "kvnloo", "budget-cap": "500"},
                    },
                ]
                return 0, json.dumps(payload), ""
            if argv[:5] == ["gcloud", "compute", "tpus", "tpu-vm", "list"]:
                return 0, "[]", ""
            if "delete" in argv:
                deleted_cmds.append(argv)
                return 0, "", ""
            return 1, "", "unexpected"

        with tempfile.TemporaryDirectory() as td:
            ledger = Path(td) / "spend_ledger.jsonl"
            wd.append_spend_event(ledger, {"event": "run_complete", "cost_usd": 465.0})
            res = wd.evaluate_and_enforce(
                project="kraj-gpu-credits",
                ledger_path=ledger,
                stage=1,
                enforce=True,
                dry_run=False,
                now=datetime(2026, 12, 16, 4, 0, tzinfo=timezone.utc),
                runner=fake_runner,
            )
            self.assertTrue(res["breach"])
            self.assertEqual(len(deleted_cmds), 1)
            self.assertIn("gev-opt-s0-l4-canary", deleted_cmds[0])
            self.assertNotIn("ripple", " ".join(deleted_cmds[0]))


    def test_reconciled_tpu_pricing_and_dallas_v5e_trap_refused(self) -> None:
        now = datetime(2026, 12, 16, 4, 0, tzinfo=timezone.utc)
        # Reconciled Cloud Billing Catalog rates (Dallas v5e is $0.831151/chip-hr = $3.324604/hr for 4 chips)
        rate_dallas_v5e4, pc = wd.rate_for_sku("v5litepod-4", "us-south1-a")
        self.assertEqual(pc, "a")
        self.assertAlmostEqual(rate_dallas_v5e4, 3.324604, places=6)
        rate_dallas_v5e1, _ = wd.rate_for_sku("v5litepod-1", "us-south1-a")
        self.assertAlmostEqual(rate_dallas_v5e1, 0.831151, places=6)

        # Dallas v5e and SC v5e launches must be refused fail-closed
        for zone, accel in (
            ("us-south1-a", "v5litepod-4"),
            ("us-south1-a", "v5litepod-1"),
            ("us-east1-d", "v5litepod-4"),
        ):
            with self.assertRaises(wd.SafetyViolation, msg=f"should refuse {accel} in {zone}"):
                wd.validate_launch_target(
                    kind="tpu", name="gev-opt-s0-tpu-trap", zone=zone,
                    accelerator=accel, max_run_duration_s=3600, now=now,
                )

        # Approved queued/spot targets pass with reconciled Billing Catalog rates
        for zone, accel, expected_rate in (
            ("us-south1-a", "v6e-4", 1.839032),
            ("us-south1-a", "v6e-1", 0.459758),
            ("us-central1-a", "v5litepod-4", 1.509180),
            ("us-central1-a", "v5litepod-1", 0.377295),
            ("us-central1-a", "v6e-4", 2.416660),
            ("us-east1-d", "v6e-4", 2.416660),
        ):
            res = wd.validate_launch_target(
                kind="tpu", name="gev-opt-s0-tpu-ok", zone=zone,
                accelerator=accel, max_run_duration_s=3600, now=now,
            )
            self.assertTrue(res["ok"])
            self.assertEqual(res["proof_class"], "a")
            self.assertAlmostEqual(res["rate_usd_hr"], expected_rate, places=6)


if __name__ == "__main__":
    unittest.main()
