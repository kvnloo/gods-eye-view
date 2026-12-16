#!/usr/bin/env bash
# Stage-0 Cloud TPU canary: ordered approved-US Spot TPU fallback list, <=60 min, <=$5.
#
#   octave_work/tpu/launch_tpu_stage0.sh            # live run
#   octave_work/tpu/launch_tpu_stage0.sh --dry-run  # build + print the plan, create nothing
#
# Flow (no SSH needed): the host uploads a code+data bundle to GCS. The guest startup-script arms
# `shutdown -h +60`, installs jax[tpu], proves jax.devices(), runs HUM-15 (2A) and USACiv/LOD (2C),
# uploads results + a DONE marker and halts. The host polls GCS, downloads into
# octave_work/tpu/results/, and its EXIT trap deletes the TPU unconditionally in every zone tried.
#
# Safety: this script only ever creates, describes or deletes the single TPU named $TPU_NAME, only in the
# allow-listed zones below, only as --spot. It never lists-and-acts on other VMs/TPUs, never touches
# Cloud NAT. Banned: europe-west4-*, us-east5-*, us-west4-* (sci-fi AB-03 trap zones) and on-demand.
set -euo pipefail

PROJECT="kraj-gpu-credits"
TPU_NAME="gev-opt-s0-tpu"
# zone|accelerator|runtime|chips|USD per chip-hr (Spot, sci-fi BENCHMARK_IAC.md live Billing Catalog 2026-12-15).
# Tried in order; first Spot capacity wins. Zones are the sci-fi preflight allow-list
# (us-central1-a, us-east1-d, us-south1-a); us-west4-a / us-central1-b are refused by that preflight.
CANDIDATES=(
  "us-south1-a|v6e-4|v2-alpha-tpuv6e|4|0.460"
  "us-east1-d|v6e-4|v2-alpha-tpuv6e|4|0.604"
  "us-central1-a|v5litepod-4|v2-alpha-tpuv5-lite|4|0.377"
  "us-south1-a|v5litepod-1|v2-alpha-tpuv5-lite|1|0.831"
  "us-east1-d|v6e-1|v2-alpha-tpuv6e|1|0.604"
  "us-central1-a|v5litepod-1|v2-alpha-tpuv5-lite|1|0.377"
)
HARD_CAP_MIN=60
POLL_DEADLINE_MIN=55
BUDGET_USD="5.00"
BUCKET="gs://kraj-gpu-credits-phase0"
XLA_CACHE="${BUCKET}/xla-cache"
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)"
RUN_URI="${BUCKET}/gev-opt/tpu-stage0/${RUN_ID}"
ONLY="${ONLY_CANDIDATE:-}"   # optional "zone|accel" filter, e.g. ONLY_CANDIDATE=us-east1-d|v6e-4

DRY_RUN=0
[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=1

case "$TPU_NAME" in gev-opt-*) ;; *) echo "refusing TPU name $TPU_NAME" >&2; exit 2 ;; esac
for c in "${CANDIDATES[@]}"; do
  IFS='|' read -r z a _ _ pr <<<"$c"
  case "$z" in us-south1-a|us-east1-d|us-central1-a) ;; *) echo "refusing zone $z" >&2; exit 2 ;; esac
  case "$a" in v6e-1|v6e-4|v5litepod-1|v5litepod-4) ;; *) echo "refusing accelerator $a" >&2; exit 2 ;; esac
  python3 -c 'import sys; sys.exit(0 if float(sys.argv[1]) * 4 * 1.0 <= 5.0 else 1)' "$pr" || { echo "price cap fail $c" >&2; exit 2; }
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RESULTS="${HERE}/results"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/gev-tpu-stage0.XXXXXX")"
WORLD_CACHE="${HERE}/.cache/usaciv_world_442ee79.json"
WORLD_SHA="$(python3 -c 'import sys; sys.path.insert(0, sys.argv[1]); import usaciv_lod_jax as m; print(m.USACIV_SHA256)' "$HERE")"

log() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }

# ---- bundle ---------------------------------------------------------------------------------
if [[ ! -f "$WORLD_CACHE" ]]; then
  python3 -c 'import sys; sys.path.insert(0, sys.argv[1]); import usaciv_lod_jax as m; m.load_world()' "$HERE"
fi
got_sha="$(shasum -a 256 "$WORLD_CACHE" | cut -d' ' -f1)"
[[ "$got_sha" == "$WORLD_SHA" ]] || { echo "world.json sha mismatch: $got_sha" >&2; exit 3; }
mkdir -p "$WORK/bundle/.cache"
cp "$HERE"/tpu_common.py "$HERE"/hum15_relief_jax.py "$HERE"/usaciv_lod_jax.py "$WORK/bundle/"
cp "$WORLD_CACHE" "$WORK/bundle/.cache/"
tar -C "$WORK/bundle" -czf "$WORK/bundle.tgz" .

# ---- guest startup script ---------------------------------------------------------------------
cat >"$WORK/startup.sh" <<'GUEST'
#!/bin/bash
# Runs as root on the TPU VM. Halts the VM on every exit path.
shutdown -h +60 "gev-opt stage-0 hard cap" || true
RUN_URI="__RUN_URI__"
XLA_CACHE="__XLA_CACHE__"
W=/opt/gev; mkdir -p "$W/out" "$W/xla"; cd "$W"
exec > >(tee -a "$W/out/guest.log") 2>&1
set -x
finish() {
  rc=$?
  echo "{\"exit_code\": $rc, \"utc\": \"$(date -u +%FT%TZ)\"}" > "$W/out/DONE.json"
  kill "${HB:-0}" 2>/dev/null || true
  gcloud storage rsync "$W/xla" "$XLA_CACHE" --recursive --quiet || true
  gcloud storage cp -r "$W/out/*" "$RUN_URI/out/" --quiet || true
  gcloud storage cp "$W/out/DONE.json" "$RUN_URI/DONE.json" --quiet || true
  shutdown -h now
}
trap finish EXIT
( while sleep 60; do gcloud storage cp "$W/out/guest.log" "$RUN_URI/out/guest.log" --quiet >/dev/null 2>&1; done ) &
HB=$!
T0=$(date +%s)
gcloud storage cp "$RUN_URI/bundle.tgz" "$W/" && tar -C "$W" -xzf "$W/bundle.tgz"
gcloud storage rsync "$XLA_CACHE" "$W/xla" --recursive --quiet || true
# Pinned modern Python via uv (same major JAX as the laptop tests); system pip as fallback.
PY=""
if curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/opt/uv sh; then
  /opt/uv/uv venv -p 3.12 "$W/venv" && /opt/uv/uv pip install -p "$W/venv/bin/python" "jax[tpu]" numpy scipy && PY="$W/venv/bin/python"
fi
if [ -z "$PY" ]; then
  python3 -m pip install -q "jax[tpu]" scipy -f https://storage.googleapis.com/jax-releases/libtpu_releases.html && PY=python3
fi
echo "install_s=$(( $(date +%s) - T0 ))" > "$W/out/phase_times.txt"
export JAX_COMPILATION_CACHE_DIR="$W/xla" JAX_PERSISTENT_CACHE_MIN_COMPILE_TIME_SECS=0
"$PY" -c 'import jax, json; d = jax.devices(); print(d); json.dump({"devices": [str(x) for x in d], "device_kind": d[0].device_kind, "backend": jax.default_backend(), "count": len(d), "jax": jax.__version__}, open("out/devices.json", "w"), indent=1)'
"$PY" -c 'import json, sys; d = json.load(open("out/devices.json")); sys.exit(0 if d["backend"] == "tpu" and d["count"] == __CHIPS__ else 7)'
T1=$(date +%s)
"$PY" hum15_relief_jax.py --out-dir out
echo "hum15_s=$(( $(date +%s) - T1 ))" >> "$W/out/phase_times.txt"
T2=$(date +%s)
"$PY" usaciv_lod_jax.py --cache-dir .cache --out-dir out
echo "usaciv_lod_s=$(( $(date +%s) - T2 ))" >> "$W/out/phase_times.txt"
GUEST

render_startup() { # $1 = chips
  sed -e "s#__RUN_URI__#${RUN_URI}#" -e "s#__XLA_CACHE__#${XLA_CACHE}#" -e "s#__CHIPS__#$1#" "$WORK/startup.tmpl" >"$WORK/startup.sh"
}
mv "$WORK/startup.sh" "$WORK/startup.tmpl"

create_cmd() { # zone accel runtime
  CREATE=(gcloud compute tpus tpu-vm create "$TPU_NAME" --project="$PROJECT" --zone="$1"
    --accelerator-type="$2" --version="$3" --spot --internal-ips
    --scopes=https://www.googleapis.com/auth/cloud-platform
    --labels=sprint=gev-opt,owner=kvnloo,budget-cap=500,ttl-min=${HARD_CAP_MIN}
    --metadata-from-file=startup-script="$WORK/startup.sh")
}

if (( DRY_RUN )); then
  log "DRY RUN: bundle $(du -h "$WORK/bundle.tgz" | cut -f1), run uri $RUN_URI"
  for c in "${CANDIDATES[@]}"; do
    IFS='|' read -r z a rt chips pr <<<"$c"
    render_startup "$chips"; create_cmd "$z" "$a" "$rt"
    bash -n "$WORK/startup.sh" || exit 1
    printf '%s  ~$%.3f/hr  ' "$c" "$(python3 -c 'import sys; print(float(sys.argv[1])*int(sys.argv[2]))' "$pr" "$chips")"
    printf '%q ' "${CREATE[@]}"; echo
  done
  log "guest script syntax ok"
  rm -rf "$WORK"
  exit 0
fi

# ---- live -------------------------------------------------------------------------------------
TRIED_ZONES=()   # zones where THIS script ran a create (pre-checked clean) -> delete $TPU_NAME there on exit
ACTIVE_ZONE=""; ACTIVE_ACCEL=""; ACTIVE_PRICE_HR=""; CREATED_AT=""
tpu_delete() { gcloud compute tpus tpu-vm delete "$TPU_NAME" --project="$PROJECT" --zone="$1" --quiet >/dev/null 2>&1; }
cleanup() {
  rc=$?
  set +e
  for z in "${TRIED_ZONES[@]:-}"; do
    [[ -n "$z" ]] || continue
    log "cleanup: deleting $TPU_NAME in $z (unconditional)"
    tpu_delete "$z"
    for _ in 1 2 3 4 5 6; do
      gcloud compute tpus tpu-vm describe "$TPU_NAME" --project="$PROJECT" --zone="$z" >/dev/null 2>&1 || break
      sleep 20; tpu_delete "$z"
    done
  done
  if [[ -n "$CREATED_AT" ]]; then
    secs=$(( $(date +%s) - CREATED_AT ))
    python3 - "$secs" "$ACTIVE_PRICE_HR" "$ACTIVE_ZONE" "$ACTIVE_ACCEL" "$RESULTS/spend.json" <<'PY'
import json, sys
s, p = int(sys.argv[1]), float(sys.argv[2])
json.dump({"zone": sys.argv[3], "accelerator": sys.argv[4], "tpu_billed_window_s": s, "price_per_hr": p,
           "est_usd": round(s / 3600 * p, 4), "price_basis": "sci-fi Billing Catalog Spot rate, estimated not billing-verified"},
          open(sys.argv[5], "w"), indent=1)
print(f"spend: {s}s x ${p}/hr = ${s / 3600 * p:.3f}")
PY
  fi
  for z in "${TRIED_ZONES[@]:-}"; do
    [[ -n "$z" ]] || continue
    left="$(gcloud compute tpus tpu-vm list --project="$PROJECT" --zone="$z" --filter='name~^gev-opt-' --format='value(name)' 2>/dev/null | wc -l | tr -d ' ')"
    log "gev-opt-* TPUs left in $z: $left"
  done
  rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT INT TERM HUP

mkdir -p "$RESULTS"
gcloud storage cp "$WORK/bundle.tgz" "$RUN_URI/bundle.tgz" --quiet

CREATE_ATTEMPTS="${CREATE_ATTEMPTS:-2}"      # per candidate
CREATE_BACKOFF_S="${CREATE_BACKOFF_S:-45}"
for c in "${CANDIDATES[@]}"; do
  IFS='|' read -r ZONE ACCEL RUNTIME CHIPS PRICE <<<"$c"
  [[ -z "$ONLY" || "$ONLY" == "$ZONE|$ACCEL" ]] || continue
  if gcloud compute tpus tpu-vm describe "$TPU_NAME" --project="$PROJECT" --zone="$ZONE" >/dev/null 2>&1; then
    log "$TPU_NAME already exists in $ZONE; skipping candidate (never reuse/delete)"; continue
  fi
  [[ " ${TRIED_ZONES[*]:-} " == *" $ZONE "* ]] || TRIED_ZONES+=("$ZONE")
  render_startup "$CHIPS"; create_cmd "$ZONE" "$ACCEL" "$RUNTIME"
  ok=0
  for attempt in $(seq 1 "$CREATE_ATTEMPTS"); do
    log "creating $TPU_NAME ($ACCEL spot) in $ZONE attempt $attempt/$CREATE_ATTEMPTS; run $RUN_URI"
    CREATED_AT=$(date +%s)
    if "${CREATE[@]}" --quiet 2>"$WORK/create.err"; then ok=1; break; fi
    tail -n 6 "$WORK/create.err" >&2
    tpu_delete "$ZONE" || true
    grep -qiE 'no more capacity|resource_exhausted|stockout|code": 8|does not have enough resources|quota' "$WORK/create.err" || { log "non-capacity error; next candidate"; break; }
    (( attempt < CREATE_ATTEMPTS )) && sleep "$CREATE_BACKOFF_S"
  done
  (( ok )) && break
  CREATED_AT=""
done
[[ -n "$CREATED_AT" ]] || { log "no approved Spot candidate had capacity"; exit 6; }
ACTIVE_PRICE_HR="$(python3 -c 'import sys; print(round(float(sys.argv[1])*int(sys.argv[2]),4))' "$PRICE" "$CHIPS")"
ACTIVE_ZONE="$ZONE"; ACTIVE_ACCEL="$ACCEL"
log "created $ACCEL in $ZONE after ${attempt} attempt(s) (~\$${ACTIVE_PRICE_HR}/hr); polling for DONE"

deadline=$(( CREATED_AT + POLL_DEADLINE_MIN * 60 )); miss=0
while :; do
  if gcloud storage ls "$RUN_URI/DONE.json" >/dev/null 2>&1; then log "DONE marker present"; break; fi
  if state="$(gcloud compute tpus tpu-vm describe "$TPU_NAME" --project="$PROJECT" --zone="$ZONE" --format='value(state)' 2>"$WORK/describe.err")"; then
    miss=0
    case "$state" in PREEMPTED|TERMINATED) log "TPU state $state before DONE"; break ;; esac
  elif grep -qiE 'not found|404' "$WORK/describe.err"; then
    miss=$((miss + 1)); log "describe says NOT_FOUND ($miss/3)"
    (( miss >= 3 )) && { log "TPU gone before DONE"; break; }
  else
    log "transient describe error (ignored): $(head -c 160 "$WORK/describe.err" | tr '\n' ' ')"
  fi
  (( $(date +%s) > deadline )) && { log "poll deadline hit"; break; }
  sleep 30
done
sleep 10
gcloud storage cp -r "$RUN_URI/out/*" "$RESULTS/" --quiet || true
gcloud storage cp "$RUN_URI/DONE.json" "$RESULTS/DONE.json" --quiet || true
echo "$RUN_URI" >"$RESULTS/run_uri.txt"
log "results in $RESULTS"
python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(d["exit_code"])' "$RESULTS/DONE.json"
