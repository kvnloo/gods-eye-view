#!/usr/bin/env bash
# Stage-0 Cloud TPU canary: v5litepod-4 (4x TPU v5e) in us-south1-a, spot, <=60 min, <=$2.
#
#   octave_work/tpu/launch_tpu_stage0.sh            # live run
#   octave_work/tpu/launch_tpu_stage0.sh --dry-run  # build + print the plan, create nothing
#
# Flow (no SSH needed): the host uploads a code+data bundle to GCS. The guest startup-script arms
# `shutdown -h +60`, installs jax[tpu], proves jax.devices(), runs HUM-15 (2A) and USACiv/LOD (2C),
# uploads results + a DONE marker and halts. The host polls GCS, downloads into
# octave_work/tpu/results/, and its EXIT trap deletes the TPU unconditionally.
#
# Safety: this script only ever creates, describes or deletes the single TPU named $TPU_NAME.
# It never lists-and-acts on other VMs/TPUs, never touches Cloud NAT, and never uses another zone.
set -euo pipefail

PROJECT="kraj-gpu-credits"
ZONE="us-south1-a"
TPU_NAME="gev-opt-s0-tpu-v5e4"
ACCEL="v5litepod-4"
RUNTIME="v2-alpha-tpuv5-lite"
PRICE_PER_HR="1.508"
HARD_CAP_MIN=60
POLL_DEADLINE_MIN=55
BUCKET="gs://kraj-gpu-credits-phase0"
XLA_CACHE="${BUCKET}/xla-cache/gev-opt-v5e4"
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)"
RUN_URI="${BUCKET}/gev-opt/tpu-stage0/${RUN_ID}"

DRY_RUN=0
[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=1

case "$ZONE" in us-south1-a) ;; *) echo "refusing zone $ZONE" >&2; exit 2 ;; esac
case "$TPU_NAME" in gev-opt-*) ;; *) echo "refusing TPU name $TPU_NAME" >&2; exit 2 ;; esac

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
"$PY" -c 'import json, sys; d = json.load(open("out/devices.json")); sys.exit(0 if d["backend"] == "tpu" and d["count"] == 4 else 7)'
T1=$(date +%s)
"$PY" hum15_relief_jax.py --out-dir out
echo "hum15_s=$(( $(date +%s) - T1 ))" >> "$W/out/phase_times.txt"
T2=$(date +%s)
"$PY" usaciv_lod_jax.py --cache-dir .cache --out-dir out
echo "usaciv_lod_s=$(( $(date +%s) - T2 ))" >> "$W/out/phase_times.txt"
GUEST
sed -i.bak -e "s#__RUN_URI__#${RUN_URI}#" -e "s#__XLA_CACHE__#${XLA_CACHE}#" "$WORK/startup.sh"

CREATE=(gcloud compute tpus tpu-vm create "$TPU_NAME" --project="$PROJECT" --zone="$ZONE"
  --accelerator-type="$ACCEL" --version="$RUNTIME" --spot --internal-ips
  --scopes=https://www.googleapis.com/auth/cloud-platform
  --labels=sprint=gev-opt,owner=kvnloo,budget-cap=500,ttl-min=${HARD_CAP_MIN}
  --metadata-from-file=startup-script="$WORK/startup.sh")

if (( DRY_RUN )); then
  log "DRY RUN: bundle $(du -h "$WORK/bundle.tgz" | cut -f1), run uri $RUN_URI"
  printf '%q ' "${CREATE[@]}"; echo
  bash -n "$WORK/startup.sh" && log "guest script syntax ok"
  rm -rf "$WORK"
  exit 0
fi

# ---- live -------------------------------------------------------------------------------------
if gcloud compute tpus tpu-vm describe "$TPU_NAME" --project="$PROJECT" --zone="$ZONE" >/dev/null 2>&1; then
  echo "$TPU_NAME already exists; refusing to reuse it" >&2; exit 4
fi

CREATED_AT=""
cleanup() {
  rc=$?
  set +e
  log "cleanup: deleting $TPU_NAME (unconditional)"
  gcloud compute tpus tpu-vm delete "$TPU_NAME" --project="$PROJECT" --zone="$ZONE" --quiet >/dev/null 2>&1
  for _ in 1 2 3 4 5 6; do
    gcloud compute tpus tpu-vm describe "$TPU_NAME" --project="$PROJECT" --zone="$ZONE" >/dev/null 2>&1 || break
    sleep 20
    gcloud compute tpus tpu-vm delete "$TPU_NAME" --project="$PROJECT" --zone="$ZONE" --quiet >/dev/null 2>&1
  done
  if [[ -n "$CREATED_AT" ]]; then
    secs=$(( $(date +%s) - CREATED_AT ))
    python3 - "$secs" "$PRICE_PER_HR" "$RESULTS/spend.json" <<'PY'
import json, sys
s, p = int(sys.argv[1]), float(sys.argv[2])
json.dump({"tpu_billed_window_s": s, "price_per_hr": p, "est_usd": round(s / 3600 * p, 4)}, open(sys.argv[3], "w"), indent=1)
print(f"spend: {s}s x ${p}/hr = ${s / 3600 * p:.3f}")
PY
  fi
  left="$(gcloud compute tpus tpu-vm list --project="$PROJECT" --zone="$ZONE" --filter='name~^gev-opt-' --format='value(name)' 2>/dev/null | wc -l | tr -d ' ')"
  log "gev-opt-* TPUs left in $ZONE: $left"
  rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT INT TERM HUP

mkdir -p "$RESULTS"
gcloud storage cp "$WORK/bundle.tgz" "$RUN_URI/bundle.tgz" --quiet
log "creating $TPU_NAME ($ACCEL, spot) in $ZONE; run $RUN_URI"
# Spot capacity in us-south1-a comes and goes; retry the same name/zone only (never another zone).
CREATE_ATTEMPTS="${CREATE_ATTEMPTS:-12}"
CREATE_BACKOFF_S="${CREATE_BACKOFF_S:-150}"
for attempt in $(seq 1 "$CREATE_ATTEMPTS"); do
  CREATED_AT=$(date +%s)
  if "${CREATE[@]}" --quiet 2>"$WORK/create.err"; then break; fi
  cat "$WORK/create.err" >&2
  grep -qiE 'no more capacity|resource_exhausted|stockout|code": 8' "$WORK/create.err" || exit 5
  gcloud compute tpus tpu-vm delete "$TPU_NAME" --project="$PROJECT" --zone="$ZONE" --quiet >/dev/null 2>&1 || true
  (( attempt == CREATE_ATTEMPTS )) && { log "no spot capacity after $attempt attempts"; exit 6; }
  log "capacity miss $attempt/$CREATE_ATTEMPTS; retrying in ${CREATE_BACKOFF_S}s"
  sleep "$CREATE_BACKOFF_S"
done
log "created after $(( $(date +%s) - CREATED_AT ))s (attempt $attempt); polling for DONE"

deadline=$(( CREATED_AT + POLL_DEADLINE_MIN * 60 ))
while :; do
  if gcloud storage ls "$RUN_URI/DONE.json" >/dev/null 2>&1; then log "DONE marker present"; break; fi
  state="$(gcloud compute tpus tpu-vm describe "$TPU_NAME" --project="$PROJECT" --zone="$ZONE" --format='value(state)' 2>/dev/null || echo GONE)"
  case "$state" in PREEMPTED|TERMINATED|GONE) log "TPU state $state before DONE"; break ;; esac
  (( $(date +%s) > deadline )) && { log "poll deadline hit"; break; }
  sleep 30
done
sleep 10
gcloud storage cp -r "$RUN_URI/out/*" "$RESULTS/" --quiet || true
gcloud storage cp "$RUN_URI/DONE.json" "$RESULTS/DONE.json" --quiet || true
echo "$RUN_URI" >"$RESULTS/run_uri.txt"
log "results in $RESULTS"
python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(d["exit_code"])' "$RESULTS/DONE.json"
