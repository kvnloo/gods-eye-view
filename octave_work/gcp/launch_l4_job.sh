#!/usr/bin/env bash
# launch_l4_job.sh — one fail-closed Spot L4 job: clone a pushed commit, build
# dists, run a command, collect its output from GCS, delete the VM.
#
#   octave_work/gcp/launch_l4_job.sh --name gev-opt-s7-trace-a-<id> --ref <sha> \
#     --builds "cand=<sha> ctrl=<sha>" --job 'node octave_work/trace_capture.mjs ...' \
#     --out-dir local/dir [--zone us-east1-b] [--wait-min 55] [--dry-run]
#
# Safety: watchdog.py --validate-launch before every create (and every zone
# fallback); only gev-opt-* names; labels carry the run id; Spot with
# termination DELETE, a 3600 s max run duration, no external address, and a
# guest `shutdown -h +55`; the trap deletes the VM by exact name and zone on
# any exit and records its elapsed spend.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT="${GCP_PROJECT_ID:-kraj-gpu-credits}"
BUCKET="${GCS_BUCKET:-gs://kraj-gpu-credits-phase0/gev-opt}"
REPO_URL="${REPO_URL:-https://github.com/kvnloo/gods-eye-view.git}"
NAME="" REF="" BUILDS="" JOB="" OUT_DIR="" ZONE="us-east1-b" WAIT_MIN=55 DRY_RUN=0
PYTHON="${PYTHON:-python3}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --name) NAME="$2"; shift 2 ;;
    --ref) REF="$2"; shift 2 ;;
    --builds) BUILDS="$2"; shift 2 ;;
    --job) JOB="$2"; shift 2 ;;
    --out-dir) OUT_DIR="$2"; shift 2 ;;
    --zone) ZONE="$2"; shift 2 ;;
    --wait-min) WAIT_MIN="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    *) echo "unknown arg $1" >&2; exit 2 ;;
  esac
done
[[ -n "${NAME}" && -n "${REF}" && -n "${BUILDS}" && -n "${JOB}" && -n "${OUT_DIR}" ]] || { echo "--name --ref --builds --job --out-dir are required" >&2; exit 2; }
[[ "${NAME}" =~ ^gev-opt-[a-z0-9][a-z0-9-]{0,54}$ ]] || { echo "refused name ${NAME}" >&2; exit 2; }
MACHINE_TYPE=g2-standard-8
MAX_RUN_S=3600
validate() {
  "${PYTHON}" "${SCRIPT_DIR}/watchdog.py" --project="${PROJECT}" --validate-launch --kind=gce \
    --name="${NAME}" --zone="$1" --machine-type="${MACHINE_TYPE}" --max-run-duration-s="${MAX_RUN_S}"
}
validate "${ZONE}"

RUN_ID="${NAME}"
OUT_GCS="${BUCKET}/receipts/${RUN_ID}"
STATUS_GCS="${OUT_GCS}/status.json"
TMP="$(mktemp -d)"
STARTUP="${TMP}/startup.sh"
JOB_B64="$(printf '%s' "${JOB}" | base64 | tr -d '\n')"
cat > "${STARTUP}" <<STARTUP_EOF
#!/usr/bin/env bash
set -uo pipefail
export HOME=/root
export PATH="/snap/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
shutdown -h +55 "gev-opt runaway fuse" >/dev/null 2>&1 || true
mkdir -p /tmp/gev-opt-run
curl -fsSL "https://raw.githubusercontent.com/kvnloo/gods-eye-view/${REF}/octave_work/gcp/remote_l4_job.sh" -o /tmp/gev-opt-run/job.sh
REPO_URL='${REPO_URL}' REF='${REF}' BUILDS='${BUILDS}' JOB_B64='${JOB_B64}' OUT_GCS='${OUT_GCS}' LOG_GCS='${OUT_GCS}/runner.log' \
  bash /tmp/gev-opt-run/job.sh
RC=\$?
printf '{"ok":%s,"rc":%d,"ts":"%s"}\n' "\$([ \$RC -eq 0 ] && echo true || echo false)" "\$RC" "\$(date -u +%FT%TZ)" > /tmp/gev-opt-run/status.json
gcloud storage cp /tmp/gev-opt-run/status.json '${STATUS_GCS}' >/dev/null 2>&1 || true
shutdown -h now >/dev/null 2>&1 || true
STARTUP_EOF

create() {
  gcloud compute instances create "${NAME}" --project="${PROJECT}" --zone="$1" \
    --machine-type="${MACHINE_TYPE}" --provisioning-model=SPOT --instance-termination-action=DELETE \
    --max-run-duration="${MAX_RUN_S}s" --maintenance-policy=TERMINATE --no-address \
    --image-family=common-cu129-ubuntu-2404-nvidia-580 --image-project=deeplearning-platform-release \
    --boot-disk-size=100GB --boot-disk-type=pd-balanced \
    --scopes=https://www.googleapis.com/auth/devstorage.read_write \
    --labels="sprint=gev-opt,owner=kvnloo,budget-cap=500,ttl-min=60,run-id=${RUN_ID}" \
    --metadata=install-nvidia-driver=True --metadata-from-file="startup-script=${STARTUP}" --quiet
}
if [[ "${DRY_RUN}" -eq 1 ]]; then echo "[dry-run] ${NAME} ${ZONE} ${OUT_GCS}"; cat "${STARTUP}"; rm -rf "${TMP}"; exit 0; fi

START=$(date +%s)
CREATED=0
cleanup() {
  local rc=$?
  rm -rf "${TMP}"
  if [[ "${CREATED}" -eq 1 ]]; then
    echo "[cleanup] deleting ${NAME} in ${ZONE}"
    gcloud compute instances delete "${NAME}" --project="${PROJECT}" --zone="${ZONE}" --quiet 2>&1 | tail -n2 || true
    "${PYTHON}" "${SCRIPT_DIR}/watchdog.py" --project="${PROJECT}" --record-run --kind=gce --name="${NAME}" \
      --zone="${ZONE}" --machine-type="${MACHINE_TYPE}" --elapsed-s="$(( $(date +%s) - START ))" || true
  fi
  mkdir -p "${OUT_DIR}"
  gcloud storage rsync "${OUT_GCS}" "${OUT_DIR}" --quiet >/dev/null 2>&1 || true
  exit "${rc}"
}
trap cleanup EXIT INT TERM

for z in "${ZONE}" us-east1-d us-east1-c us-west1-b us-west1-a us-central1-a us-central1-b us-central1-c us-west4-a; do
  if [[ "${z}" != "${ZONE}" ]]; then validate "${z}" || continue; fi
  echo "[launch] ${NAME} in ${z}"
  if create "${z}"; then ZONE="${z}"; CREATED=1; break; fi
done
[[ "${CREATED}" -eq 1 ]] || { echo "no Spot L4 capacity" >&2; exit 1; }

for i in $(seq 1 $(( WAIT_MIN * 4 ))); do
  if gcloud storage ls "${STATUS_GCS}" >/dev/null 2>&1; then break; fi
  if (( i % 8 == 0 )); then
    st="$(gcloud compute instances describe "${NAME}" --project="${PROJECT}" --zone="${ZONE}" --format='value(status)' 2>/dev/null || echo GONE)"
    echo "[wait] $(( i / 4 )) min ${st}: $(gcloud storage cat "${OUT_GCS}/runner.log" 2>/dev/null | tail -n1 | cut -c1-160)"
    [[ "${st}" == RUNNING || "${st}" == STAGING || "${st}" == PROVISIONING ]] || break
  fi
  sleep 15
done
gcloud storage cat "${STATUS_GCS}" 2>/dev/null || echo '{"ok":false,"rc":-1}'
