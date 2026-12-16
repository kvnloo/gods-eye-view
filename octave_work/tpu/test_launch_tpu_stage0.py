#!/usr/bin/env python3
"""Offline fault-injection & contract tests for launch_tpu_stage0.sh and verify_stage0_receipts.py.

Zero cloud calls, $0 spend. Verifies:
- Guest `set -euo pipefail` across all 3 failure paths (device check, HUM-15, USACiv/LOD).
- Explicit NOT_FOUND classification (auth/network/5xx errors never count as absent or deleted).
- Unique per-run names + ownership `run-id` labels + verified acquisition before cleanup.
- Strict fail-closed Stage-0 receipt verification (fresh TPU proof, 0 violations, A/A identity, both parity flags).
"""
from __future__ import annotations

import hashlib
import json
import os
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

TPU_DIR = Path(__file__).resolve().parent
LAUNCHER = TPU_DIR / "launch_tpu_stage0.sh"

sys.path.insert(0, str(TPU_DIR))
import verify_stage0_receipts as verifier  # noqa: E402


def _write_sha_file(path: Path, content: bytes) -> dict[str, object]:
    path.write_bytes(content)
    return {"path": str(path), "bytes": len(content), "sha256": hashlib.sha256(content).hexdigest()}


def _make_valid_results(res_dir: Path, *, run_id: str = "20261216T060000Z-abc123", chips: int = 4) -> None:
    res_dir.mkdir(parents=True, exist_ok=True)
    (res_dir / "DONE.json").write_text(json.dumps({"exit_code": 0, "failed_phase": "", "run_id": run_id}), encoding="utf-8")
    (res_dir / "devices.json").write_text(json.dumps({
        "run_id": run_id,
        "backend": "tpu",
        "device_kind": "TPU v6 lite",
        "count": chips,
        "devices": [f"TpuDevice(id={i})" for i in range(chips)],
        "jax": "0.5.3",
    }), encoding="utf-8")

    relief_art = _write_sha_file(res_dir / "relief_policy_v1.json", b'{"policy":"v1"}\n')
    hum15 = {
        "schema": "gev.tpu.hum15.receipt.v1",
        "device": {"backend": "tpu", "device_count": chips, "device_kind": "TPU v6 lite"},
        "total_violations": 0,
        "aa_identical_all": True,
        "theaters": {
            "nepal": {"aa_identical": True, "summary": {"A_greedy_nearest": {"violations": 0}, "C_minimax_regret": {"violations": 0}}},
        },
        "artifact": relief_art,
    }
    (res_dir / "hum15_receipt.json").write_text(json.dumps(hum15), encoding="utf-8")
    (res_dir / "claim_bundle.v1.json").write_text(json.dumps({"schema": "claim.v1"}), encoding="utf-8")

    civ_art = _write_sha_file(res_dir / "usaciv_pareto_v1.json", b'{"front":[]}\n')
    lod_art = _write_sha_file(res_dir / "lodPrefetchPolicy.js", b"export const policy = {};\n")
    usaciv = {
        "schema": "gev.tpu.usaciv_lod.receipt.v1",
        "device": {"backend": "tpu", "device_count": chips, "device_kind": "TPU v6 lite"},
        "civ": {"parity": {"pass": True, "max_abs_diff": 1e-7}},
        "lod": {"parity": {"pass": True, "max_rel_diff": 1e-5},
                "holdout": {"regime_gate": {"pass": True, "regimes": {
                    k: {"pass": True, "baseline_objective": 10.7, "optimised_objective": 1.5}
                    for k in ("orbit", "zoom_dive", "pan_sweep", "fly_to")}}}},
        "artifacts": [civ_art, lod_art],
    }
    (res_dir / "usaciv_lod_receipt.json").write_text(json.dumps(usaciv), encoding="utf-8")
    (res_dir / "claim_bundle_usaciv_lod.v1.json").write_text(json.dumps({"schema": "claim.v1"}), encoding="utf-8")


def _make_dummy_bundle(path: Path) -> None:
    with tarfile.open(path, "w:gz") as tf:
        pass


class TestStage0ReceiptVerifier(unittest.TestCase):
    def test_accepts_complete_valid_tpu_receipts(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            res_dir = Path(td) / "out"
            _make_valid_results(res_dir, run_id="20261216T060000Z-abc123", chips=4)
            res = verifier.verify_stage0_results(res_dir, expected_chips=4, expected_run_id="20261216T060000Z-abc123")
            self.assertTrue(res["ok"], res)
            self.assertEqual(res["errors"], [])

    def test_rejects_every_failure_mode(self) -> None:
        mutations = [
            ("cpu_backend", lambda d: (d / "devices.json").write_text(json.dumps({
                "run_id": "20261216T060000Z-abc123", "backend": "cpu", "device_kind": "cpu",
                "count": 4, "devices": ["c0", "c1", "c2", "c3"], "jax": "0.5.3",
            }))),
            ("wrong_chips", lambda d: (d / "devices.json").write_text(json.dumps({
                "run_id": "20261216T060000Z-abc123", "backend": "tpu", "device_kind": "TPU v6 lite",
                "count": 1, "devices": ["t0"], "jax": "0.5.3",
            }))),
            ("stale_run_id", lambda d: (d / "devices.json").write_text(json.dumps({
                "run_id": "20261215T000000Z-old000", "backend": "tpu", "device_kind": "TPU v6 lite",
                "count": 4, "devices": ["t0", "t1", "t2", "t3"], "jax": "0.5.3",
            }))),
            ("hum15_violations", lambda d: _mutate_json(d / "hum15_receipt.json", lambda x: x.__setitem__("total_violations", 1))),
            ("hum15_aa_false", lambda d: _mutate_json(d / "hum15_receipt.json", lambda x: x.__setitem__("aa_identical_all", False))),
            ("civ_parity_false", lambda d: _mutate_json(d / "usaciv_lod_receipt.json", lambda x: x["civ"]["parity"].__setitem__("pass", False))),
            ("lod_parity_false", lambda d: _mutate_json(d / "usaciv_lod_receipt.json", lambda x: x["lod"]["parity"].__setitem__("pass", False))),
            ("zoom_dive_regression", lambda d: _mutate_json(d / "usaciv_lod_receipt.json", lambda x: (
                x["lod"]["holdout"]["regime_gate"]["regimes"]["zoom_dive"].__setitem__("pass", False)))),
            ("regime_gate_missing", lambda d: _mutate_json(d / "usaciv_lod_receipt.json", lambda x: x["lod"].pop("holdout"))),
            ("tampered_artifact", lambda d: (d / "lodPrefetchPolicy.js").write_text("tampered\n")),
            ("missing_receipt", lambda d: (d / "usaciv_lod_receipt.json").unlink()),
            ("nonzero_done", lambda d: _mutate_json(d / "DONE.json", lambda x: x.__setitem__("exit_code", 7))),
        ]
        for label, mutate in mutations:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as td:
                res_dir = Path(td) / "out"
                _make_valid_results(res_dir)
                mutate(res_dir)
                res = verifier.verify_stage0_results(res_dir, expected_chips=4, expected_run_id="20261216T060000Z-abc123")
                self.assertFalse(res["ok"], f"{label} should have failed verification")
                self.assertTrue(res["errors"], f"{label} should report errors")


def _mutate_json(path: Path, fn) -> None:
    data = json.loads(path.read_text(encoding="utf-8"))
    fn(data)
    path.write_text(json.dumps(data), encoding="utf-8")


class TestGuestFailFast(unittest.TestCase):
    def _run_guest_case(self, *, backend: str, kind: str, chips: int, hum15_rc: int, usaciv_rc: int) -> tuple[int, dict, list[str]]:
        with tempfile.TemporaryDirectory() as td:
            td_p = Path(td)
            guest_sh = td_p / "guest.sh"
            env_gen = os.environ.copy()
            env_gen["RUN_ID_OVERRIDE"] = "20261216T060000Z-gst001"
            subprocess.run(
                ["bash", str(LAUNCHER), "--print-guest-script", str(guest_sh), "4"],
                check=True, env=env_gen, capture_output=True, text=True,
            )

            work = td_p / "guest_work"
            work.mkdir()
            (work / ".cache").mkdir()
            trace_log = work / "trace.log"

            # Fake jax package on PYTHONPATH
            fake_pkg = td_p / "fake_py"
            fake_pkg.mkdir()
            (fake_pkg / "jax.py").write_text(
                f"__version__ = '0.5.3'\n"
                f"class _D:\n"
                f"    def __init__(self, i): self.id = i; self.device_kind = {kind!r}\n"
                f"    def __repr__(self): return f'Dev({{self.id}})'\n"
                f"def devices(): return [_D(i) for i in range({chips})]\n"
                f"def default_backend(): return {backend!r}\n",
                encoding="utf-8",
            )

            (work / "hum15_relief_jax.py").write_text(
                f"import sys\nopen({str(trace_log)!r}, 'a').write('hum15\\n')\nsys.exit({hum15_rc})\n",
                encoding="utf-8",
            )
            (work / "usaciv_lod_jax.py").write_text(
                f"import sys\nopen({str(trace_log)!r}, 'a').write('usaciv\\n')\nsys.exit({usaciv_rc})\n",
                encoding="utf-8",
            )

            env = os.environ.copy()
            env["GEV_GUEST_LOCAL_TEST"] = "1"
            env["GEV_GUEST_NO_TEE"] = "1"
            env["GEV_GUEST_WORKDIR"] = str(work)
            env["GEV_GUEST_PYTHON"] = sys.executable
            env["PYTHONPATH"] = str(fake_pkg)

            proc = subprocess.run(["bash", str(guest_sh)], env=env, capture_output=True, text=True)
            done = json.loads((work / "out" / "DONE.json").read_text(encoding="utf-8"))
            ran = trace_log.read_text(encoding="utf-8").splitlines() if trace_log.exists() else []
            return proc.returncode, done, ran

    def test_guest_fails_fast_on_device_validation(self) -> None:
        rc, done, ran = self._run_guest_case(backend="cpu", kind="cpu", chips=4, hum15_rc=0, usaciv_rc=0)
        self.assertEqual(rc, 7)
        self.assertEqual(done["exit_code"], 7)
        self.assertEqual(done["failed_phase"], "device_proof")
        self.assertEqual(ran, [], "workloads must not run after device proof failure")

    def test_guest_fails_fast_on_hum15_failure(self) -> None:
        rc, done, ran = self._run_guest_case(backend="tpu", kind="TPU v6 lite", chips=4, hum15_rc=42, usaciv_rc=0)
        self.assertEqual(rc, 42)
        self.assertEqual(done["exit_code"], 42)
        self.assertEqual(done["failed_phase"], "hum15")
        self.assertEqual(ran, ["hum15"], "usaciv_lod must not run after hum15 failure")

    def test_guest_fails_fast_on_usaciv_failure(self) -> None:
        rc, done, ran = self._run_guest_case(backend="tpu", kind="TPU v6 lite", chips=4, hum15_rc=0, usaciv_rc=19)
        self.assertEqual(rc, 19)
        self.assertEqual(done["exit_code"], 19)
        self.assertEqual(done["failed_phase"], "usaciv_lod")
        self.assertEqual(ran, ["hum15", "usaciv"])

    def test_guest_happy_path_exits_zero(self) -> None:
        rc, done, ran = self._run_guest_case(backend="tpu", kind="TPU v6 lite", chips=4, hum15_rc=0, usaciv_rc=0)
        self.assertEqual(rc, 0)
        self.assertEqual(done["exit_code"], 0)
        self.assertEqual(done["last_phase"], "complete")
        self.assertEqual(done["run_id"], "20261216T060000Z-gst001")
        self.assertEqual(ran, ["hum15", "usaciv"])


STUB_GCLOUD_SRC = r'''#!/usr/bin/env python3
import json, os, shutil, sys
from pathlib import Path

state_file = Path(os.environ["STUB_STATE"])
log_file = Path(os.environ["STUB_LOG"])
args = sys.argv[1:]
with log_file.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps(args) + "\n")

state = json.loads(state_file.read_text(encoding="utf-8"))

def save():
    state_file.write_text(json.dumps(state), encoding="utf-8")

def flag_val(prefix):
    for a in args:
        if a.startswith(prefix):
            return a[len(prefix):]
    return ""

# storage
if args and args[0] == "storage":
    sub = args[1]
    if sub == "ls":
        uri = args[2]
        if state.get("done_ready"):
            print(uri)
            sys.exit(0)
        sys.exit(1)
    if sub == "cp":
        if "-r" in args and state.get("fixtures_dir"):
            src = Path(state["fixtures_dir"])
            dst = Path(args[-2] if args[-1] == "--quiet" else args[-1])
            dst.mkdir(parents=True, exist_ok=True)
            for item in src.iterdir():
                if item.is_file():
                    shutil.copy2(item, dst / item.name)
        elif args[-2 if args[-1] == "--quiet" else -1].endswith("DONE.json") and state.get("fixtures_dir"):
            src = Path(state["fixtures_dir"]) / "DONE.json"
            dst = Path(args[-2] if args[-1] == "--quiet" else args[-1])
            if src.exists():
                shutil.copy2(src, dst)
        sys.exit(0)
    sys.exit(0)

# tpus queued-resources / tpu-vm
kind = "qr" if "queued-resources" in args else "vm"
op = args[3]
name = args[4]
zone = flag_val("--zone=")
key = f"{kind}:{zone}:{name}"

if op == "describe":
    scenario = state["scenario"]
    cnt = state["counts"].get(f"desc:{key}", 0)
    state["counts"][f"desc:{key}"] = cnt + 1
    save()

    if scenario == "precheck_auth_error":
        sys.stderr.write("ERROR: (gcloud) UNAUTHENTICATED: Reauthentication required (401)\n")
        sys.exit(1)
    if scenario == "precheck_foreign_exists":
        if kind == "qr":
            print(json.dumps({"state": {"state": "ACTIVE"}, "tpu": {"nodeSpec": [{"node": {"labels": {"sprint": "gev-opt", "run-id": "foreign-run-999"}}}]}}))
        else:
            print(json.dumps({"state": "READY", "labels": {"sprint": "gev-opt", "run-id": "foreign-run-999"}}))
        sys.exit(0)
    if scenario == "failed_create_foreign_collision":
        if state["counts"].get("create_called", 0) == 0:
            sys.stderr.write("ERROR: NOT_FOUND: resource was not found\n")
            sys.exit(1)
        # After failed create, resource exists with DIFFERENT run-id!
        if kind == "qr":
            print(json.dumps({"state": {"state": "ACTIVE"}, "tpu": {"nodeSpec": [{"node": {"labels": {"sprint": "gev-opt", "run-id": "other-owner-run"}}}]}}))
        else:
            print(json.dumps({"state": "READY", "labels": {"sprint": "gev-opt", "run-id": "other-owner-run"}}))
        sys.exit(0)
    if scenario == "failed_create_owned_partial_with_503":
        if state["counts"].get("create_called", 0) == 0:
            sys.stderr.write("ERROR: NOT_FOUND: resource was not found\n")
            sys.exit(1)
        if kind == "vm":
            sys.stderr.write("ERROR: NOT_FOUND: resource was not found\n")
            sys.exit(1)
        # QR exists with OUR run-id until deleted; after delete, inject 2x 503 errors before NOT_FOUND!
        if not state.get("deleted_qr"):
            print(json.dumps({"state": {"state": "FAILED"}, "tpu": {"nodeSpec": [{"node": {"labels": {"sprint": "gev-opt", "run-id": state["run_id_label"]}}}]}}))
            sys.exit(0)
        post_del = state["counts"].get("post_del_desc", 0)
        state["counts"]["post_del_desc"] = post_del + 1
        save()
        if post_del < 2:
            sys.stderr.write("ERROR: HTTPError 503: Internal error / UNAVAILABLE\n")
            sys.exit(1)
        sys.stderr.write("ERROR: NOT_FOUND: resource was not found\n")
        sys.exit(1)
    if scenario == "happy_queued":
        if state.get("deleted", {}).get(key):
            sys.stderr.write("ERROR: NOT_FOUND: resource was not found\n")
            sys.exit(1)
        if not state.get("created", {}).get(key):
            sys.stderr.write("ERROR: NOT_FOUND: resource was not found\n")
            sys.exit(1)
        if kind == "qr":
            q_polls = state["counts"].get(f"qr_poll:{key}", 0)
            state["counts"][f"qr_poll:{key}"] = q_polls + 1
            save()
            st = "WAITING_FOR_RESOURCES" if q_polls == 0 else "ACTIVE"
            if st == "ACTIVE":
                state["done_ready"] = True
                save()
            print(json.dumps({"state": {"state": st}, "tpu": {"nodeSpec": [{"node": {"labels": {"sprint": "gev-opt", "run-id": state["run_id_label"]}}}]}}))
            sys.exit(0)
        else:
            print(json.dumps({"state": "READY", "labels": {"sprint": "gev-opt", "run-id": state["run_id_label"]}}))
            sys.exit(0)

if op == "create":
    state["counts"]["create_called"] = state["counts"].get("create_called", 0) + 1
    scenario = state["scenario"]
    if scenario in ("failed_create_foreign_collision", "failed_create_owned_partial_with_503"):
        save()
        sys.stderr.write("ERROR: ALREADY_EXISTS or partial failure\n")
        sys.exit(1)
    if scenario == "happy_queued":
        state.setdefault("created", {})[key] = True
        node_id = flag_val("--node-id=")
        if node_id:
            state["created"][f"vm:{zone}:{node_id}"] = True
        save()
        sys.exit(0)

if op == "delete":
    state.setdefault("deleted", {})[key] = True
    if kind == "qr":
        state["deleted_qr"] = True
    save()
    sys.exit(0)

sys.stderr.write(f"unexpected stub args: {args}\n")
sys.exit(2)
'''


class TestLauncherOwnershipAndQueuedLifecycle(unittest.TestCase):
    def _run_launcher(self, scenario: str, *, run_id: str = "20261216T061000Z-own111", only: str = "us-south1-a|v6e-4", with_fixtures: bool = False):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        td_p = Path(td.name)

        stub = td_p / "gcloud"
        stub.write_text(STUB_GCLOUD_SRC, encoding="utf-8")
        stub.chmod(stub.stat().st_mode | stat.S_IEXEC)

        bundle = td_p / "bundle.tgz"
        _make_dummy_bundle(bundle)
        results_dir = td_p / "results"
        fixtures_dir = td_p / "fixtures"
        if with_fixtures:
            _make_valid_results(fixtures_dir, run_id=run_id, chips=4)

        run_id_label = run_id.lower()
        state_file = td_p / "state.json"
        state_file.write_text(json.dumps({
            "scenario": scenario,
            "run_id_label": run_id_label,
            "counts": {},
            "fixtures_dir": str(fixtures_dir) if with_fixtures else "",
        }), encoding="utf-8")
        log_file = td_p / "calls.jsonl"
        log_file.write_text("", encoding="utf-8")

        env = os.environ.copy()
        env.update({
            "GCLOUD_BIN": str(stub),
            "STUB_STATE": str(state_file),
            "STUB_LOG": str(log_file),
            "BUNDLE_TGZ_OVERRIDE": str(bundle),
            "RESULTS_DIR": str(results_dir),
            "RUN_ID_OVERRIDE": run_id,
            "ONLY_CANDIDATE": only,
            "QR_POLL_SLEEP_S": "0",
            "DONE_POLL_SLEEP_S": "0",
            "CLEANUP_SLEEP_S": "0",
            "CLEANUP_MAX_POLLS": "8",
            "QUEUE_WAIT_MIN": "1",
        })
        proc = subprocess.run(["bash", str(LAUNCHER), "--mode", "queued"], env=env, capture_output=True, text=True)
        calls = [json.loads(line) for line in log_file.read_text(encoding="utf-8").splitlines() if line.strip()]
        return proc, calls, json.loads(state_file.read_text(encoding="utf-8"))

    def test_transient_auth_error_never_creates_or_deletes(self) -> None:
        proc, calls, _ = self._run_launcher("precheck_auth_error")
        self.assertEqual(proc.returncode, 6)
        ops = [c[3] for c in calls if len(c) > 3 and c[0] == "compute"]
        self.assertNotIn("create", ops, "must never create when pre-check describe had auth error")
        self.assertNotIn("delete", ops, "must never delete when resource was never acquired")

    def test_existing_foreign_resource_never_deleted(self) -> None:
        proc, calls, _ = self._run_launcher("precheck_foreign_exists")
        self.assertEqual(proc.returncode, 6)
        ops = [c[3] for c in calls if len(c) > 3 and c[0] == "compute"]
        self.assertNotIn("create", ops)
        self.assertNotIn("delete", ops, "must never delete a foreign pre-existing resource")

    def test_failed_create_foreign_collision_never_deleted(self) -> None:
        proc, calls, _ = self._run_launcher("failed_create_foreign_collision")
        self.assertEqual(proc.returncode, 6)
        ops = [c[3] for c in calls if len(c) > 3 and c[0] == "compute"]
        self.assertIn("create", ops)
        self.assertNotIn("delete", ops, "must never delete resource with foreign run-id after failed create")
        self.assertIn("foreign labels", proc.stderr)

    def test_failed_create_owned_partial_cleaned_up_past_503_until_2x_not_found(self) -> None:
        proc, calls, state = self._run_launcher("failed_create_owned_partial_with_503")
        self.assertEqual(proc.returncode, 6)
        qr_deletes = [c for c in calls if c[:4] == ["compute", "tpus", "queued-resources", "delete"]]
        self.assertGreaterEqual(len(qr_deletes), 1, "owned partial QR must be deleted")
        self.assertIn("--force", qr_deletes[0])
        # Verify cleanup persisted past 2x 503 errors AND confirmed 2 consecutive NOT_FOUNDs (post_del_desc >= 4)
        self.assertGreaterEqual(state["counts"].get("post_del_desc", 0), 4)
        self.assertIn("confirmed qr/", proc.stderr)

    def test_happy_queued_lifecycle_and_unique_run_names(self) -> None:
        proc1, calls1, _ = self._run_launcher("happy_queued", run_id="20261216T061001Z-aaa111", with_fixtures=True)
        self.assertEqual(proc1.returncode, 0, proc1.stderr + proc1.stdout)
        proc2, calls2, _ = self._run_launcher("happy_queued", run_id="20261216T061002Z-bbb222", with_fixtures=True)
        self.assertEqual(proc2.returncode, 0, proc2.stderr + proc2.stdout)

        c1 = [c for c in calls1 if c[:4] == ["compute", "tpus", "queued-resources", "create"]][0]
        c2 = [c for c in calls2 if c[:4] == ["compute", "tpus", "queued-resources", "create"]][0]
        self.assertNotEqual(c1[4], c2[4], "QR names must be unique per run")
        self.assertTrue(any("run-id=20261216t061001z-aaa111" in a for a in c1))
        self.assertTrue(any("run-id=20261216t061002z-bbb222" in a for a in c2))
        self.assertIn("--spot", c1)
        self.assertIn("--internal-ips", c1)
        self.assertTrue(any(a.startswith("--valid-until-duration=") for a in c1))
        # Cleanup must delete QR (--force) before VM
        del_kinds = [c[2] for c in calls1 if len(c) > 3 and c[3] == "delete"]
        self.assertEqual(del_kinds[:2], ["queued-resources", "tpu-vm"])


if __name__ == "__main__":
    unittest.main()
