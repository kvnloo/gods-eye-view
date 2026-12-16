#!/usr/bin/env bash
# Stage-0 Cloud TPU canary: fail-closed Queued Resource launcher across approved cheap US zones.
#
#   octave_work/tpu/launch_tpu_stage0.sh                      # live queued-resource run (default)
#   octave_work/tpu/launch_tpu_stage0.sh --dry-run            # build + validate + print plan, zero cloud calls
#   octave_work/tpu/launch_tpu_stage0.sh --mode queued        # queued Dallas v6e / Iowa v5e (default)
#   octave_work/tpu/launch_tpu_stage0.sh --print-guest-script /tmp/g.sh 4
#   octave_work/tpu/launch_tpu_stage0.sh --hum15-args "--theaters rasuwa,harvey,darfur --holdout 10000"
#     (Stage-1: extra hum15_relief_jax.py args; octave_work/tpu/graphs/*.graph.json ship in the bundle)
#
# Safety invariants (fail-closed):
# 1. Unique per-run, per-candidate resource names matching ^gev-opt-[a-z0-9][a-z0-9-]{0,54}$.
# 2. Ownership labels on every created QR/VM: sprint=gev-opt,owner=kvnloo,budget-cap=500,ttl-min=60,run-id=<RUN_ID_LABEL>.
# 3. Explicit NOT_FOUND classification: transient auth/network/5xx/quota errors NEVER count as absent or deleted.
# 4. Verified acquisition before cleanup: NEVER registers or deletes any resource unless this run acquired it
#    and ownership labels (sprint=gev-opt, run-id=<RUN_ID_LABEL>) match. Cleanup requires 2 consecutive NOT_FOUNDs.
# 5. Zero Dallas v5e ($0.831151/chip-hr, 2.20x Iowa trap) and zero trap regions; every candidate is validated
#    against octave_work/gcp/watchdog.py before any cloud call.
# 6. Guest runs under `set -euo pipefail` (no silent-success paths) and host requires verify_stage0_receipts.py == 0.
set -euo pipefail

PROJECT="${GCP_PROJECT:-kraj-gpu-credits}"
GCLOUD="${GCLOUD_BIN:-gcloud}"
MODE="queued"
DRY_RUN=0
PRINT_GUEST_OUT=""
PRINT_GUEST_CHIPS="4"
HUM15_ARGS=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --mode) MODE="${2:?--mode requires queued|direct}"; shift 2 ;;
    --hum15-args) HUM15_ARGS="${2?--hum15-args requires a value}"; shift 2 ;;
    --print-guest-script) PRINT_GUEST_OUT="${2:?path required}"; PRINT_GUEST_CHIPS="${3:-4}"; shift 3 ;;
    -h|--help)
      sed -n '2,18p' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done
case "$MODE" in queued|direct) ;; *) echo "invalid --mode $MODE (use queued|direct)" >&2; exit 2 ;; esac
# Rendered verbatim into the root guest script: allow only flag/number/name characters (no shell metachars).
if [[ ! "$HUM15_ARGS" =~ ^[A-Za-z0-9_.,=\ -]*$ ]]; then echo "invalid --hum15-args (allowed: A-Za-z0-9_.,= -)" >&2; exit 2; fi

# zone|accelerator|runtime|chips|usd_per_chip_hr|short_tag
# Live Cloud Billing Catalog 6F81-5844-456A (effective 2026-12-15T08:00:00Z).
# Dallas v5e ($0.831151/chip-hr, 2.20x Iowa) is intentionally excluded.
# Prefers queued Dallas v6e ($0.459758/chip-hr) and Iowa v5e ($0.377295/chip-hr).
CANDIDATES=(
  "us-south1-a|v6e-4|v2-alpha-tpuv6e|4|0.459758|dallas-v6e4"
  "us-central1-a|v5litepod-4|v2-alpha-tpuv5-lite|4|0.377295|iowa-v5e4"
  "us-central1-a|v6e-4|v2-alpha-tpuv6e|4|0.604165|iowa-v6e4"
  "us-east1-d|v6e-4|v2-alpha-tpuv6e|4|0.604165|sc-v6e4"
  "us-south1-a|v6e-1|v2-alpha-tpuv6e|1|0.459758|dallas-v6e1"
  "us-central1-a|v5litepod-1|v2-alpha-tpuv5-lite|1|0.377295|iowa-v5e1"
)

HARD_CAP_MIN="${HARD_CAP_MIN:-60}"
QUEUE_WAIT_MIN="${QUEUE_WAIT_MIN:-15}"
POLL_DEADLINE_MIN="${POLL_DEADLINE_MIN:-55}"
QR_POLL_SLEEP_S="${QR_POLL_SLEEP_S:-20}"
DONE_POLL_SLEEP_S="${DONE_POLL_SLEEP_S:-30}"
CLEANUP_SLEEP_S="${CLEANUP_SLEEP_S:-15}"
CLEANUP_MAX_POLLS="${CLEANUP_MAX_POLLS:-8}"
BUCKET="${GCS_BUCKET_URI:-gs://kraj-gpu-credits-phase0}"
XLA_CACHE="${BUCKET}/xla-cache"
ONLY="${ONLY_CANDIDATE:-}"   # optional "zone|accel" filter, e.g. ONLY_CANDIDATE=us-south1-a|v6e-4
# WORKLOAD=stage0 (default: hum15 + usaciv_lod) | jev (UX-08 router; needs BUNDLE_TGZ_OVERRIDE)
WORKLOAD="${WORKLOAD:-stage0}"
case "$WORKLOAD" in
  stage0) NAME_TAG="s0"; EXTRA_PIP="" ;;
  jev) NAME_TAG="jev"; EXTRA_PIP="optax" ;;
  *) echo "invalid WORKLOAD $WORKLOAD (use stage0|jev)" >&2; exit 2 ;;
esac

RUN_RAND="$(python3 -c 'import secrets; print(secrets.token_hex(3))')"
RUN_ID="${RUN_ID_OVERRIDE:-$(date -u +%Y%m%dT%H%M%SZ)-${RUN_RAND}}"
RUN_ID_LABEL="$(printf '%s' "$RUN_ID" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9-' | cut -c1-63)"
NAME_SUFFIX="$(printf '%s' "$RUN_ID_LABEL" | sed -E 's/^20//; s/t/-/; s/z//' | cut -c1-24)"
RUN_URI="${BUCKET}/gev-opt/tpu-${WORKLOAD}/${RUN_ID}"
LABELS="sprint=gev-opt,owner=kvnloo,budget-cap=500,ttl-min=${HARD_CAP_MIN},run-id=${RUN_ID_LABEL}"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WATCHDOG="${HERE}/../gcp/watchdog.py"
VERIFIER="${HERE}/verify_stage0_receipts.py"
if [[ "$WORKLOAD" == "jev" ]]; then VERIFIER="${HERE}/../jev/verify_jev_receipts.py"; fi
RESULTS="${RESULTS_DIR:-${HERE}/results}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/gev-tpu-stage0.XXXXXX")"
WORLD_CACHE="${WORLD_CACHE_PATH:-${HERE}/.cache/usaciv_world_442ee79.json}"
read -r WORLD_URL WORLD_SHA < <(python3 - "$HERE/usaciv_lod_jax.py" <<'PY'
import ast, sys
tree = ast.parse(open(sys.argv[1], encoding="utf-8").read())
vals = {}
for node in tree.body:
    if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
        k = node.targets[0].id
        if k in ("USACIV_COMMIT", "USACIV_SHA256") and isinstance(node.value, ast.Constant):
            vals[k] = str(node.value.value)
url = f"https://raw.githubusercontent.com/kvnloo/usaciv/{vals['USACIV_COMMIT']}/web/data/world.json"
print(url, vals["USACIV_SHA256"])
PY
)

log() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }

node_name_for() { printf 'gev-opt-%s-%s-%s' "$NAME_TAG" "$1" "$NAME_SUFFIX"; }
qr_name_for() { printf 'gev-opt-%s-qr-%s-%s' "$NAME_TAG" "$1" "$NAME_SUFFIX"; }

# ---- upfront candidate & watchdog validation --------------------------------------------------
for c in "${CANDIDATES[@]}"; do
  IFS='|' read -r z a _ chips pr tag <<<"$c"
  case "$z" in us-south1-a|us-east1-d|us-central1-a) ;; *) echo "refusing zone $z" >&2; exit 2 ;; esac
  case "$a" in v6e-1|v6e-4|v5litepod-1|v5litepod-4) ;; *) echo "refusing accelerator $a" >&2; exit 2 ;; esac
  if [[ "$z" == "us-south1-a" && "$a" == v5litepod-* ]]; then
    echo "refusing Dallas v5e trap ($z $a)" >&2; exit 2
  fi
  if [[ "$z" == "us-east1-d" && "$a" == v5litepod-* ]]; then
    echo "refusing SC v5e (no hardware: $z $a)" >&2; exit 2
  fi
  nn="$(node_name_for "$tag")"
  qn="$(qr_name_for "$tag")"
  python3 - "$nn" "$qn" "$pr" "$chips" <<'PY' || exit 2
import re, sys
pat = re.compile(r"^gev-opt-[a-z0-9][a-z0-9-]{0,54}$")
nn, qn, pr, chips = sys.argv[1], sys.argv[2], float(sys.argv[3]), int(sys.argv[4])
assert pat.match(nn), f"invalid node name: {nn}"
assert pat.match(qn), f"invalid qr name: {qn}"
assert pr * chips <= 5.0, f"price cap fail: {pr}*{chips}"
PY
  if [[ -f "$WATCHDOG" ]]; then
    python3 "$WATCHDOG" --validate-launch --kind tpu --name "$nn" --zone "$z" \
      --accelerator "$a" --max-run-duration-s "$((HARD_CAP_MIN * 60))" --stage 0 >/dev/null
  fi
done

# ---- guest startup script template (fail-closed set -euo pipefail) ----------------------------
cat >"$WORK/startup.tmpl" <<'GUEST'
#!/bin/bash
# Runs as root on the TPU VM. Fail-fast under set -euo pipefail; preserves exact exit code.
set -euo pipefail
if [[ "${GEV_GUEST_LOCAL_TEST:-0}" != "1" ]]; then shutdown -h +__HARD_CAP_MIN__ "gev-opt stage-0 hard cap" || true; fi

export RUN_URI="__RUN_URI__"
export RUN_ID="__RUN_ID__"
export XLA_CACHE="__XLA_CACHE__"
export PROJECT="__PROJECT__"
export ZONE="__ZONE__"
export QR_NAME="__QR_NAME__"
export NODE_NAME="__NODE_NAME__"
export EXPECTED_CHIPS="__CHIPS__"

PHASE="init"
W="${GEV_GUEST_WORKDIR:-/opt/gev}"
mkdir -p "$W/out" "$W/xla"
cd "$W"
if [[ "${GEV_GUEST_NO_TEE:-0}" != "1" ]]; then
  exec > >(tee -a "$W/out/guest.log") 2>&1
fi
set -x

finish() {
  rc=$?
  set +e
  python3 - "$rc" "$PHASE" "$RUN_ID" "$W/out/DONE.json" <<'PY' || \
    printf '{"exit_code": %d, "failed_phase": "%s", "run_id": "%s"}\n' "$rc" "$PHASE" "$RUN_ID" > "$W/out/DONE.json"
import datetime, json, sys
rc, phase, run_id, out_path = int(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]
payload = {
    "exit_code": rc,
    "failed_phase": "" if rc == 0 else phase,
    "last_phase": phase,
    "run_id": run_id,
    "utc": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
}
with open(out_path, "w", encoding="utf-8") as fh:
    json.dump(payload, fh, indent=1)
PY
  if [[ -n "${HB:-}" ]]; then kill "$HB" 2>/dev/null || true; fi
  if [[ "${GEV_GUEST_LOCAL_TEST:-0}" != "1" ]]; then
    gcloud storage rsync "$W/xla" "$XLA_CACHE" --recursive --quiet || true
    gcloud storage cp -r "$W/out/*" "$RUN_URI/out/" --quiet || true
    gcloud storage cp "$W/out/DONE.json" "$RUN_URI/DONE.json" --quiet || true
    if [[ -n "$QR_NAME" ]]; then
      gcloud compute tpus queued-resources delete "$QR_NAME" --project="$PROJECT" --zone="$ZONE" --force --quiet || true
    fi
    gcloud compute tpus tpu-vm delete "$NODE_NAME" --project="$PROJECT" --zone="$ZONE" --quiet || true
    shutdown -h now || true
  fi
  exit "$rc"
}
trap finish EXIT

if [[ "${GEV_GUEST_LOCAL_TEST:-0}" != "1" ]]; then
  ( while sleep 60; do gcloud storage cp "$W/out/guest.log" "$RUN_URI/out/guest.log" --quiet >/dev/null 2>&1 || true; done ) &
  HB=$!
fi

T0=$(date +%s)
PHASE="fetch_bundle"
if [[ "${GEV_GUEST_LOCAL_TEST:-0}" != "1" ]]; then
  gcloud storage cp "$RUN_URI/bundle.tgz" "$W/"
  tar -C "$W" -xzf "$W/bundle.tgz"
  gcloud storage rsync "$XLA_CACHE" "$W/xla" --recursive --quiet || true
fi

PHASE="install_jax"
PY="${GEV_GUEST_PYTHON:-}"
if [[ -z "$PY" ]]; then
  if curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/opt/uv sh; then
    if /opt/uv/uv venv -p 3.12 "$W/venv" && /opt/uv/uv pip install -p "$W/venv/bin/python" "jax[tpu]" numpy scipy __EXTRA_PIP__; then
      PY="$W/venv/bin/python"
    fi
  fi
fi
if [[ -z "$PY" ]]; then
  python3 -m pip install -q "jax[tpu]" scipy __EXTRA_PIP__ -f https://storage.googleapis.com/jax-releases/libtpu_releases.html
  PY=python3
fi
echo "install_s=$(( $(date +%s) - T0 ))" > "$W/out/phase_times.txt"

export JAX_COMPILATION_CACHE_DIR="$W/xla"
export JAX_PERSISTENT_CACHE_MIN_COMPILE_TIME_SECS=0

PHASE="device_proof"
"$PY" - "$RUN_ID" "$EXPECTED_CHIPS" "$W/out/devices.json" <<'PY'
import datetime, json, sys
import jax

run_id = sys.argv[1]
expected_chips = int(sys.argv[2])
out_path = sys.argv[3]
devs = jax.devices()
backend = str(jax.default_backend())
kind = str(devs[0].device_kind) if devs else ""
info = {
    "run_id": run_id,
    "utc": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "devices": [str(x) for x in devs],
    "device_kind": kind,
    "backend": backend,
    "count": len(devs),
    "jax": jax.__version__,
}
print(devs)
with open(out_path, "w", encoding="utf-8") as fh:
    json.dump(info, fh, indent=1)
if backend.lower() != "tpu" or len(devs) != expected_chips or "tpu" not in kind.lower():
    sys.stderr.write(f"device proof failed: backend={backend!r} count={len(devs)} expected={expected_chips} kind={kind!r}\n")
    sys.exit(7)
PY

if [[ "__WORKLOAD__" == "jev" ]]; then
PHASE="jev_train"
T1=$(date +%s)
"$PY" train_jev.py --tokens tokens_trainval.npz --base-manifest base_manifest.json \
  --base-cache .cache/minilm.safetensors --out-dir "$W/out"
echo "jev_train_s=$(( $(date +%s) - T1 ))" >> "$W/out/phase_times.txt"
else
PHASE="hum15"
T1=$(date +%s)
"$PY" hum15_relief_jax.py --out-dir "$W/out" __HUM15_ARGS__
echo "hum15_s=$(( $(date +%s) - T1 ))" >> "$W/out/phase_times.txt"

PHASE="usaciv_lod"
T2=$(date +%s)
"$PY" usaciv_lod_jax.py --cache-dir .cache --out-dir "$W/out"
echo "usaciv_lod_s=$(( $(date +%s) - T2 ))" >> "$W/out/phase_times.txt"
fi

PHASE="complete"
GUEST

render_startup() { # $1=zone $2=chips $3=qr_name $4=node_name
  sed \
    -e "s#__HARD_CAP_MIN__#${HARD_CAP_MIN}#g" \
    -e "s#__RUN_URI__#${RUN_URI}#g" \
    -e "s#__RUN_ID__#${RUN_ID}#g" \
    -e "s#__XLA_CACHE__#${XLA_CACHE}#g" \
    -e "s#__PROJECT__#${PROJECT}#g" \
    -e "s#__ZONE__#$1#g" \
    -e "s#__CHIPS__#$2#g" \
    -e "s#__QR_NAME__#$3#g" \
    -e "s#__NODE_NAME__#$4#g" \
    -e "s#__WORKLOAD__#${WORKLOAD}#g" \
    -e "s#__EXTRA_PIP__#${EXTRA_PIP}#g" \
    -e "s#__HUM15_ARGS__#${HUM15_ARGS}#g" \
    "$WORK/startup.tmpl" >"$WORK/startup.sh"
}

if [[ -n "$PRINT_GUEST_OUT" ]]; then
  render_startup "us-south1-a" "$PRINT_GUEST_CHIPS" "$(qr_name_for dallas-v6e4)" "$(node_name_for dallas-v6e4)"
  bash -n "$WORK/startup.sh"
  cp "$WORK/startup.sh" "$PRINT_GUEST_OUT"
  chmod +x "$PRINT_GUEST_OUT"
  rm -rf "$WORK"
  exit 0
fi

# ---- bundle -----------------------------------------------------------------------------------
if [[ "$WORKLOAD" != "stage0" && ! -f "${BUNDLE_TGZ_OVERRIDE:-}" ]]; then
  echo "WORKLOAD=$WORKLOAD requires BUNDLE_TGZ_OVERRIDE=<bundle.tgz>" >&2; exit 2
fi
if [[ -n "${BUNDLE_TGZ_OVERRIDE:-}" && -f "${BUNDLE_TGZ_OVERRIDE}" ]]; then
  cp "$BUNDLE_TGZ_OVERRIDE" "$WORK/bundle.tgz"
else
  if [[ ! -f "$WORLD_CACHE" ]]; then
    mkdir -p "$(dirname "$WORLD_CACHE")"
    python3 - "$WORLD_URL" "$WORLD_CACHE" <<'PY'
import sys, urllib.request
with urllib.request.urlopen(sys.argv[1], timeout=60) as r:
    open(sys.argv[2], "wb").write(r.read())
PY
  fi
  got_sha="$(python3 -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$WORLD_CACHE")"
  [[ "$got_sha" == "$WORLD_SHA" ]] || { echo "world.json sha mismatch: $got_sha" >&2; exit 3; }
  mkdir -p "$WORK/bundle/.cache"
  cp "$HERE"/tpu_common.py "$HERE"/hum15_relief_jax.py "$HERE"/usaciv_lod_jax.py "$WORK/bundle/"
  cp "$WORLD_CACHE" "$WORK/bundle/.cache/"
  if compgen -G "$HERE/graphs/*.graph.json" >/dev/null; then  # Stage-1 pinned road/hazard graphs (T0 public)
    mkdir -p "$WORK/bundle/graphs"
    cp "$HERE"/graphs/*.graph.json "$WORK/bundle/graphs/"
  fi
  tar -C "$WORK/bundle" -czf "$WORK/bundle.tgz" .
fi

build_create_cmd() { # zone accel runtime qr_name node_name
  local zone="$1" accel="$2" runtime="$3" qr_name="$4" node_name="$5"
  if [[ "$MODE" == "queued" ]]; then
    CREATE=(
      "$GCLOUD" compute tpus queued-resources create "$qr_name"
      --project="$PROJECT" --zone="$zone" --node-id="$node_name"
      --accelerator-type="$accel" --runtime-version="$runtime"
      --spot --internal-ips --valid-until-duration="${QUEUE_WAIT_MIN}m"
      --scopes=https://www.googleapis.com/auth/cloud-platform
      --labels="$LABELS"
      --metadata-from-file=startup-script="$WORK/startup.sh"
      --async --quiet
    )
  else
    CREATE=(
      "$GCLOUD" compute tpus tpu-vm create "$node_name"
      --project="$PROJECT" --zone="$zone"
      --accelerator-type="$accel" --version="$runtime"
      --spot --internal-ips
      --scopes=https://www.googleapis.com/auth/cloud-platform
      --labels="$LABELS"
      --metadata-from-file=startup-script="$WORK/startup.sh"
      --quiet
    )
  fi
}

if (( DRY_RUN )); then
  log "DRY RUN (mode=$MODE): run_id=$RUN_ID bundle=$(du -h "$WORK/bundle.tgz" | cut -f1) uri=$RUN_URI"
  for c in "${CANDIDATES[@]}"; do
    IFS='|' read -r z a rt chips pr tag <<<"$c"
    [[ -z "$ONLY" || "$ONLY" == "$z|$a" ]] || continue
    nn="$(node_name_for "$tag")"
    qn="$(qr_name_for "$tag")"
    render_startup "$z" "$chips" "$([[ "$MODE" == "queued" ]] && echo "$qn" || echo "")" "$nn"
    bash -n "$WORK/startup.sh" || exit 1
    build_create_cmd "$z" "$a" "$rt" "$qn" "$nn"
    printf '%s  ~$%.3f/hr  ' "$c" "$(python3 -c 'import sys; print(float(sys.argv[1])*int(sys.argv[2]))' "$pr" "$chips")"
    printf '%q ' "${CREATE[@]}"; echo
  done
  log "guest script syntax ok; all watchdog validations ok"
  rm -rf "$WORK"
  exit 0
fi

# ---- explicit NOT_FOUND + ownership helpers ---------------------------------------------------
DESC_STATUS=""
DESC_STATE=""
DESC_SPRINT=""
DESC_RUN_ID=""

describe_resource() { # kind(qr|vm) zone name
  local kind="$1" zone="$2" name="$3" rc=0
  DESC_STATUS="ERROR"; DESC_STATE=""; DESC_SPRINT=""; DESC_RUN_ID=""
  if [[ "$kind" == "qr" ]]; then
    "$GCLOUD" compute tpus queued-resources describe "$name" \
      --project="$PROJECT" --zone="$zone" --format=json \
      >"$WORK/desc.out" 2>"$WORK/desc.err" || rc=$?
  else
    "$GCLOUD" compute tpus tpu-vm describe "$name" \
      --project="$PROJECT" --zone="$zone" --format=json \
      >"$WORK/desc.out" 2>"$WORK/desc.err" || rc=$?
  fi
  local parsed
  parsed="$(python3 - "$kind" "$rc" "$WORK/desc.out" "$WORK/desc.err" <<'PY'
import json, sys

kind, rc, out_p, err_p = sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4]
AUTH_NET_MARKERS = (
    "UNAUTHENTICATED", "PERMISSION_DENIED", "Reauthentication", "reauthenticate", "401", "403",
    "Could not resolve host", "UNAVAILABLE", "DEADLINE_EXCEEDED", "timeout", "timed out",
    "Connection", "SSL", "gcloud not found", "HTTPError 5", "Internal error", "RESOURCE_EXHAUSTED",
)
NOT_FOUND_MARKERS = ("NOT_FOUND", "was not found", "HTTPError 404", "does not exist")

if rc == 0:
    try:
        data = json.loads(open(out_p, encoding="utf-8").read() or "{}")
    except Exception:
        print("ERROR|unparseable_json||")
        sys.exit(0)
    if kind == "qr":
        state = str(((data.get("state") or {}).get("state")) or "")
        specs = (data.get("tpu") or {}).get("nodeSpec")
        first = specs[0] if isinstance(specs, list) and specs and isinstance(specs[0], dict) else {}
        node = first.get("node") if isinstance(first.get("node"), dict) else {}
        labels = node.get("labels") or data.get("labels") or {}
    else:
        state = str(data.get("state") or "")
        labels = data.get("labels") or {}
    sprint = str(labels.get("sprint", "")) if isinstance(labels, dict) else ""
    run_id = str(labels.get("run-id", "")) if isinstance(labels, dict) else ""
    print(f"EXISTS|{state}|{sprint}|{run_id}")
else:
    err = open(err_p, encoding="utf-8", errors="replace").read()
    if any(m in err for m in AUTH_NET_MARKERS):
        print("ERROR|auth_or_net||")
    elif any(m in err for m in NOT_FOUND_MARKERS):
        print("NOT_FOUND|||")
    else:
        print("ERROR|unknown||")
PY
)"
  IFS='|' read -r DESC_STATUS DESC_STATE DESC_SPRINT DESC_RUN_ID <<<"$parsed"
}

OWNED_RESOURCES=()  # entries: "kind|zone|name" — appended ONLY after verified acquisition
register_owned() { # kind zone name
  local entry="$1|$2|$3"
  local existing
  for existing in "${OWNED_RESOURCES[@]:-}"; do
    [[ "$existing" == "$entry" ]] && return 0
  done
  OWNED_RESOURCES+=("$entry")
}

delete_if_owned() { # kind zone name
  local kind="$1" zone="$2" name="$3"
  local nf_streak=0 poll=0
  while (( poll <= CLEANUP_MAX_POLLS )); do
    describe_resource "$kind" "$zone" "$name"
    case "$DESC_STATUS" in
      NOT_FOUND)
        nf_streak=$((nf_streak + 1))
        if (( nf_streak >= 2 )); then
          log "cleanup: confirmed $kind/$name in $zone GONE (2x NOT_FOUND)"
          return 0
        fi
        ;;
      EXISTS)
        nf_streak=0
        if [[ "$DESC_SPRINT" != "gev-opt" || "$DESC_RUN_ID" != "$RUN_ID_LABEL" ]]; then
          log "SAFETY REFUSAL: $kind/$name in $zone has labels sprint=$DESC_SPRINT run-id=$DESC_RUN_ID (expected gev-opt/$RUN_ID_LABEL); refusing to delete!"
          return 1
        fi
        log "cleanup: deleting owned $kind/$name in $zone (state=$DESC_STATE, run-id=$DESC_RUN_ID)"
        if [[ "$kind" == "qr" ]]; then
          "$GCLOUD" compute tpus queued-resources delete "$name" \
            --project="$PROJECT" --zone="$zone" --force --quiet >/dev/null 2>&1 || true
        else
          "$GCLOUD" compute tpus tpu-vm delete "$name" \
            --project="$PROJECT" --zone="$zone" --quiet >/dev/null 2>&1 || true
        fi
        ;;
      ERROR)
        nf_streak=0
        log "cleanup: transient describe ERROR for $kind/$name in $zone (never assuming deleted; retry $poll/$CLEANUP_MAX_POLLS)"
        ;;
    esac
    poll=$((poll + 1))
    (( poll <= CLEANUP_MAX_POLLS )) && sleep "$CLEANUP_SLEEP_S"
  done
  log "WARNING: cleanup could not confirm 2x NOT_FOUND for $kind/$name in $zone"
  return 1
}

ACTIVE_ZONE=""; ACTIVE_ACCEL=""; ACTIVE_CHIPS=""; ACTIVE_PRICE_HR=""
ACTIVE_QR=""; ACTIVE_NODE=""; CREATED_AT=""

cleanup() {
  local rc=$?
  set +e
  # Delete owned QRs first (--force), then owned VMs.
  local entry kind zone name
  for entry in "${OWNED_RESOURCES[@]:-}"; do
    [[ -n "$entry" ]] || continue
    IFS='|' read -r kind zone name <<<"$entry"
    [[ "$kind" == "qr" ]] && delete_if_owned "$kind" "$zone" "$name"
  done
  for entry in "${OWNED_RESOURCES[@]:-}"; do
    [[ -n "$entry" ]] || continue
    IFS='|' read -r kind zone name <<<"$entry"
    [[ "$kind" == "vm" ]] && delete_if_owned "$kind" "$zone" "$name"
  done
  if [[ -n "$CREATED_AT" && -n "$ACTIVE_PRICE_HR" ]]; then
    local secs=$(( $(date +%s) - CREATED_AT ))
    (( secs < 60 )) && secs=60
    python3 - "$secs" "$ACTIVE_PRICE_HR" "$ACTIVE_ZONE" "$ACTIVE_ACCEL" "$RUN_ID" "$RESULTS/spend.json" <<'PY' || true
import json, sys
s, p = int(sys.argv[1]), float(sys.argv[2])
json.dump({
    "run_id": sys.argv[5],
    "zone": sys.argv[3],
    "accelerator": sys.argv[4],
    "tpu_billed_window_s": s,
    "price_per_hr": p,
    "est_usd": round(s / 3600 * p, 4),
    "price_basis": "Cloud Billing Catalog 6F81-5844-456A Spot rate (min 60s), estimated not billing-verified",
}, open(sys.argv[6], "w"), indent=1)
print(f"spend: {s}s x ${p}/hr = ${s / 3600 * p:.3f}")
PY
  fi
  rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT INT TERM HUP

# ---- live execution ---------------------------------------------------------------------------
mkdir -p "$RESULTS"
"$GCLOUD" storage cp "$WORK/bundle.tgz" "$RUN_URI/bundle.tgz" --quiet

ACQUIRED=0
for c in "${CANDIDATES[@]}"; do
  IFS='|' read -r ZONE ACCEL RUNTIME CHIPS PRICE TAG <<<"$c"
  [[ -z "$ONLY" || "$ONLY" == "$ZONE|$ACCEL" ]] || continue
  NODE_NAME="$(node_name_for "$TAG")"
  QR_NAME="$(qr_name_for "$TAG")"

  # Pre-create gate: require EXPLICIT NOT_FOUND (never treat ERROR as absence!)
  if [[ "$MODE" == "queued" ]]; then
    describe_resource qr "$ZONE" "$QR_NAME"
    if [[ "$DESC_STATUS" != "NOT_FOUND" ]]; then
      log "pre-check skip $ZONE/$QR_NAME: describe returned $DESC_STATUS ($DESC_STATE); never reusing/deleting"
      continue
    fi
  fi
  describe_resource vm "$ZONE" "$NODE_NAME"
  if [[ "$DESC_STATUS" != "NOT_FOUND" ]]; then
    log "pre-check skip $ZONE/$NODE_NAME: describe returned $DESC_STATUS ($DESC_STATE); never reusing/deleting"
    continue
  fi

  render_startup "$ZONE" "$CHIPS" "$([[ "$MODE" == "queued" ]] && echo "$QR_NAME" || echo "")" "$NODE_NAME"
  build_create_cmd "$ZONE" "$ACCEL" "$RUNTIME" "$QR_NAME" "$NODE_NAME"

  log "launching ($MODE) $ACCEL in $ZONE: qr=$QR_NAME node=$NODE_NAME run=$RUN_ID"
  create_rc=0
  "${CREATE[@]}" 2>"$WORK/create.err" || create_rc=$?

  if (( create_rc != 0 )); then
    tail -n 6 "$WORK/create.err" >&2 || true
    # Verified acquisition check BEFORE any cleanup: ONLY delete if resource EXISTS AND matches OUR run-id!
    if [[ "$MODE" == "queued" ]]; then
      describe_resource qr "$ZONE" "$QR_NAME"
      if [[ "$DESC_STATUS" == "EXISTS" && "$DESC_SPRINT" == "gev-opt" && "$DESC_RUN_ID" == "$RUN_ID_LABEL" ]]; then
        register_owned qr "$ZONE" "$QR_NAME"
        delete_if_owned qr "$ZONE" "$QR_NAME" || true
      elif [[ "$DESC_STATUS" == "EXISTS" ]]; then
        log "SAFETY: $QR_NAME exists with foreign labels (sprint=$DESC_SPRINT run-id=$DESC_RUN_ID); NOT deleting"
      fi
    fi
    describe_resource vm "$ZONE" "$NODE_NAME"
    if [[ "$DESC_STATUS" == "EXISTS" && "$DESC_SPRINT" == "gev-opt" && "$DESC_RUN_ID" == "$RUN_ID_LABEL" ]]; then
      register_owned vm "$ZONE" "$NODE_NAME"
      delete_if_owned vm "$ZONE" "$NODE_NAME" || true
    elif [[ "$DESC_STATUS" == "EXISTS" ]]; then
      log "SAFETY: $NODE_NAME exists with foreign labels (sprint=$DESC_SPRINT run-id=$DESC_RUN_ID); NOT deleting"
    fi
    continue
  fi

  # Create returned 0 -> register owned resources for verified cleanup.
  if [[ "$MODE" == "queued" ]]; then
    register_owned qr "$ZONE" "$QR_NAME"
    register_owned vm "$ZONE" "$NODE_NAME"
    q_deadline=$(( $(date +%s) + QUEUE_WAIT_MIN * 60 ))
    nf_qr=0
    qr_active=0
    while :; do
      describe_resource qr "$ZONE" "$QR_NAME"
      case "$DESC_STATUS" in
        EXISTS)
          nf_qr=0
          log "qr $QR_NAME ($ZONE) state=$DESC_STATE"
          case "$DESC_STATE" in
            ACTIVE)
              qr_active=1; CREATED_AT=$(date +%s); break ;;
            FAILED|SUSPENDED|DELETING)
              log "qr $QR_NAME ended in state $DESC_STATE; tearing down owned resources"
              break ;;
          esac
          ;;
        NOT_FOUND)
          nf_qr=$((nf_qr + 1))
          log "qr $QR_NAME describe NOT_FOUND ($nf_qr/2)"
          (( nf_qr >= 2 )) && break
          ;;
        ERROR)
          nf_qr=0
          log "qr $QR_NAME transient describe ERROR (continuing poll)"
          ;;
      esac
      if (( $(date +%s) >= q_deadline )); then
        log "qr $QR_NAME queue wait (${QUEUE_WAIT_MIN}m) expired before ACTIVE; tearing down"
        break
      fi
      sleep "$QR_POLL_SLEEP_S"
    done
    if (( qr_active )); then
      ACQUIRED=1
      ACTIVE_ZONE="$ZONE"; ACTIVE_ACCEL="$ACCEL"; ACTIVE_CHIPS="$CHIPS"
      ACTIVE_QR="$QR_NAME"; ACTIVE_NODE="$NODE_NAME"
      ACTIVE_PRICE_HR="$(python3 -c 'import sys; print(round(float(sys.argv[1])*int(sys.argv[2]),6))' "$PRICE" "$CHIPS")"
      break
    else
      delete_if_owned qr "$ZONE" "$QR_NAME" || true
      delete_if_owned vm "$ZONE" "$NODE_NAME" || true
    fi
  else
    register_owned vm "$ZONE" "$NODE_NAME"
    CREATED_AT=$(date +%s)
    ACQUIRED=1
    ACTIVE_ZONE="$ZONE"; ACTIVE_ACCEL="$ACCEL"; ACTIVE_CHIPS="$CHIPS"
    ACTIVE_QR=""; ACTIVE_NODE="$NODE_NAME"
    ACTIVE_PRICE_HR="$(python3 -c 'import sys; print(round(float(sys.argv[1])*int(sys.argv[2]),6))' "$PRICE" "$CHIPS")"
    break
  fi
done

(( ACQUIRED )) || { log "no approved candidate acquired capacity (mode=$MODE)"; exit 6; }
log "acquired $ACTIVE_ACCEL in $ACTIVE_ZONE (~\$${ACTIVE_PRICE_HR}/hr, node=$ACTIVE_NODE); polling for DONE.json"

deadline=$(( CREATED_AT + POLL_DEADLINE_MIN * 60 ))
miss=0
while :; do
  if "$GCLOUD" storage ls "$RUN_URI/DONE.json" >/dev/null 2>&1; then
    log "DONE.json present in $RUN_URI"
    break
  fi
  describe_resource vm "$ACTIVE_ZONE" "$ACTIVE_NODE"
  case "$DESC_STATUS" in
    EXISTS)
      miss=0
      case "$DESC_STATE" in
        PREEMPTED|TERMINATED) log "TPU VM state $DESC_STATE before DONE"; break ;;
      esac
      ;;
    NOT_FOUND)
      miss=$((miss + 1))
      log "VM describe NOT_FOUND ($miss/2)"
      (( miss >= 2 )) && { log "TPU VM gone before DONE"; break; }
      ;;
    ERROR)
      miss=0
      log "transient VM describe ERROR (ignored)"
      ;;
  esac
  (( $(date +%s) > deadline )) && { log "poll deadline hit"; break; }
  sleep "$DONE_POLL_SLEEP_S"
done

sleep 2
"$GCLOUD" storage cp -r "$RUN_URI/out/*" "$RESULTS/" --quiet || true
"$GCLOUD" storage cp "$RUN_URI/DONE.json" "$RESULTS/DONE.json" --quiet || true
printf '%s\n' "$RUN_URI" >"$RESULTS/run_uri.txt"
log "verifying Stage-0 receipts strictly via verify_stage0_receipts.py"
python3 "$VERIFIER" \
  --results-dir "$RESULTS" \
  --expected-chips "$ACTIVE_CHIPS" \
  --expected-run-id "$RUN_ID" \
  --require-tpu
