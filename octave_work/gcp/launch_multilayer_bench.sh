#!/usr/bin/env bash
# launch_multilayer_bench.sh: fail-closed Spot NVIDIA L4 launcher for the multilayer ABBA panel.
# Orchestrates only (gcloud calls); the VM clones the public repo itself, so nothing is built here.
#
#   launch_multilayer_bench.sh --run-id <id> --cand <sha> [--ctrl bab2cc08e...] [--panels "dense four"] \
#       [--zone us-east1-b] [--out-dir <dir>] [--dry-run]
#
# Safety: VM name gev-opt-s6v2-<id> only; watchdog.py --validate-launch before every create;
# Spot + instance-termination-action=DELETE + max-run-duration 3600s + guest shutdown fuse;
# only labelled gev-opt VMs created or deleted; never touches any other VM.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT="${GCP_PROJECT_ID:-kraj-gpu-credits}"
BUCKET="${GCS_BUCKET:-gs://kraj-gpu-credits-phase0/gev-opt}"
RUN_ID=""; CAND=""; CTRL="bab2cc08e"; PANELS="dense"; BLOCKS=8; PROFILE=0; ZONE_PREF=""; OUT_DIR="."; DRY=0
MACHINE_TYPE="g2-standard-8"; MAX_S=3600
while [[ $# -gt 0 ]]; do case "$1" in
  --run-id) RUN_ID="$2"; shift 2;; --cand) CAND="$2"; shift 2;; --ctrl) CTRL="$2"; shift 2;;
  --panels) PANELS="$2"; shift 2;; --blocks) BLOCKS="$2"; shift 2;; --profile) PROFILE=1; shift;; --heap-probe) PROFILE=2; shift;; --zone) ZONE_PREF="$2"; shift 2;; --out-dir) OUT_DIR="$2"; shift 2;;
  --dry-run) DRY=1; shift;; *) echo "unknown $1" >&2; exit 2;; esac; done
[[ "$RUN_ID" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || { echo "bad --run-id" >&2; exit 2; }
[[ "$CAND" =~ ^[0-9a-f]{40}$ ]] || { echo "--cand must be a full 40-char sha" >&2; exit 2; }
VM_NAME="gev-opt-s6v2-${RUN_ID}"
[[ "$VM_NAME" =~ ^gev-opt-s6v2-[a-z0-9][a-z0-9-]{0,48}$ ]] || { echo "name regex" >&2; exit 2; }
OUT_GCS="${BUCKET}/receipts/${VM_NAME}"
ZONES=(us-east1-b us-east1-c us-east1-d us-central1-a us-central1-b us-central1-c us-west1-a us-west1-b us-west1-c)
[[ -n "${GEV_ZONES:-}" ]] && read -r -a ZONES <<< "$GEV_ZONES"
[[ -n "$ZONE_PREF" ]] && ZONES=("$ZONE_PREF" "${ZONES[@]/$ZONE_PREF}")
TMP="$(mktemp -d)"; STARTUP="$TMP/startup.sh"
sed -e "s|__RUN_ID__|${VM_NAME}|" -e "s|__CAND_SHA__|${CAND}|" -e "s|__CTRL_SHA__|${CTRL}|" \
    -e "s|__OUT_GCS__|${OUT_GCS}|" -e "s|__PANELS__|${PANELS}|" -e "s|__BLOCKS__|${BLOCKS}|" -e "s|__PROFILE__|${PROFILE}|" "${SCRIPT_DIR}/multilayer_vm_runner.sh" > "$STARTUP"
VM_ZONE=""; START=0
cleanup() {
  rc=$?
  if [[ -n "$VM_ZONE" ]]; then
    echo "[CLEANUP] delete ${VM_NAME} (${VM_ZONE})"
    gcloud compute instances delete "$VM_NAME" --project="$PROJECT" --zone="$VM_ZONE" --quiet || true
    el=$(( $(date +%s) - START ))
    python3 "${SCRIPT_DIR}/watchdog.py" --project="$PROJECT" --record-run --kind=gce --name="$VM_NAME" \
      --zone="$VM_ZONE" --machine-type="$MACHINE_TYPE" --elapsed-s="$el" || true
  fi
  rm -rf "$TMP"; exit $rc
}
trap cleanup EXIT INT TERM
create() {
  gcloud compute instances create "$VM_NAME" --project="$PROJECT" --zone="$1" --machine-type="$MACHINE_TYPE" \
    --provisioning-model=SPOT --instance-termination-action=DELETE --max-run-duration="${MAX_S}s" \
    --maintenance-policy=TERMINATE --no-address \
    --image-family=common-cu129-ubuntu-2404-nvidia-580 --image-project=deeplearning-platform-release \
    --boot-disk-size=100GB --boot-disk-type=pd-balanced \
    --scopes=https://www.googleapis.com/auth/devstorage.read_write \
    --labels="sprint=gev-opt,owner=kvnloo,budget-cap=500,ttl-min=60,run-id=${RUN_ID}" \
    --metadata=install-nvidia-driver=True --metadata-from-file=startup-script="$STARTUP"
}
for z in "${ZONES[@]}"; do
  [[ -z "$z" ]] && continue
  python3 "${SCRIPT_DIR}/watchdog.py" --project="$PROJECT" --stage=1 --validate-launch --kind=gce \
    --name="$VM_NAME" --zone="$z" --machine-type="$MACHINE_TYPE" --max-run-duration-s="$MAX_S"
  if [[ "$DRY" -eq 1 ]]; then echo "[DRY-RUN] would create $VM_NAME in $z; startup bytes=$(wc -c < "$STARTUP")"; exit 0; fi
  START=$(date +%s)
  echo "[LAUNCH] ${VM_NAME} in ${z}"
  if create "$z"; then VM_ZONE="$z"; break; fi
  echo "[LAUNCH] no capacity or error in $z, trying next"
done
[[ -n "$VM_ZONE" ]] || { echo "[ERROR] could not provision any Spot L4" >&2; exit 1; }
echo "[WAIT] ${OUT_GCS}/status.json"
DONE=0
for i in $(seq 1 220); do
  if gcloud storage ls "${OUT_GCS}/status.json" >/dev/null 2>&1; then DONE=1; break; fi
  if (( i % 4 == 0 )); then
    st="$(gcloud compute instances describe "$VM_NAME" --project="$PROJECT" --zone="$VM_ZONE" --format='value(status)' 2>/dev/null || echo GONE)"
    echo "[WAIT] t=$((i*15))s vm=${st}"
    [[ "$st" == RUNNING || "$st" == PROVISIONING || "$st" == STAGING ]] || { echo "[ERROR] VM state ${st}"; break; }
  fi
  sleep 15
done
mkdir -p "$OUT_DIR"
gcloud storage cp -r "${OUT_GCS}/*" "$OUT_DIR/" || true
tail -n 60 "$OUT_DIR/runner.log" 2>/dev/null || true
[[ "$DONE" -eq 1 ]] && grep -q '"ok":true' "$OUT_DIR/status.json" || { echo "[ERROR] run failed or timed out"; exit 1; }
echo "[DONE] receipts in $OUT_DIR (zone ${VM_ZONE})"
