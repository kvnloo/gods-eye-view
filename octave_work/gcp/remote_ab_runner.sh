#!/usr/bin/env bash
# remote_bench_runner.sh — Executes inside a Spot GCP L4 GPU or C2D CPU VM.
#
# Installs Node 24 + Chromium GPU/Vulkan runtime deps, verifies real NVIDIA L4
# hardware WebGL (refuses SwiftShader in GPU mode), runs bench_gev.mjs (A/A x2)
# and bench_photoreal.mjs (desktop x2 + 8k x2), and uploads receipt.json to GCS.

set -euo pipefail
export PATH="/snap/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"

STAGE_GCS="${1:?stage_gcs required}"
RECEIPT_GCS="${2:?receipt_gcs required}"
LOG_GCS="${3:?log_gcs required}"
MODE="${4:-gpu}"
VM_NAME="${5:-gev-opt-vm}"
ZONE="${6:-us-east1-b}"
MACHINE_TYPE="${7:-g2-standard-8}"

WORK="/tmp/gev-opt-work"
LOG_FILE="${WORK}/runner.log"
mkdir -p "${WORK}"
exec > >(tee -a "${LOG_FILE}") 2>&1

upload_log() {
  gcloud storage cp "${LOG_FILE}" "${LOG_GCS}" >/dev/null 2>&1 || true
}
trap upload_log EXIT TERM INT

echo "=== [REMOTE] Starting GEV Octave-X runner ==="
echo "Host: $(hostname) | Mode: ${MODE} | VM: ${VM_NAME} | Zone: ${ZONE} | Machine: ${MACHINE_TYPE}"
date -u

# 1. Verify NVIDIA GPU if in GPU mode
NVIDIA_SMI_JSON="{}"
if [[ "${MODE}" == "gpu" ]]; then
  echo "=== [REMOTE] Checking nvidia-smi ==="
  for i in $(seq 1 12); do
    if nvidia-smi >/dev/null 2>&1; then
      break
    fi
    echo "Waiting for NVIDIA driver (${i}/12)..."
    sleep 5
  done
  nvidia-smi
  GPU_NAME="$(nvidia-smi --query-gpu=name --format=csv,noheader | head -n1 | xargs)"
  DRIVER_VER="$(nvidia-smi --query-gpu=driver_version --format=csv,noheader | head -n1 | xargs)"
  DRIVER_MAJOR="${DRIVER_VER%%.*}"
  VRAM_MIB="$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits | head -n1 | xargs)"
  NVIDIA_SMI_JSON="$(python3 -c 'import json,sys; print(json.dumps({"gpu_name":sys.argv[1],"driver_version":sys.argv[2],"vram_mib":int(sys.argv[3])}))' "${GPU_NAME}" "${DRIVER_VER}" "${VRAM_MIB}")"
fi

# 2. Install system libraries for Chromium + Vulkan/EGL + Node 24
echo "=== [REMOTE] Installing Chromium/Vulkan/EGL libs and Node 24 ==="
export DEBIAN_FRONTEND=noninteractive
sudo apt-get update -qq
sudo apt-get install -y -qq \
  ca-certificates curl xz-utils unzip jq \
  libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 \
  libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
  libgbm1 libasound2t64 libpango-1.0-0 libcairo2 libgtk-3-0t64 \
  libegl1 libgles2 libgl1 libvulkan1 vulkan-tools \
  fonts-liberation 2>/dev/null || \
sudo apt-get install -y -qq \
  ca-certificates curl xz-utils unzip jq \
  libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 \
  libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
  libgbm1 libasound2 libpango-1.0-0 libcairo2 libgtk-3-0 \
  libegl1 libgles2 libgl1 libvulkan1 vulkan-tools \
  fonts-liberation

if [[ "${MODE}" == "gpu" ]]; then
  if [[ ! -f /usr/share/vulkan/icd.d/nvidia_icd.json && ! -f /etc/vulkan/icd.d/nvidia_icd.json ]]; then
    echo "=== [REMOTE] Installing NVIDIA GL/EGL/Vulkan ICD for driver ${DRIVER_MAJOR} ==="
    sudo apt-get install -y -qq "libnvidia-gl-${DRIVER_MAJOR}" || sudo apt-get install -y -qq "libnvidia-gl-${DRIVER_MAJOR}-server" || true
  fi
  ls -la /usr/share/vulkan/icd.d/ /etc/vulkan/icd.d/ /usr/share/glvnd/egl_vendor.d/ 2>/dev/null || true
fi

NODE_VER="v24.14.1"
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v)" != v24.* ]]; then
  curl -fsSL "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-linux-x64.tar.xz" -o /tmp/node.tar.xz
  sudo tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1
  rm -f /tmp/node.tar.xz
fi
node -v
npm -v

# 3. Unpack staged repo and octave
echo "=== [REMOTE] Downloading staged repo and octave ==="
mkdir -p "${WORK}/gev" "${WORK}/octave"
gcloud storage cp "${STAGE_GCS}/gev.tar.gz" "${WORK}/"
tar -xzf "${WORK}/gev.tar.gz" -C "${WORK}/gev"

cd "${WORK}/gev"
echo "=== [REMOTE] Installing npm dependencies and Puppeteer Chrome ==="
PUPPETEER_SKIP_DOWNLOAD=true npm ci --no-audit --no-fund
rm -rf /root/.cache/puppeteer
npx puppeteer browsers install chrome

# 4. Probe WebGL renderer across candidate ANGLE backends
echo "=== [REMOTE] Probing Chromium WebGL hardware acceleration ==="
vulkaninfo --summary 2>/dev/null | grep -A 25 "Devices:" || true
cat > "${WORK}/gev/.probe_webgl.mjs" <<'EOF'
import puppeteer from 'puppeteer';

const mode = process.argv[2] || 'gpu';
const candidates = mode === 'gpu'
  ? [
      { angle: 'vulkan', extra: ['--enable-gpu', '--ignore-gpu-blocklist', '--enable-features=Vulkan', '--use-vulkan=native', '--disable-gpu-sandbox'] },
      { angle: 'vulkan', extra: ['--enable-gpu', '--ignore-gpu-blocklist', '--enable-features=Vulkan', '--disable-gpu-sandbox'] },
      { angle: 'gl-egl', extra: ['--enable-gpu', '--ignore-gpu-blocklist', '--disable-gpu-sandbox'] },
      { angle: 'opengles', extra: ['--enable-gpu', '--ignore-gpu-blocklist', '--disable-gpu-sandbox'] },
      { angle: 'opengl', extra: ['--enable-gpu', '--ignore-gpu-blocklist', '--disable-gpu-sandbox'] },
    ]
  : [
      { angle: 'swiftshader', extra: [] },
    ];

const probes = [];
let selected = null;

for (const cand of candidates) {
  let browser;
  try {
    browser = await puppeteer.launch({
      headless: 'new',
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--use-gl=angle',
        `--use-angle=${cand.angle}`,
        ...cand.extra,
      ],
    });
    const page = await browser.newPage();
    const info = await page.evaluate(() => {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2') || c.getContext('webgl');
      if (!gl) return { ok: false, error: 'no webgl context' };
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      return {
        ok: true,
        vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
        renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
        version: gl.getParameter(gl.VERSION),
      };
    });
    probes.push({ ...cand, ...info });
    const ren = String(info.renderer || '');
    const isHwNvidia = /nvidia|l4/i.test(ren) && !/swiftshader|llvmpipe|software/i.test(ren);
    if ((mode === 'gpu' && isHwNvidia) || (mode !== 'gpu' && info.ok)) {
      selected = { ...cand, ...info };
      await browser.close();
      break;
    }
  } catch (err) {
    probes.push({ ...cand, ok: false, error: err?.message || String(err) });
  } finally {
    await browser?.close().catch(() => {});
  }
}

console.log(JSON.stringify({ mode, selected, probes }));
if (!selected) process.exit(1);
EOF

PROBE_RC=0
node "${WORK}/gev/.probe_webgl.mjs" "${MODE}" > "${WORK}/webgl_probe.json" || PROBE_RC=$?
rm -f "${WORK}/gev/.probe_webgl.mjs"
cat "${WORK}/webgl_probe.json"
if [[ "${PROBE_RC}" -ne 0 ]]; then
  echo "[ERROR] WebGL GPU probe failed (rc=${PROBE_RC})"
  exit "${PROBE_RC}"
fi

SELECTED_ANGLE="$(jq -r '.selected.angle' "${WORK}/webgl_probe.json")"
SELECTED_EXTRA="$(jq -r '.selected.extra | join(" ")' "${WORK}/webgl_probe.json")"
export GEV_BENCH_NO_SANDBOX=1
export GEV_BENCH_ANGLE="${SELECTED_ANGLE}"
export GEV_BENCH_EXTRA_CHROME_ARGS="${SELECTED_EXTRA}"

echo "=== [REMOTE] Selected ANGLE backend: ${GEV_BENCH_ANGLE} (extra: ${GEV_BENCH_EXTRA_CHROME_ARGS}) ==="
upload_log


# ===== A/B plan: baseline (A) vs candidate (B), 8K photoreal on the L4 =====
# Staged: gev.tar.gz = candidate B, gev_base.tar.gz = baseline A (src from the
# pre-fix commit). Both get the SAME bench harness (B's bench_photoreal.mjs).
PLAN_N="${GEV_AB_N:-8}"
SCENARIOS="${GEV_AB_SCENARIOS:-8k}"
SHOTS="${WORK}/shots"
PROF_DIR=""  # opt-in diagnostic CPU profiles (GEV_AB_PROFILE=1); never set for scored runs
[[ -n "${GEV_AB_PROFILE:-}${GEV_AB_TRACE:-}" ]] && { PROF_DIR="${WORK}/prof"; mkdir -p "${PROF_DIR}"; }
mkdir -p "${SHOTS}" "${WORK}/ab"

mkdir -p "${WORK}/base"
gcloud storage cp "${STAGE_GCS}/gev_base.tar.gz" "${WORK}/" 
tar -xzf "${WORK}/gev_base.tar.gz" -C "${WORK}/base"
ln -sfn "${WORK}/gev/node_modules" "${WORK}/base/node_modules"
cp "${WORK}/gev/octave_work/bench_photoreal.mjs" "${WORK}/base/octave_work/bench_photoreal.mjs"

echo "=== [REMOTE] Building dist_B (candidate) ==="
(cd "${WORK}/gev" && GOOGLE_MAPS_API_KEY=benchkey CESIUM_ION_TOKEN="" npx vite build --outDir "${WORK}/dist_B")
echo "=== [REMOTE] Building dist_A (baseline) ==="
(cd "${WORK}/base" && GOOGLE_MAPS_API_KEY=benchkey CESIUM_ION_TOKEN="" npx vite build --outDir "${WORK}/dist_A")
upload_log

run_arm() { # arm scenario idx
  local arm="$1" sc="$2" idx="$3" root dist
  if [[ "${arm}" == "A" ]]; then root="${WORK}/base"; dist="${WORK}/dist_A"; else root="${WORK}/gev"; dist="${WORK}/dist_B"; fi
  local out="${WORK}/ab/${sc}_${arm}_${idx}.json"
  local diag=""; [[ "${sc}" == *+* ]] && diag="${sc#*+}"
  (cd "${root}" && GEV_BENCH_PROFILE="${PROF_DIR}" GEV_BENCH_TRACE="${GEV_AB_TRACE:-}" GEV_BENCH_DIAG="${diag}" node octave_work/bench_photoreal.mjs --label "${arm}${idx}" --dist "${dist}" --repo-root "${root}" \
      --scenario "${sc%%+*}" --runs 1 --screenshot-dir "${SHOTS}" 2> "${WORK}/ab/${sc}_${arm}_${idx}.err" | tail -n1 > "${out}") || echo "{\"error\":\"bench_failed\",\"arm\":\"${arm}\",\"idx\":${idx}}" > "${out}"
  echo "[AB] ${sc} ${arm}${idx}: $(jq -c 'if .runs then {orbit_p50:.runs[0].orbit_p50_ms,orbit_p95:.runs[0].orbit_p95_ms,in_p95:.runs[0].input_latency_p95_ms,heap_mb:.runs[0].js_heap_used_mb,idle_fps:.runs[0].idle_gpu_fps,mot_w:.runs[0].canvas_motion.w,park_w:.runs[0].canvas_after_idle.w} else . end' "${out}" 2>/dev/null || head -c 300 "${out}")"
}

for sc in ${SCENARIOS//,/ }; do
  # ABBA blocks: A B B A, repeated PLAN_N/2 times -> n = PLAN_N per arm
  blocks=$(( PLAN_N / 2 ))
  ia=0; ib=0
  for b in $(seq 1 "${blocks}"); do
    run_arm A "${sc}" "${ia}"; ia=$((ia+1))
    run_arm B "${sc}" "${ib}"; ib=$((ib+1))
    run_arm B "${sc}" "${ib}"; ib=$((ib+1))
    run_arm A "${sc}" "${ia}"; ia=$((ia+1))
    upload_log
  done
  SHOTS_GCS="${RECEIPT_GCS%/receipt.json}/shots"
  gcloud storage cp "${SHOTS}/"*"_${sc}_"*.png "${SHOTS_GCS}/" >/dev/null 2>&1 || true
done

echo "=== [REMOTE] Assembling AB receipt ==="
python3 - <<PY
import json, glob, os, platform, subprocess
from datetime import datetime, timezone
from pathlib import Path
work = Path("${WORK}")
arms = {}
for f in sorted(glob.glob(str(work / "ab" / "*.json"))):
    name = os.path.basename(f)[:-5]
    sc, arm, idx = name.rsplit("_", 2)
    try:
        d = json.loads(Path(f).read_text())
    except Exception as e:
        d = {"error": str(e)}
    arms.setdefault(sc, {}).setdefault(arm, []).append({"idx": int(idx), "result": d})
receipt = {
    "ts_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "kind": "gev-opt-8k-ab",
    "mode": "${MODE}", "vm_name": "${VM_NAME}", "zone": "${ZONE}", "machine_type": "${MACHINE_TYPE}",
    "platform": platform.platform(),
    "node_version": subprocess.check_output(["node", "-v"], text=True).strip(),
    "nvidia_smi": json.loads('${NVIDIA_SMI_JSON}'),
    "webgl_probe": json.loads((work / "webgl_probe.json").read_text())["selected"],
    "n_per_arm": ${PLAN_N},
    "design": "ABBA",
    "arms": arms,
}
(work / "receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")
print("Wrote receipt", (work / "receipt.json").stat().st_size)
PY
SHOTS_GCS="${RECEIPT_GCS%/receipt.json}/shots"
gcloud storage cp -r "${SHOTS}/*" "${SHOTS_GCS}/" || true
gcloud storage cp "${WORK}/ab/"*.err "${SHOTS_GCS}/../logs/" || true
[[ -n "${PROF_DIR}" ]] && gzip -f "${PROF_DIR}/"*.trace.json 2>/dev/null; [[ -n "${PROF_DIR}" ]] && gcloud storage cp "${PROF_DIR}/"* "${SHOTS_GCS}/../prof/" || true
echo "=== [REMOTE] Uploading receipt.json to ${RECEIPT_GCS} ==="
gcloud storage cp "${WORK}/receipt.json" "${RECEIPT_GCS}"
echo "=== [REMOTE] Completed successfully ==="
