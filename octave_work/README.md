# Octave-X harness for God's Eye View performance work

Drives performance optimization through Octave-X (stdlib-only Python 3.11+). Candidates are text bundles
(`bundle.py`): the overlay of the working tree over the pinned base commit. Every evaluation builds the candidate in
isolation (`npm run build` + `check:boundaries`) and benchmarks it with `bench_gev.mjs` in a fresh Chromium. Guards
(`guards.json`) and the cut list (`cutlist.json`) reject benchmark tampering. Ledger state lives in `ledger/`
(git-ignored).

Run from the repo root:

```sh
export GEV_BENCH_NO_SANDBOX=1   # Chromium's sandbox cannot start under a nested macOS seatbelt

python3 octave_work/run_octave.py selftest                        # rules, controls, reducer, splits, guards (44 checks)
python3 octave_work/run_octave.py genesis                         # admit the pinned stock commit
python3 octave_work/run_octave.py aa [--blocks N]                 # genesis-vs-genesis ABBA null calibration
python3 octave_work/run_octave.py eval-current --name LABEL       # ABBA of the working tree against the champion
python3 octave_work/run_octave.py compare --baseline genesis --candidate LABEL   # head-to-head ABBA
python3 octave_work/run_octave.py certify --name LABEL            # one-shot held-out cert panel on the champion
python3 octave_work/run_octave.py status

node octave_work/bench_photoreal.mjs --label NAME --dist DIR --scenario 8k                    # photorealistic 3D Tiles streaming benchmark (desktop|8k)
```

`certify` has a single attempt per panel by design.
