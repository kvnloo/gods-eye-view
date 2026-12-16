# Spot L4 panel

The parent ledger records the initial experiment (9–11), the ABBA retry
(12) and a separate diagnostic (13). The instructions below reproduce
the retry. Use an isolated guest without a Git checkout. Keep the two
production builds in separate directories.

1. In Boat run `npm ci` and `npm run build` on bab2cc08e and on the candidate
   with the same lockfile and no provider keys. Save their respective
   `dist/` directories as `base/` and `candidate/`. Save the matching
   `server/standalone/vite.config.js` files beside them as `base.config` and
   `candidate.config`. Save the full candidate Git revision in `SCORING_COMMIT`.
2. Check the gate in `../gcp/watchdog.py --validate-launch` for each launch
   attempt. Use the project Spot-only launcher safeguards and a unique run
   prefix. The guest needs the public repository files, installed dependencies,
   Node 24, Chromium, both builds and the configuration files above.
3. Use the hardware probe from `../gcp/remote_bench_runner.sh`. Keep its
   `WORK`, `upload_log`, `GEV_BENCH_ANGLE` and `GEV_BENCH_EXTRA_CHROME_ARGS`.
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

For the separate diagnostic, use another clean guest with the same candidate
build and source `octave_work/synergy/settled.sh` in step 3. The script adds
15 seconds at the corridor before capture. It reads Cesium's own WebGL
renderer and tile readiness in addition to the startup probe. Keep the
eight active measurements separate from the ABBA observations. The extra
wait changes what the test measures and cannot reverse a failed gate.
