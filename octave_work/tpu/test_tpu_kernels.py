"""CPU tests for the Stage-0 TPU kernels: float64 invariants, A/A determinism, schema validity.

Run: python3 -m unittest octave_work/tpu/test_tpu_kernels.py
JAX tests force 4 host CPU devices so pmap runs the same sharding as a v5litepod-4.
The USACiv tests use the pinned public world.json (downloaded once into octave_work/tpu/.cache).
"""

from __future__ import annotations

import importlib.util
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

os.environ.setdefault("XLA_FLAGS", "--xla_force_host_platform_device_count=4")
os.environ.setdefault("JAX_PLATFORMS", "cpu")

import numpy as np  # noqa: E402

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import hum15_relief_jax as hum  # noqa: E402
import tpu_common as tc  # noqa: E402
import usaciv_lod_jax as civ  # noqa: E402

HAVE_JAX = importlib.util.find_spec("jax") is not None
HAVE_SCIPY = importlib.util.find_spec("scipy") is not None


def _world_or_skip(tc_case):
    try:
        return civ.load_world()
    except OSError as e:  # offline and no cache
        tc_case.skipTest(f"usaciv world.json unavailable: {e}")


@unittest.skipUnless(HAVE_SCIPY, "scipy required for the float64 LP verifier")
class Hum15Float64(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.net = hum.build_network("idai")
        cls.w = hum.generate_worlds(cls.net, 12, seed=4)

    def test_networks_well_formed(self):
        for key in hum.THEATERS:
            net = hum.build_network(key)
            self.assertTrue((net["exists"].sum(0) >= 2).all())
            self.assertGreater(net["dcap"].sum(), net["stock"].sum())
            self.assertTrue((net["cap"][net["exists"]] > 0).all())

    def test_worlds_deterministic_and_seed_disjoint(self):
        a = hum.generate_worlds(self.net, 50, seed=1)
        b = hum.generate_worlds(self.net, 50, seed=1)
        c = hum.generate_worlds(self.net, 50, seed=2)
        self.assertTrue(np.array_equal(a["mask"], b["mask"]))
        self.assertFalse(np.array_equal(a["mask"], c["mask"]))
        self.assertFalse((a["mask"] & ~self.net["exists"][None]).any())

    def test_outages_are_correlated(self):
        w = hum.generate_worlds(self.net, 4000, seed=9)
        f = w["seg_fail"].astype(float)
        cl = self.net["cluster"]
        same = [np.corrcoef(f[:, i], f[:, j])[0, 1] for i in range(len(cl)) for j in range(i + 1, len(cl)) if cl[i] == cl[j]]
        self.assertGreater(float(np.mean(same)), 0.2)

    def test_lp_oracle_dominates_every_arm(self):
        xA, xB = hum.arm_a_stock(self.net), hum.nominal_plan(self.net)[0]
        for i in range(len(self.w["mask"])):
            m, d = self.w["mask"][i], self.w["demand"][i]
            xo, Fo = hum._lp(self.net, m, d, oracle=True)
            vo = hum.verify(self.net, xo, Fo, m, d)
            self.assertEqual(sum(vo["violations"].values()), 0)
            for x, F in ((xA, hum.greedy_dispatch(self.net, xA, m, d)), (xB, hum._lp(self.net, m, d, x=xB)[1])):
                v = hum.verify(self.net, x, F, m, d)
                self.assertEqual(sum(v["violations"].values()), 0, v)
                self.assertGreaterEqual(v["unmet_pct"], vo["unmet_pct"] - 1e-6)

    def test_verifier_catches_each_violation(self):
        m, d = self.w["mask"][0], self.w["demand"][0]
        x = hum.arm_a_stock(self.net)
        F = hum.greedy_dispatch(self.net, x, m, d)
        self.assertEqual(sum(hum.verify(self.net, x, F, m, d)["violations"].values()), 0)
        blocked = np.argwhere(self.net["exists"] & ~m)
        if len(blocked):
            G = F.copy()
            G[0, blocked[0][0], blocked[0][1]] = 1.0
            self.assertGreater(hum.verify(self.net, x, G, m, d)["violations"]["blocked_edge"], 0)
        G = F * 50.0
        v = hum.verify(self.net, x, G, m, d)["violations"]
        self.assertGreater(v["depot_conservation"] + v["route_capacity"] + v["over_delivery"], 0)
        self.assertGreater(hum.verify(self.net, x * 10, F, m, d)["violations"]["stock_total"], 0)

    def test_repair_makes_any_flow_feasible(self):
        rng = np.random.default_rng(0)
        x = hum.project_stock(self.net, rng.uniform(0, 400, (self.net["D"], 2)))
        for i in range(len(self.w["mask"])):
            m, d = self.w["mask"][i], self.w["demand"][i]
            F = hum.repair_flows(self.net, rng.uniform(0, 300, (2, self.net["D"], self.net["Z"])), x, m, d)
            self.assertEqual(sum(hum.verify(self.net, x, F, m, d)["violations"].values()), 0)

    def test_project_stock_feasible(self):
        rng = np.random.default_rng(1)
        for _ in range(20):
            x = hum.project_stock(self.net, rng.uniform(0, 2000, (self.net["D"], 2)))
            self.assertTrue((x >= 0).all())
            self.assertTrue((x.sum(0) <= self.net["stock"] * (1 + 1e-9)).all())
            self.assertTrue((x.sum(1) <= self.net["dcap"] * (1 + 1e-9)).all())


@unittest.skipUnless(HAVE_JAX and HAVE_SCIPY, "jax + scipy required")
class Hum15Pipeline(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp())
        cfg = hum.parse(["--smoke", "--out-dir", str(cls.tmp)])
        cls.r1 = hum.run(cfg)
        cls.policy = json.loads((cls.tmp / "relief_policy_v1.json").read_text())
        cls.bundle = json.loads((cls.tmp / "claim_bundle.v1.json").read_text())
        cls.r2 = hum.run(cfg)
        cls.policy2 = (cls.tmp / "relief_policy_v1.json").read_bytes()

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_four_devices_and_zero_violations(self):
        self.assertEqual(self.r1["device"]["device_count"], 4)
        self.assertEqual(self.r1["total_violations"], 0)

    def test_aa_determinism(self):
        self.assertTrue(self.r1["aa_identical_all"])
        self.assertEqual(self.r1["pooled"], self.r2["pooled"])
        self.assertEqual(self.r1["artifact"]["sha256"], self.r2["artifact"]["sha256"])

    def test_policy_schema(self):
        p = self.policy
        self.assertEqual(p["schema"], "gev.relief_policy.v1")
        self.assertLess((self.tmp / "relief_policy_v1.json").stat().st_size, 200_000)
        self.assertEqual(set(p["theaters"]), set(hum.THEATERS))
        for arm in ("A_greedy_nearest", "B_nominal", "C_minimax_regret", "B_reroute_lp", "C_lp_recourse"):
            for k in ("p95_unmet_pct", "max_unmet_pct", "outage_regret_ratio"):
                self.assertTrue(math.isfinite(p["pooled_holdout"][arm][k]))
        for th in p["theaters"].values():
            for dep in th["depots"]:
                self.assertLessEqual(sum(dep["prepositioned_t"]["C"]), dep["capacity_t"] * (1 + 1e-6))

    def test_claim_bundle(self):
        b = self.bundle
        self.assertEqual((b["schema"], b["layer"]), ("claim_bundle.v1", "L0"))
        ver = b["provenance"]["verifier"]
        self.assertEqual(ver["sha256"], tc.sha256_file(ver["path"]))
        art = b["provenance"]["artifacts"][0]
        self.assertEqual(art["sha256"], tc.sha256_file(art["path"]))


class CivFloat64(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cells = civ.derive_cells(_world_or_skip(cls))

    def test_real_grid(self):
        c = self.cells
        self.assertEqual((c["cols"], c["rows"], c["n_grid"]), (117, 90, 10530))
        self.assertEqual(c["n"], 4807)
        self.assertEqual(c["n_states"], 49)

    def test_neighbours_symmetric(self):
        nb = self.cells["nb"]
        for i in range(0, len(nb), 7):
            for j in nb[i]:
                if j != i:
                    self.assertIn(i, nb[j])

    def test_hash_events_deterministic(self):
        a, b = civ.disaster_events(self.cells), civ.disaster_events(self.cells)
        self.assertTrue(np.array_equal(a, b))
        self.assertGreater(a[3].mean(), a[0].mean())  # higher climate intensity, more loss
        self.assertEqual(int(civ._hash_u32(1, 2, 3)), int(civ._hash_u32(1, 2, 3)))

    def test_reference_policy_levers_move_outputs(self):
        E = civ.disaster_events(self.cells)
        base = civ.civ_reference(self.cells, [0.5] * 5, E[1])
        green = civ.civ_reference(self.cells, [1.0, 0.5, 0.5, 0.5, 0.5], E[1])
        resil = civ.civ_reference(self.cells, [0.5, 0.5, 0.5, 1.0, 0.5], E[1])
        taxed = civ.civ_reference(self.cells, [0.5, 0.5, 0.5, 0.5, 1.0], E[1])
        self.assertLess(green[1], base[1])  # co2
        self.assertLess(resil[2], base[2])  # disaster loss
        self.assertGreater(taxed[4], base[4])  # treasury
        self.assertTrue(np.isfinite(base).all())

    def test_pareto_mask(self):
        P = np.array([[1, 1], [2, 2], [0, 3], [3, 0], [1, 1]], float)
        self.assertEqual(civ.pareto_mask(P).tolist(), [True, False, True, True, True])  # exact duplicates do not dominate each other


@unittest.skipUnless(HAVE_JAX, "jax required")
class CivJaxParity(unittest.TestCase):
    def test_float32_world_matches_float64(self):
        jax = tc.jax_mod()
        cells = civ.derive_cells(_world_or_skip(self))
        E = civ.disaster_events(cells)
        fn = jax.jit(civ.make_civ_kernel(cells, E))
        for th, s in (([0.5] * 5, 1), ([0.9, 0.1, 0.7, 0.3, 0.2], 3)):
            got = np.asarray(fn(jax.numpy.asarray(th, jax.numpy.float32), jax.numpy.int32(s)), np.float64)
            ref = civ.civ_reference(cells, np.asarray(th, np.float32).astype(np.float64), E[s])
            self.assertLessEqual(float(np.abs(got - ref).max()), 1e-5)


class LodFloat64(unittest.TestCase):
    def test_lens_area(self):
        L = lambda dx, r1, r2: float(civ._lens(np.float64(dx), np.float64(0), np.float64(r1), np.float64(r2), np))  # noqa: E731
        self.assertAlmostEqual(L(5, 1, 1), 0.0)
        self.assertAlmostEqual(L(0, 1, 2), math.pi)
        self.assertAlmostEqual(L(0.5, 1, 3), math.pi)
        # equal discs one radius apart: 2*pi/3 - sqrt(3)/2
        self.assertAlmostEqual(L(1, 1, 1), 2 * math.pi / 3 - math.sqrt(3) / 2, places=12)
        rng = np.random.default_rng(0)  # Monte Carlo cross-check
        pts = rng.uniform(-2, 2, (400_000, 2))
        mc = 16 * np.mean((np.hypot(*pts.T) < 1.3) & (np.hypot(pts[:, 0] - 0.9, pts[:, 1]) < 0.8))
        self.assertAlmostEqual(L(0.9, 1.3, 0.8), mc, delta=0.02)

    def test_trajectories_deterministic_and_typed(self):
        a, b = civ.make_trajectories(40, 3, frames=30), civ.make_trajectories(40, 3, frames=30)
        self.assertTrue(np.array_equal(a["X"], b["X"]))
        self.assertTrue((a["X"][..., 2] > 0).all())
        self.assertEqual(set(np.unique(a["kind"])), {0, 1, 2, 3})

    def test_prefetch_reduces_pan_stall(self):
        t = civ.make_trajectories(200, 5, frames=120)
        pan = t["X"][t["kind"] == 2]
        base = civ.lod_reference(pan, civ.LOD_BASELINE)[:, 0].mean()
        pre = civ.lod_reference(pan, np.array([0.3, 0.2, 0.0, 0.0, 0.0, 0.5]))[:, 0].mean()
        self.assertLess(pre, base)

    def test_vram_ceiling_binds_for_wide_margin(self):
        t = civ.make_trajectories(40, 6, frames=60)
        s = civ.lod_reference(t["X"], np.array([0.0, 0.6, 0.5, 0.0, 1.0, 0.0]))
        self.assertGreater(s[:, 1].mean(), 0.5)


class LodRegimeMinimax(unittest.TestCase):
    """Stage-1: a policy that wins the pooled mean by sacrificing one regime must lose to the baseline."""

    @staticmethod
    def _row(pooled, regimes):
        r = np.zeros(7 + len(civ.TRAJ_TYPES))
        r[civ.COL_POOLED_OBJ] = pooled
        r[civ.COL_REGIME_OBJ] = regimes
        return r

    def test_pooled_win_with_regime_regression_loses(self):
        base = self._row(10.0, [10.0, 10.7, 10.0, 10.0])
        stage0_like = self._row(6.0, [1.0, 19.5, 1.0, 1.0])  # pooled better, zoom_dive 10.7 -> 19.5
        fixed = self._row(3.0, [2.0, 9.0, 2.0, 2.0])
        s = civ.minimax_score(np.stack([base, stage0_like, fixed]), base)
        self.assertGreater(s[1], s[0])
        self.assertLess(s[2], s[0])
        self.assertEqual(int(np.argmin(s)), 2)

    def test_regime_weights_average_each_regime(self):
        kind = np.array([0, 1, 1, 2, 3, 3, 3])
        W = civ.regime_weights(kind)
        np.testing.assert_allclose(W.sum(0), 1.0)
        vals = np.arange(7.0)
        np.testing.assert_allclose(W.T @ vals, [0.0, 1.5, 3.0, 5.0])
        with self.assertRaises(ValueError):
            civ.regime_weights(np.array([0, 1, 2]))

    def test_regime_objective_matches_reference(self):
        t = civ.make_trajectories(48, 9, frames=60)
        th = np.array([0.3, 0.1, -0.1, 0.1, 0.5, 0.2])
        s = civ.lod_reference(t["X"], th)
        mr = civ.regime_weights(t["kind"]).T @ s
        for r in range(len(civ.TRAJ_TYPES)):
            want = civ.lod_objective(s[t["kind"] == r].mean(0), np)
            self.assertAlmostEqual(float(civ.lod_objective(mr[r], np)), float(want), places=9)


class CivCellProjection(unittest.TestCase):
    def test_cell_accumulators_are_opt_in_and_consistent(self):
        cells = civ.derive_cells(_world_or_skip(self))
        E = civ.disaster_events(cells)
        import usaciv_cells as uc  # noqa: PLC0415
        nat, per = uc.replay(cells, E, [0.5] * 5)
        for s in (0, 3):
            ref = civ.civ_reference(cells, [0.5] * 5, E[s])
            np.testing.assert_allclose(nat[s], ref, atol=1e-12)
        self.assertEqual(per.shape, (len(civ.SHOCKS), len(uc.CELL_KEYS), cells["n"]))
        # per-cell disaster loss averages back to the national index
        np.testing.assert_allclose((per[:, 2] * cells["g0"]).mean(1), nat[:, 2], rtol=1e-9)
        st = civ.static_arrays(cells, np, np.float64)
        plain = civ.civ_step(civ.init_state(cells, np, np.float64), E[0, 0], 0.0, np.full(5, 0.5), st, np)
        self.assertNotIn("cell_co2", plain)

    def test_quantise_round_trip(self):
        import base64  # noqa: PLC0415
        import usaciv_cells as uc  # noqa: PLC0415
        v = np.linspace(0.2, 1.8, 500)
        q = np.frombuffer(base64.b64decode(uc.quantise(v, 0.2, 1.8)), np.uint8)
        back = 0.2 + q / 255.0 * 1.6
        self.assertLessEqual(float(np.abs(back - v).max()), 1.6 / 510 + 1e-12)


@unittest.skipUnless(HAVE_JAX, "jax required")
class LodJaxParity(unittest.TestCase):
    def test_float32_scan_matches_float64(self):
        jax = tc.jax_mod()
        one, _ = civ.make_lod_kernel()
        t = civ.make_trajectories(24, 8, frames=120)
        th = np.array([0.4, 0.15, -0.2, 0.2, 0.6, 0.3])
        got = np.asarray(jax.jit(jax.vmap(one, in_axes=(None, 0)))(jax.numpy.asarray(th, jax.numpy.float32),
                                                                   jax.numpy.asarray(t["X"], jax.numpy.float32)), np.float64)
        ref = civ.lod_reference(t["X"], np.asarray(th, np.float32).astype(np.float64))
        rel = np.abs(got - ref) / (np.abs(ref) + 1.0)
        self.assertLessEqual(float(rel.max()), 5e-4)


@unittest.skipUnless(HAVE_JAX and HAVE_SCIPY, "jax + scipy required")
class CivLodPipeline(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        _world_or_skip(cls)
        cls.tmp = Path(tempfile.mkdtemp())
        cfg = civ.parse(["--smoke", "--out-dir", str(cls.tmp)])
        cls.r1 = civ.run(cfg)
        cls.js1 = (cls.tmp / "lodPrefetchPolicy.js").read_text()
        cls.r2 = civ.run(cfg)
        cls.js2 = (cls.tmp / "lodPrefetchPolicy.js").read_text()

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_aa_and_parity(self):
        self.assertTrue(self.r1["civ"]["aa_identical"])
        self.assertTrue(self.r1["lod"]["aa_identical"])
        self.assertTrue(self.r1["civ"]["parity"]["pass"], self.r1["civ"]["parity"])
        self.assertTrue(self.r1["lod"]["parity"]["pass"], self.r1["lod"]["parity"])
        self.assertEqual(self.js1, self.js2)
        self.assertEqual(self.r1["civ"]["status_quo"], self.r2["civ"]["status_quo"])

    def test_pareto_schema(self):
        p = json.loads((self.tmp / "usaciv_pareto_v1.json").read_text())
        self.assertEqual(p["schema"], "gev.usaciv_pareto.v1")
        self.assertLess((self.tmp / "usaciv_pareto_v1.json").stat().st_size, 300_000)
        self.assertEqual(p["source"]["sha256"], civ.USACIV_SHA256)
        self.assertEqual(p["source"]["land_cells"], 4807)
        self.assertEqual(p["horizon"], {"start": 2026, "end": 2050, "steps": 25})
        for r in p["pareto_front"]:
            self.assertEqual(set(r["policy"]), set(civ.POLICY_KEYS))

    def test_js_module_reproduces_golden(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not installed")
        js = self.tmp / "lodPrefetchPolicy.js"
        script = (
            f"import {{ simulateStall, lodDecision, GOLDEN, LOD_POLICY, LOD_BASELINE }} from {json.dumps(js.as_uri())};"
            "let worst = 0;"
            "for (const g of GOLDEN) for (const [p, ex] of [[LOD_POLICY, g.expect_policy], [LOD_BASELINE, g.expect_baseline]]) {"
            " const got = simulateStall(g.frames, p);"
            " for (const k of Object.keys(ex)) worst = Math.max(worst, Math.abs(got[k] - ex[k]) / (Math.abs(ex[k]) + 1)); }"
            "const d = lodDecision({ height: 10, vx: 1, vy: 0, prevLevel: 11 });"
            "if (!(d.requestRadius >= d.visibleRadius)) throw new Error('radius');"
            "console.log(JSON.stringify({ worst }));"
        )
        out = subprocess.run([node, "--input-type=module", "-e", script], capture_output=True, text=True, check=True)
        self.assertLessEqual(json.loads(out.stdout)["worst"], 1e-9)


if __name__ == "__main__":
    unittest.main()
