#!/usr/bin/env bash
# launch_gpu_bench.sh — Fail-closed GCP Spot L4 GPU / C2D CPU Octave-X launcher.
#
# Safety invariants:
# - Validates every launch via octave_work/gcp/watchdog.py --validate-launch BEFORE any gcloud call.
# - Only creates gev-opt-* VMs with labels sprint=gev-opt,owner=kvnloo,budget-cap=500,ttl-min=60.
# - Mandatory runaway fuse: --provisioning-model=SPOT --instance-termination-action=DELETE
#   --max-run-duration=3600s + guest `shutdown -h +55` + host `trap cleanup EXIT`.
# - Uses --no-address + Cloud NAT + startup-script + GCS receipt handoff (zero external IPv4 burn,
#   zero SSH/Keychain dependency).
# - NEVER touches any non-gev-opt-* VM or TPU.
#
# Usage:
#   ./octave_work/gcp/launch_gpu_bench.sh [--mode gpu|cpu] [--name gev-opt-s0-l4-canary] \
#       [--zone us-east1-b] [--out octave_work/gcp/stage0_l4_receipt.json] [--dry-run]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
OCTAVE_REPO="${OCTAVE_REPO:-/Users/kvn/workspace/repos/octave}"
OCTAVE_REF="${OCTAVE_REF:-feat/octave-x}"

PROJECT="${GCP_PROJECT_ID:-kraj-gpu-credits}"
BUCKET="${GCS_BUCKET:-gs://kraj-gpu-credits-phase0/gev-opt}"
MODE="gpu"
VM_NAME="gev-opt-s0-l4-canary"
ZONE=""
STAGE=0
MAX_RUN_DURATION_S=3600
OUT_RECEIPT="${SCRIPT_DIR}/stage0_l4_receipt.json"
DRY_RUN=0
CAND_TAR=""
BASE_TAR=""
AB_N=8
AB_SCEN="8k"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)      MODE="${2:?}"; shift 2 ;;
    --name)      VM_NAME="${2:?}"; shift 2 ;;
    --zone)      ZONE="${2:?}"; shift 2 ;;
    --stage)     STAGE="${2:?}"; shift 2 ;;
    --project)   PROJECT="${2:?}"; shift 2 ;;
    --out)       OUT_RECEIPT="${2:?}"; shift 2 ;;
    --dry-run)   DRY_RUN=1; shift ;;
    --cand-tar)  CAND_TAR="${2:?}"; shift 2 ;;
    --base-tar)  BASE_TAR="${2:?}"; shift 2 ;;
    --n)         AB_N="${2:?}"; shift 2 ;;
    --scenarios) AB_SCEN="${2:?}"; shift 2 ;;
    -h|--help)
      sed -n '1,18p' "$0"
      exit 0
      ;;
    *)
      echo "[ERROR] Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [[ "${MODE}" == "gpu" ]]; then
  MACHINE_TYPE="g2-standard-8"
  ZONE="${ZONE:-us-east1-b}"
  IMAGE_FAMILY="common-cu129-ubuntu-2404-nvidia-580"
  IMAGE_PROJECT="deeplearning-platform-release"
  EXTRA_META="install-nvidia-driver=True"
elif [[ "${MODE}" == "cpu" ]]; then
  MACHINE_TYPE="c2d-standard-32"
  ZONE="${ZONE:-us-south1-a}"
  IMAGE_FAMILY="ubuntu-2404-lts-amd64"
  IMAGE_PROJECT="ubuntu-os-cloud"
  EXTRA_META=""
else
  echo "[ERROR] --mode must be gpu or cpu (got ${MODE})" >&2
  exit 2
fi

# 1. Fail-closed watchdog validation BEFORE any cloud call
echo "[GATE] Validating launch via watchdog.py..."
python3 "${SCRIPT_DIR}/watchdog.py" \
  --project="${PROJECT}" \
  --stage="${STAGE}" \
  --validate-launch \
  --kind=gce \
  --name="${VM_NAME}" \
  --zone="${ZONE}" \
  --machine-type="${MACHINE_TYPE}" \
  --max-run-duration-s="${MAX_RUN_DURATION_S}"

RUN_ID="${VM_NAME}-$(date -u +%Y%m%dT%H%M%SZ)"
STAGE_GCS="${BUCKET}/staging/${RUN_ID}"
RECEIPT_GCS="${BUCKET}/receipts/${RUN_ID}/receipt.json"
STATUS_GCS="${BUCKET}/receipts/${RUN_ID}/status.json"
LOG_GCS="${BUCKET}/receipts/${RUN_ID}/runner.log"

TMP_STAGE="$(mktemp -d)"
STARTUP_SCRIPT="${TMP_STAGE}/startup.sh"

write_startup_script() {
  local active_zone="$1"
  cat > "${STARTUP_SCRIPT}" <<EOF
#!/usr/bin/env bash
set -uo pipefail
export HOME=/root
export PATH="/snap/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
shutdown -h +55 "gev-opt runaway fuse" >/dev/null 2>&1 || true

mkdir -p /tmp/gev-opt-run
export GEV_AB_N="${AB_N}" GEV_AB_SCENARIOS="${AB_SCEN}"
gcloud storage cp "${STAGE_GCS}/remote_ab_runner.sh" /tmp/gev-opt-run/remote_ab_runner.sh
chmod +x /tmp/gev-opt-run/remote_ab_runner.sh
bash /tmp/gev-opt-run/remote_ab_runner.sh \
  "${STAGE_GCS}" "${RECEIPT_GCS}" "${LOG_GCS}" "${MODE}" "${VM_NAME}" "${active_zone}" "${MACHINE_TYPE}"
RC=\$?
printf '{"ok":%s,"rc":%d,"zone":"%s","ts":"%s"}\n' "\$([ \$RC -eq 0 ] && echo true || echo false)" "\$RC" "${active_zone}" "\$(date -u +%Y-%m-%dT%H:%M:%SZ)" > /tmp/gev-opt-run/status.json
gcloud storage cp /tmp/gev-opt-run/status.json "${STATUS_GCS}" >/dev/null 2>&1 || true
EOF
}

write_startup_script "${ZONE}"

META_FLAGS=("--metadata-from-file=startup-script=${STARTUP_SCRIPT}")
if [[ -n "${EXTRA_META}" ]]; then
  META_FLAGS+=("--metadata=${EXTRA_META}")
fi

CREATE_CMD=(
  gcloud compute instances create "${VM_NAME}"
  --project="${PROJECT}"
  --zone="${ZONE}"
  --machine-type="${MACHINE_TYPE}"
  --provisioning-model=SPOT
  --instance-termination-action=DELETE
  --max-run-duration="${MAX_RUN_DURATION_S}s"
  --maintenance-policy=TERMINATE
  --no-address
  --image-family="${IMAGE_FAMILY}"
  --image-project="${IMAGE_PROJECT}"
  --boot-disk-size=100GB
  --boot-disk-type=pd-balanced
  --scopes=https://www.googleapis.com/auth/devstorage.read_write
  --labels="sprint=gev-opt,owner=kvnloo,budget-cap=500,ttl-min=60,run-id=$(printf '%s' "${RUN_ID}" | tr 'A-Z' 'a-z')"
  "${META_FLAGS[@]}"
)

if [[ "${DRY_RUN}" -eq 1 ]]; then
  echo "[DRY-RUN] Run ID: ${RUN_ID}"
  echo "[DRY-RUN] Staging GCS: ${STAGE_GCS}"
  printf '[DRY-RUN] '
  printf '%q ' "${CREATE_CMD[@]}"
  printf '\n'
  rm -rf "${TMP_STAGE}"
  exit 0
fi

START_EPOCH="$(date +%s)"
VM_CREATED=0

cleanup() {
  local rc=$?
  rm -rf "${TMP_STAGE}" || true
  if [[ "${VM_CREATED}" -eq 1 ]]; then
    echo "[CLEANUP] Deleting ${VM_NAME} in ${ZONE}..."
    gcloud compute instances delete "${VM_NAME}" \
      --project="${PROJECT}" \
      --zone="${ZONE}" \
      --quiet || true
    local end_epoch elapsed_s
    end_epoch="$(date +%s)"
    elapsed_s=$(( end_epoch - START_EPOCH ))
    python3 "${SCRIPT_DIR}/watchdog.py" \
      --project="${PROJECT}" \
      --record-run \
      --kind=gce \
      --name="${VM_NAME}" \
      --zone="${ZONE}" \
      --machine-type="${MACHINE_TYPE}" \
      --elapsed-s="${elapsed_s}" || true
  fi
  exit "${rc}"
}
trap cleanup EXIT INT TERM

# 2. Stage repo + octave tarball to GCS (T0 public/synthetic code only)
[[ -f "${CAND_TAR}" && -f "${BASE_TAR}" ]] || { echo "[ERROR] --cand-tar and --base-tar required" >&2; exit 2; }
echo "[STAGE] Staging candidate + baseline tarballs (built in boat.dev)..."
cp "${CAND_TAR}" "${TMP_STAGE}/gev.tar.gz"
cp "${BASE_TAR}" "${TMP_STAGE}/gev_base.tar.gz"
cp "${SCRIPT_DIR}/remote_ab_runner.sh" "${TMP_STAGE}/remote_ab_runner.sh"

echo "[STAGE] Uploading artifacts to ${STAGE_GCS}/..."
gcloud storage cp \
  "${TMP_STAGE}/gev.tar.gz" \
  "${TMP_STAGE}/gev_base.tar.gz" \
  "${TMP_STAGE}/remote_ab_runner.sh" \
  "${STAGE_GCS}/"

# 3. Create Spot VM (with zone fallback for GPU mode if capacity unavailable)
echo "[LAUNCH] Creating Spot VM ${VM_NAME} (${MACHINE_TYPE}) in ${ZONE}..."
if "${CREATE_CMD[@]}"; then
  VM_CREATED=1
else
  if [[ "${MODE}" == "gpu" ]]; then
    for fb_zone in us-east1-b us-east1-c us-east1-d us-central1-a us-central1-b us-central1-c us-west1-a us-west1-b us-west1-c us-west4-a us-west4-b us-west4-c europe-west4-a europe-west4-b europe-west4-c; do
      [[ "${fb_zone}" == "${ZONE}" ]] && continue
      echo "[LAUNCH] Retrying Spot L4 in fallback zone ${fb_zone}..."
      python3 "${SCRIPT_DIR}/watchdog.py" \
        --project="${PROJECT}" --stage="${STAGE}" --validate-launch \
        --kind=gce --name="${VM_NAME}" --zone="${fb_zone}" \
        --machine-type="${MACHINE_TYPE}" --max-run-duration-s="${MAX_RUN_DURATION_S}"
      ZONE="${fb_zone}"
      write_startup_script "${ZONE}"
      CREATE_CMD[6]="--zone=${ZONE}"
      if "${CREATE_CMD[@]}"; then
        VM_CREATED=1
        break
      fi
    done
  fi
  if [[ "${VM_CREATED}" -ne 1 ]]; then
    echo "[ERROR] Failed to provision Spot VM ${VM_NAME}" >&2
    exit 1
  fi
fi

# 4. Wait for startup-script completion via GCS status.json (max 45 min)
echo "[WAIT] Polling ${STATUS_GCS} (VM running startup-script in ${ZONE})..."
DONE=0
for i in $(seq 1 180); do
  if gcloud storage ls "${STATUS_GCS}" >/dev/null 2>&1; then
    DONE=1
    break
  fi
  if (( i % 4 == 0 )); then
    VM_STATE="$(gcloud compute instances describe "${VM_NAME}" --project="${PROJECT}" --zone="${ZONE}" --format='value(status)' 2>/dev/null || echo GONE)"
    echo "[WAIT] t=$((i * 15))s | VM status=${VM_STATE}"
    if [[ "${VM_STATE}" != "RUNNING" && "${VM_STATE}" != "PROVISIONING" && "${VM_STATE}" != "STAGING" ]]; then
      echo "[ERROR] VM entered unexpected state ${VM_STATE} before writing status.json" >&2
      break
    fi
  fi
  sleep 15
done

echo "[LOG] Fetching remote runner.log (last 80 lines)..."
gcloud storage cat "${LOG_GCS}" 2>/dev/null | tail -n 80 || true

if [[ "${DONE}" -ne 1 ]]; then
  echo "[ERROR] Timed out waiting for ${STATUS_GCS}" >&2
  exit 1
fi

STATUS_JSON="$(gcloud storage cat "${STATUS_GCS}")"
echo "[STATUS] ${STATUS_JSON}"
if ! echo "${STATUS_JSON}" | grep -q '"ok":true'; then
  echo "[ERROR] Remote runner failed: ${STATUS_JSON}" >&2
  exit 1
fi

# 5. Download receipt
echo "[RECEIPT] Downloading ${RECEIPT_GCS} -> ${OUT_RECEIPT}"
gcloud storage cp "${RECEIPT_GCS}" "${OUT_RECEIPT}"
echo "[DONE] Stage-0 receipt saved to ${OUT_RECEIPT}"
