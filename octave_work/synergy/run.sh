#!/usr/bin/env bash
# In an isolated runner, from repo root. base/ and candidate/ contain the
# pre-built distributions. Store their server/standalone/vite.config.js as
# base.config and candidate.config. Never replace files in a working checkout.
set -euo pipefail
: "${RECEIPTS:?GCS receipt directory required}"
test ! -e .git && test ! -e dist || exit 1
cmp base/index.html candidate/index.html
diff -qr base/assets candidate/assets
sha256sum base/assets/index-*.js candidate/assets/index-*.js
python3 octave_work/synergy/active.py
mkdir results
cp "$WORK/webgl_probe.json" results/
cp SCORING_COMMIT results/
run() {
  local arm=$1 label=$2 profile=$3 scenarios=$4
  ln -sfn "$arm" dist
  cp "$arm.config" server/standalone/vite.config.js
  node "octave_work/$profile.mjs" --scenarios "$scenarios" --seed 20261216 --verbose --screenshot-dir "results/$label" > "results/$label.json"
  jq -e '.ok and (.scenarios|length>0)' "results/$label.json" >/dev/null
  if [[ $profile == active ]]; then
    jq -e '.scenarios[0].probe | (.renderer|contains("NVIDIA")) and (.canvas==[1920,1080])' "results/$label.json" >/dev/null
  fi
  upload_log
}
for block in 1 2 3 4; do
  run base "$block-A1" bench_gev desktop_local,desktop_4g
  run candidate "$block-B1" bench_gev desktop_local,desktop_4g
  run candidate "$block-B2" bench_gev desktop_local,desktop_4g
  run base "$block-A2" bench_gev desktop_local,desktop_4g
  run candidate "$block-active1" active desktop_local
  run candidate "$block-active2" active desktop_local
  gcloud storage cp -r results "$RECEIPTS/" >/dev/null
done
