# Spot L4 panel

Preregistration 9 and amendment 10 are in the parent ledger. This is a
standalone comparison of production builds. Do not use a source checkout as
the guest workspace. Keep the two dist directories independent.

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
   symlink for each run. Both arms initialize WebGL on a blank diagnostic page first. Each measured navigation gets a fresh context, with the original timers and guards.
4. Download the `results/` directory. Run
   `python3 octave_work/synergy/score.py results` in Boat. Cross-check the
   printed commit, the build comparison, the probe and the separately run
   package boundary check. A partial or preempted run is inconclusive.

The two desktop scenarios each have eight observations per cold arm.
The single active profile has eight additional samples at 1920×1080.
FPS is the harness's animation-frame rate during the simulated orbit.
Idle draw rate counts WebGL draws. All images use the harness's synthetic
external tiles. They do not document real-world conditions.
