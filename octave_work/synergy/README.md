# Spot L4 panel

Ledger entries 9–15 and `receipt.json` describe v1. Reproduce that panel
or the original `settled.sh` diagnostic at d1e8426f0. Entries 16–19 cover
the v2 panel. Entry 20 preregisters the same panel for v3 after folding
query routing into the existing static server. Use a separate GPU guest without a checkout and keep both
production builds in independent directories.

1. In Boat run `npm ci` and `npm run build` on bab2cc08e and on the candidate
   with the same lockfile and no provider keys. Save their respective
   `dist/` directories as `base/` and `candidate/`. Save the matching
   `server/standalone/vite.config.js` files beside them as `base.config` and
   `candidate.config`. Copy each arm’s `build/delivery.js` and `build/vite.js`
   to `base.build/` and `candidate.build/` respectively. Save the full candidate Git revision in `SCORING_COMMIT`.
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
