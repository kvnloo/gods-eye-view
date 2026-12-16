# Four-chip TPU kernels

Dense JAX/XLA workloads (`jit` + `vmap` + `pmap` across all four TPU chips). There is no Chromium or Node on the TPU.
Inputs are T0 only: synthetic worlds plus the pinned public USACiv `world.json`
(`kvnloo/usaciv@442ee79`, sha256 checked).

| File | What it does |
| --- | --- |
| `hum15_relief_jax.py` | **2A**: HUM-15 minimax-regret relief pre-positioning for the Idai, Bhote Koshi and Sudan theaters. It compares three arms: A (greedy nearest), B (nominal plan) and C (JAX minimax-regret). C trains on 4,096 correlated-outage worlds and is scored on 1,000 held-out worlds. Every held-out world is checked by an independent float64 scipy/HiGHS verifier, which must report 0 violations. Writes `relief_policy_v1.json` (<200 KB) and `claim_bundle.v1.json`. |
| `usaciv_lod_jax.py` | **2C**: a 25-year USACiv policy sweep (Sobol policies × 4 climate shocks, run per hex cell with `lax.scan`). Reports worlds/sec and float64 parity (`max_abs_diff <= 1e-5`), and writes the Pareto advisor `usaciv_pareto_v1.json` (<300 KB). Also a LOD/prefetch governor tuned on 10k camera trajectories, which writes `lodPrefetchPolicy.js` (an ES module with golden vectors). |
| `tpu_common.py` | Device report, sharding, timing, deterministic JSON and `claim_bundle.v1`. |
| `test_tpu_kernels.py` | CPU tests: float64 invariants, A/A determinism, schemas, parity, and JS golden replay. Under plain `python3` the JAX and scipy tests skip; use a venv with `jax scipy` to run them all. |
| `launch_tpu_stage0.sh` | The default queued launcher tries Spot v6e-4 in Dallas and v5litepod-4 in Iowa. It validates each candidate with the watchdog and verifies teardown twice. |

```bash
python3 -m unittest octave_work/tpu/test_tpu_kernels.py        # CPU, 4 fake devices
python3 octave_work/tpu/hum15_relief_jax.py --smoke             # seconds
octave_work/tpu/launch_tpu_stage0.sh --dry-run                  # plan only
```

The claim bundles are layer L0: simulation output on synthetic or public inputs. They are not field observations or safety claims.

### Stage 1 browser check

The default streaming options remain the control. `?lodArm=tpu` selects the
experimental mapping. It caps screen-space error at the control value so a
negative model bias cannot buy a faster result by reducing detail.

Build once with `GOOGLE_MAPS_API_KEY=bench-key CESIUM_ION_TOKEN="" npm run build`.
Use the same dist for both arms. On a Spot L4 with hardware Chromium configured,
run `python3 octave_work/gcp/lod_abba.py --dist dist --out dive.jsonl`.
When serving a prebuilt dist on loopback, set `GEV_BENCH_STATIC_PORT` to its port.
The runner writes raw measurements to a new file. It stops if two independent
control measurements differ by more than 3% of their mean. It then runs eight
ABBA blocks with a fresh browser per observation.

The synthetic 8K scenario moves 0.05 degrees east and dives from 1,500 m to
250 m over 1.5 seconds. `tile_miss_stall_ms` sums intervals between draws for
which the preceding draw reported incomplete Cesium tile loading. It measures
unmet tile demand, including background refinement. It does not measure blocked
main-thread time. Each paired view must settle on the same level-9 geometry
at the same resolution with no extra blank frames or higher screen-space
error. Every channel of the settled 128 by 72 scene thumbnail must agree
within one 8-bit rounding step. A 12% reduction in mean stall is required.
Keep the simulator and browser verdicts separate.

### Four-chip Stage 1 results

Run the verifier from the repository root using the original files in
`results-stage1`. The runtime copy of the policy has Prettier formatting.
A renderer test compares its parameters with the receipt.

```sh
python3 octave_work/tpu/verify_stage0_receipts.py \
  --results-dir octave_work/tpu/results-stage1 --expected-chips 4 \
  --require-tpu --expected-run-id s1-2c-1501-38ae
```

All ten checks passed on a Spot v6e-4. The worst held-out regime was
`zoom_dive`. Its objective fell from 10.677443 to 1.494084 with 0.298258
levels of simulated quality loss. Pooled simulated stall fell from 15.665101
to 1.079476 ms/frame across 2,000 held-out trajectories. USACiv evaluated
8,192 worlds across 4,807 land cells and 25 years at 35,052 worlds/s.
Of 2,048 policies tested under four shocks, 306 were feasible and 45 were on the Pareto front.

The KEEP in ledger entry 12 applies only to simulation. Two fresh browser
controls measured 2,511.6 and 3,884.2 ms on the L4. Their 42.92% difference
exceeded the 3% limit and stopped certification before the first comparison.
The separate diagnostic in entry 14 cannot promote the policy.

[The L4 diagnostic receipt](../gcp/stage1_lod_receipt.json) contains the
observations in collection order. Each consecutive group of four is one
control / TPU / TPU / control block. The mean time with unmet tile demand
was 3,099.45625 ms on control and 3,700.11250 ms on the experimental arm
(19.38% higher). Only one of eight blocks favored the experimental arm.
All 32 runs settled on the same 24 level-9 tiles at 7680 × 4320 with SSE 16
and no blank frames. The largest difference in the 16 paired thumbnails
was one code point per channel. These checks cover the settled view and
blank frames. They cannot establish visual equivalence throughout motion.

The control drift makes the timing comparison descriptive only. Keep
`?lodArm=tpu` experimental. The browser mapping uses a subset of the model
parameters and does not reproduce the simulated stall reduction.
