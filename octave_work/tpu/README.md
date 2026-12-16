# Stage-0 TPU kernels (v5litepod-4 canary)

Dense JAX/XLA workloads (`jit` + `vmap` + `pmap` across all 4 TPU v5e chips). There is no Chromium or Node on the TPU.
Inputs are T0 only: synthetic worlds plus the pinned public USACiv `world.json`
(`kvnloo/usaciv@442ee79`, sha256 checked).

| File | What it does |
| --- | --- |
| `hum15_relief_jax.py` | **2A**: HUM-15 minimax-regret relief pre-positioning for the Idai, Bhote Koshi and Sudan theaters. It compares three arms: A (greedy nearest), B (nominal plan) and C (JAX minimax-regret). C trains on 4,096 correlated-outage worlds and is scored on 1,000 held-out worlds. Every held-out world is checked by an independent float64 scipy/HiGHS verifier, which must report 0 violations. Writes `relief_policy_v1.json` (<200 KB) and `claim_bundle.v1.json`. |
| `usaciv_lod_jax.py` | **2C**: a 25-year USACiv policy sweep (Sobol policies × 4 climate shocks, run per hex cell with `lax.scan`). Reports worlds/sec and float64 parity (`max_abs_diff <= 1e-5`), and writes the Pareto advisor `usaciv_pareto_v1.json` (<300 KB). Also a LOD/prefetch governor tuned on 10k camera trajectories, which writes `lodPrefetchPolicy.js` (an ES module with golden vectors). |
| `tpu_common.py` | Device report, sharding, timing, deterministic JSON and `claim_bundle.v1`. |
| `test_tpu_kernels.py` | CPU tests: float64 invariants, A/A determinism, schemas, parity, and JS golden replay. Under plain `python3` the JAX and scipy tests skip; use a venv with `jax scipy` to run them all. |
| `launch_tpu_stage0.sh` | The live canary. It creates `gev-opt-s0-tpu-v5e4` only, as a spot TPU in `us-south1-a`. The guest runs `shutdown -h +60`, and a host `trap` deletes the TPU on every exit path. The XLA cache lives at `gs://kraj-gpu-credits-phase0/xla-cache/gev-opt-v5e4/`. Run artifacts go to `gs://kraj-gpu-credits-phase0/gev-opt/tpu-stage0/<run>/` and are then copied into `results/`. |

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
