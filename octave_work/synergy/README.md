# Spot L4 panel

Ledger entries 9–15 and `receipt.json` describe v1. Reproduce that panel
or the original `settled.sh` diagnostic at d1e8426f0. Entries 16–19 cover
the v2 panel. Entries 20–21 cover the same panel for v3 after folding
query routing into the existing static server. Use a separate GPU guest
without a checkout and keep both production builds in independent directories.

1. In Boat run `npm ci` and `npm run build` on bab2cc08e and on the candidate
   with the same lockfile and no provider keys. Save their respective
   `dist/` directories as `base/` and `candidate/`. Save the matching
   `server/standalone/vite.config.js` files beside them as `base.config` and
   `candidate.config`. Copy each arm’s `build/delivery.js` and `build/vite.js`
   to `base.build/` and `candidate.build/` respectively. Save the full
   candidate Git revision in `SCORING_COMMIT`.
2. Check the gate in `../gcp/watchdog.py --validate-launch` for each launch
   attempt. Use the project Spot-only launcher safeguards and a unique run
   prefix. The guest needs the public repository files, installed dependencies,
   Node 24, Chromium, both builds and the configuration files above.
3. Use the hardware probe from `../gcp/remote_bench_runner.sh`. Keep its
   `WORK` and `upload_log`. The panel selects ANGLE EGL for both arms and
   verifies hardware compositing in every browser. The startup probe alone
   can still report Vulkan with CPU readback.
   Set `RECEIPTS` to the run's GCS directory. From the isolated guest root
   containing the unpacked repository files, source
   `octave_work/synergy/run.sh` after the probe in place of guest builds.
   The script swaps the preview server configuration as well as the dist
   symlink for each run. Both arms initialize WebGL on a blank diagnostic
   page first. Each measured navigation gets a fresh context with the
   original timers and guards.
4. Download the `results/` directory. Run
   `python3 octave_work/synergy/score.py results` in Boat. Cross-check the
   printed commit, the build comparison, the probe and the separately run
   package boundary check. A partial or preempted run is inconclusive.

The two desktop scenarios each have eight observations per cold arm.
The single active profile has eight additional samples at 1920×1080.
FPS is the harness's animation-frame rate during the simulated orbit.
Idle draw rate counts WebGL draws. All images use the harness's synthetic
external tiles. They do not document real-world conditions.

## What the probes measure

The ArcGIS provider learns what to discard from the top-left tile at maximum
zoom. On the keyless World Imagery service in this build that reference is
`/tile/23/0/0`. The original interceptor returned the exact same bytes for
that reference and every visible tile. V2 supplies a transparent no-data
reference in **both** arms. Every other tile, the central 60% luminance and
color test, drag path, wheel deltas, 800 ms inertia grace and 1.5 s idle
window are unchanged. Active capture waits up to 15 seconds for tile readiness
and records the actual wait. Timeout cannot turn a blank image into a pass.

The original ten application views must mount before welcome is dismissed.
After dismissal its Vue host stays mounted and renders no children. The desk
has its own Vue host. Check all eleven host identities, ten nonempty views,
two rendered site primitives, a corridor, five evidence tiers, panel bounds,
actual camera movement and the renderer on Cesium's own WebGL2 canvas.
A renderer string from a blank page alone cannot certify the workload.

## Results

Both follow-ups are **discard** under the preregistered rules. See
`receipt-v2.json` and `receipt-v3.json` for all 16 active and 64 cold
observations, with the GCS directories for the original PNGs and raw JSON.

- V2 passed all eight active runs. The local and 4G cold medians rose by
  54.70 and 18.90 ms respectively.
- V3 reused the static server's parsed URL, eliminating a separate
  middleware pass. The local cold median rose by 13.35 ms and 4G fell by
  52.45 ms. The first orbit had one interval above 33.4 ms, a 183.4 ms
  p99 and 54.4 FPS. The other seven reached at least 59.4 FPS. The
  available traces do not isolate the cause of that long frame.
- Both builds preserved the default HTML and assets byte for byte. V3's
  four local block mean differences ranged from −41.85 to +95.80 ms.
  This spread does not establish a causal effect of query parsing.

The diagnostics in the v2 GCS directory separate three effects. Waiting
15 seconds with the old fixture still left a blank canvas. The flight
layers continued to request frames after welcome closed. With the new
geometry and fixture, ANGLE Vulkan still reported software compositing
and WebGL readback at 7.7 FPS. Hardware-composited EGL reached 59.4 FPS
on the same guest. Shortening camera coasting moved the last observed
draw from 882 ms to 400 ms after input. These measurements combine
application and test environment changes. They do not predict a universal
speedup for users already running hardware-composited browsers.
