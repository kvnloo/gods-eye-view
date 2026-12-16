#!/usr/bin/env bash
# launch_champion_cert.sh — create ONE Spot NVIDIA L4 VM that runs a slice of the
# gev-champion-stack-v1 certification, then return (the VM reports through GCS).
#
# Safety, same as launch_gpu_bench.sh: every launch is validated by watchdog.py first;
# the VM is Spot with DELETE termination, a 3600 s max run duration, no external address,
# and carries the sprint/owner/budget/ttl/run-id labels. Only names matching
# gev-opt-s8-* are created. Nothing else is ever touched.
#
# usage: launch_champion_cert.sh --run-id ID --name gev-opt-s8-... --jobs-file FILE \
#          [--zones "us-east1-b us-east1-c ..."] [--stage-gcs gs://...]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT="${GCP_PROJECT_ID:-kraj-gpu-credits}"
BUCKET="${GCS_BUCKET:-gs://kraj-gpu-credits-phase0/gev-opt}"
MACHINE_TYPE="g2-standard-8"
RUN_ID="" NAME="" JOBS_FILE="" STAGE_GCS=""
ZONES="us-east1-b us-east1-c us-east1-d us-west1-a us-west1-b us-central1-a us-central1-b us-central1-c"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --run-id) RUN_ID="${2:?}"; shift 2 ;;
    --name) NAME="${2:?}"; shift 2 ;;
    --jobs-file) JOBS_FILE="${2:?}"; shift 2 ;;
    --zones) ZONES="${2:?}"; shift 2 ;;
    --stage-gcs) STAGE_GCS="${2:?}"; shift 2 ;;
    *) echo "[ERROR] unknown argument $1" >&2; exit 2 ;;
  esac
done
[[ -n "${RUN_ID}" && -n "${NAME}" && -f "${JOBS_FILE}" ]] || { echo "[ERROR] --run-id, --name and --jobs-file are required" >&2; exit 2; }
[[ "${NAME}" =~ ^gev-opt-s8-[a-z0-9][a-z0-9-]{0,51}$ ]] || { echo "[ERROR] name must match gev-opt-s8-*" >&2; exit 2; }
STAGE_GCS="${STAGE_GCS:-${BUCKET}/s8/${RUN_ID}}"
RESULT_GCS="${STAGE_GCS}/results/${NAME}"

TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT
STARTUP="${TMP}/startup.sh"

write_startup() {
  local active_zone="$1"
  cat > "${STARTUP}" <<EOF
#!/usr/bin/env bash
set -uo pipefail
export HOME=/root
export PATH="/snap/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
shutdown -h +55 "gev-opt-s8 runaway fuse" >/dev/null 2>&1 || true
mkdir -p /tmp/gev-cert-boot
gcloud storage cp "${STAGE_GCS}/champion_cert_runner.sh" /tmp/gev-cert-boot/runner.sh
bash /tmp/gev-cert-boot/runner.sh "${STAGE_GCS}" "${RESULT_GCS}" "${NAME}" "${active_zone}" "${MACHINE_TYPE}"
RC=\$?
printf '{"startup_rc":%d,"ts":"%s"}\n' "\$RC" "\$(date -u +%FT%TZ)" > /tmp/gev-cert-boot/startup_status.json
gcloud storage cp /tmp/gev-cert-boot/startup_status.json "${RESULT_GCS}/startup_status.json" >/dev/null 2>&1 || true
EOF
}

for zone in ${ZONES}; do
  python3 "${SCRIPT_DIR}/watchdog.py" --project="${PROJECT}" --stage=0 --validate-launch --kind=gce \
    --name="${NAME}" --zone="${zone}" --machine-type="${MACHINE_TYPE}" --max-run-duration-s=3600 >/dev/null
  write_startup "${zone}"
  echo "[LAUNCH] ${NAME} in ${zone}"
  if gcloud compute instances create "${NAME}" --project="${PROJECT}" --zone="${zone}" \
      --machine-type="${MACHINE_TYPE}" --provisioning-model=SPOT --instance-termination-action=DELETE \
      --max-run-duration=3600s --maintenance-policy=TERMINATE --no-address \
      --image-family=common-cu129-ubuntu-2404-nvidia-580 --image-project=deeplearning-platform-release \
      --boot-disk-size=100GB --boot-disk-type=pd-balanced \
      --scopes=https://www.googleapis.com/auth/devstorage.read_write \
      --labels="sprint=gev-opt,owner=kvnloo,budget-cap=500,ttl-min=60,run-id=${RUN_ID}" \
      --metadata="install-nvidia-driver=True" \
      --metadata-from-file="startup-script=${STARTUP},cert-jobs=${JOBS_FILE}" >"${TMP}/create.log" 2>&1; then
    echo "[OK] ${NAME} ${zone} $(date -u +%FT%TZ)"
    echo "${NAME} ${zone}" >> "${LAUNCH_LOG:-/dev/null}"
    exit 0
  fi
  echo "[WARN] ${zone}: $(tail -n 2 "${TMP}/create.log" | tr '\n' ' ')"
done
echo "[ERROR] no zone had Spot L4 capacity for ${NAME}" >&2
exit 1
