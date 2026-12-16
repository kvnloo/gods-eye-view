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
