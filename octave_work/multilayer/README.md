# Multilayer 60 fps comparison

A/B harness for the overlapping live layers (flights, ships, SGP4 satellites, events, cameras, road traffic and flow) driven through the production Cesium draw port.

- `../bench_multilayer.mjs` runs Chrome for Testing on a hardware-composited GPU and writes one JSON row per run.
- `scene.js` is the deterministic scene: 120 orbit frames, 3000 aircraft, 800 ships, 1500 SGP4 satellites (103 visible), 250 quakes, 250 cameras, 1000 traffic dots and 600 flow roads.
- `score.py` reduces the rows to a verdict.

```sh
node octave_work/bench_multilayer.mjs run A B                  # four-waypoint panel
DENSE_ROADS=1 node octave_work/bench_multilayer.mjs run A B    # dense panel: 600 roads x 80 waypoints, 7400 rendered rows
python3 octave_work/multilayer/score.py runs.jsonl
```

Design: 8 blocks of A,B,B,A (32 rows), paired t 95% interval on A minus B, exact one-sided sign-flip over 256 assignments. The primary inference is `orbit_p95`. A is the control `bab2cc08e`, B is this branch. Preregistration is ledger seq 9 in `octave_work/LEDGER.jsonl`, with amendments 10 and 11.

KEEP needs all of: p95 cut of at least 40% (toward 20 ms or less), long-task total cut of at least 50%, every B heap at most 150 MiB, idle at most 3 GPU draws per second, matching rendered and visible counts, no console or page errors.

## Recorded comparisons

All on a Spot NVIDIA L4 (g2-standard-8), ANGLE gl-egl, compositing asserted, 1920x1080, n=8 ABBA. Visible counts are identical in both arms: flights 3000, ships 800, traffic 1000, satellites 103 of 1500, events 250, cameras 250, flow 400, jam 200. No console or page errors. Raw rows are in `gs://kraj-gpu-credits-phase0/gev-opt/receipts/gev-opt-s6-<run>/runs.jsonl` and each result is a ledger record.

### Four-waypoint panel (the preregistered workload): DISCARD

The control already runs near 60 Hz here, so the 40% p95 cut and the 50% long-task cut cannot be reached by any code change. B still improves the tail.

Final B (`fourwp4`):

| metric             | A       | B      | A minus B, 95% CI | p (one-sided) |
| ------------------ | ------- | ------ | ----------------- | ------------- |
| orbit p50 ms       | 16.687  | 16.700 | -0.032 to 0.007   | 0.94          |
| orbit p95 ms       | 19.094  | 16.925 | 1.724 to 2.613    | 0.0039        |
| orbit p99 ms       | 33.750  | 25.056 | 6.996 to 10.391   | 0.0039        |
| long task total ms | 5.125   | 0      | -6.994 to 17.244  | 0.5           |
| JS heap MiB        | 125.318 | 64.670 | 58.367 to 62.930  | 0.0039        |
| idle GPU draws/s   | 3       | 3      | 0                 | 1.0           |

p95 cut 11.4%. Failed guard: p95 (and the long-task cut, which has nothing to cut).

### Dense panel (post-hoc stress test): misses one gate

Added after the four-waypoint control proved to be near 60 Hz. 80 waypoints per road, 7400 rendered rows. It is not the preregistered workload, so treat it as supporting evidence only.

Final B (`dense4`):

| metric             | A       | B       | A minus B, 95% CI  | p (one-sided) |
| ------------------ | ------- | ------- | ------------------ | ------------- |
| orbit p50 ms       | 16.681  | 16.700  | -0.050 to 0.012    | 0.91          |
| orbit p95 ms       | 53.794  | 16.863  | 33.032 to 40.831   | 0.0039        |
| orbit p99 ms       | 123.119 | 24.400  | 80.643 to 116.794  | 0.0039        |
| long task total ms | 576.0   | 0       | 514.818 to 637.182 | 0.0039        |
| JS heap MiB        | 404.608 | 151.922 | 200.535 to 304.837 | 0.0039        |
| idle GPU draws/s   | 3       | 3       | 0                  | 1.0           |

p95 cut 68.6%, long tasks gone, idle at the 3 Hz floor. The one failed guard is the heap: B reads 151.9 MiB against the 150 MiB limit. The reading is `performance.memory.usedJSHeapSize` after the 120-frame loop, so it measures uncollected allocation. A HeapProfiler run on the L4 put the live heap at about 40 MiB after GC. What remains is mostly Cesium internals and the harness's own satellite code. The gate was not redefined, so the verdict stays discard.

### Earlier B builds

| run        | panel         | B      | p95 A to B (ms)  | long task A to B (ms) | heap A to B (MiB) | failed guards   |
| ---------- | ------------- | ------ | ---------------- | --------------------- | ----------------- | --------------- |
| `mxqepu4e` | four-waypoint | first  | 19.188 to 16.913 | 0 to 0                | 124.4 to 68.5     | p95, long tasks |
| `mxqf2uib` | dense         | first  | 45.125 to 16.838 | 536.6 to 0            | 435.0 to 165.9    | heap            |
| `dense2`   | four-waypoint | second | 18.994 to 16.913 | 0 to 0                | 126.7 to 64.9     | p95, long tasks |
| `dense3`   | dense         | second | 53.644 to 16.906 | 568.1 to 0            | 405.9 to 151.9    | heap            |

`dense2` was meant to be a dense run, but the clone had lost the dense harness, so it ran the four-waypoint panel. It is recorded as what it was.
