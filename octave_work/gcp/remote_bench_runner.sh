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
gcloud storage cp "${STAGE_GCS}/gev.tar.gz" "${STAGE_GCS}/octave.tar.gz" "${WORK}/"
tar -xzf "${WORK}/gev.tar.gz" -C "${WORK}/gev"
tar -xzf "${WORK}/octave.tar.gz" -C "${WORK}/octave"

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
export OCTAVE_PATH="${WORK}/octave"

echo "=== [REMOTE] Selected ANGLE backend: ${GEV_BENCH_ANGLE} (extra: ${GEV_BENCH_EXTRA_CHROME_ARGS}) ==="
upload_log

# 5. Build standard keyless dist/ and photorealistic dist_photoreal/
echo "=== [REMOTE] Building production dist/ (keyless) ==="
GOOGLE_MAPS_API_KEY="" CESIUM_ION_TOKEN="" npm run build

echo "=== [REMOTE] Building dist_photoreal/ (GOOGLE_MAPS_API_KEY=bench-key) ==="
rm -rf "${WORK}/dist_photoreal"
GOOGLE_MAPS_API_KEY=bench-key CESIUM_ION_TOKEN="" npx vite build --outDir "${WORK}/dist_photoreal"

# 6. Run bench_gev.mjs A/A paired check (2 consecutive runs)
echo "=== [REMOTE] Running bench_gev.mjs A/A Run 1 ==="
node octave_work/bench_gev.mjs --seed 20261216 --verbose > "${WORK}/bench_gev_aa1.stdout"
tail -n1 "${WORK}/bench_gev_aa1.stdout" > "${WORK}/bench_gev_aa1.json"

echo "=== [REMOTE] Running bench_gev.mjs A/A Run 2 ==="
node octave_work/bench_gev.mjs --seed 20261216 --verbose > "${WORK}/bench_gev_aa2.stdout"
tail -n1 "${WORK}/bench_gev_aa2.stdout" > "${WORK}/bench_gev_aa2.json"

# 7. Run bench_photoreal.mjs (desktop x2 + 8k x2)
echo "=== [REMOTE] Running bench_photoreal.mjs (desktop x2) ==="
node octave_work/bench_photoreal.mjs --label champion-l4 --dist "${WORK}/dist_photoreal" --scenario desktop --runs 2 > "${WORK}/photoreal_desktop.stdout"
tail -n1 "${WORK}/photoreal_desktop.stdout" > "${WORK}/photoreal_desktop.json"

echo "=== [REMOTE] Running bench_photoreal.mjs (8k 7680x4320 x2) ==="
node octave_work/bench_photoreal.mjs --label champion-l4 --dist "${WORK}/dist_photoreal" --scenario 8k --runs 2 > "${WORK}/photoreal_8k.stdout"
tail -n1 "${WORK}/photoreal_8k.stdout" > "${WORK}/photoreal_8k.json"

# 8. Assemble structured Stage-0 receipt JSON
echo "=== [REMOTE] Assembling receipt.json ==="
python3 - <<PY
import json, platform, subprocess
from datetime import datetime, timezone
from pathlib import Path

work = Path("${WORK}")
probe = json.loads((work / "webgl_probe.json").read_text())
aa1 = json.loads((work / "bench_gev_aa1.json").read_text())
aa2 = json.loads((work / "bench_gev_aa2.json").read_text())
p_desk = json.loads((work / "photoreal_desktop.json").read_text())
p_8k = json.loads((work / "photoreal_8k.json").read_text())

def rel_diff_pct(a, b):
    denom = (abs(a) + abs(b)) / 2.0
    if denom == 0:
        return 0.0
    return round(abs(a - b) / denom * 100.0, 3)

sc1 = {s["scenario"]: s for s in aa1.get("scenarios", [])}
sc2 = {s["scenario"]: s for s in aa2.get("scenarios", [])}

aa_summary = {
    "composite_ms_run1": aa1.get("composite_ms"),
    "composite_ms_run2": aa2.get("composite_ms"),
    "composite_rel_diff_pct": rel_diff_pct(aa1.get("composite_ms", 0), aa2.get("composite_ms", 0)),
    "scenarios": {},
}
for name in ("desktop_local", "desktop_4g", "mobile_4g", "desktop_warm"):
    if name in sc1 and name in sc2:
        r1, r2 = sc1[name], sc2[name]
        aa_summary["scenarios"][name] = {
            "fcp_ms": [r1["fcp_ms"], r2["fcp_ms"], rel_diff_pct(r1["fcp_ms"], r2["fcp_ms"])],
            "first_canvas_ms": [r1["first_canvas_ms"], r2["first_canvas_ms"], rel_diff_pct(r1["first_canvas_ms"], r2["first_canvas_ms"])],
            "cover_hidden_ms": [r1["cover_hidden_ms"], r2["cover_hidden_ms"], rel_diff_pct(r1["cover_hidden_ms"], r2["cover_hidden_ms"])],
            "tbt_ms": [r1["tbt_ms"], r2["tbt_ms"], rel_diff_pct(r1["tbt_ms"], r2["tbt_ms"])],
            "orbit_frame_p95_ms": [r1["orbit_frame_p95_ms"], r2["orbit_frame_p95_ms"], rel_diff_pct(r1["orbit_frame_p95_ms"], r2["orbit_frame_p95_ms"])],
            "idle_gpu_fps": [r1["idle_gpu_fps"], r2["idle_gpu_fps"]],
            "js_heap_used_mb": [r1["js_heap_used_mb"], r2["js_heap_used_mb"]],
            "guards_ok": (
                r1["canvas_non_blank"] == 1 and r2["canvas_non_blank"] == 1
                and r1["console_errors"] == 0 and r2["console_errors"] == 0
                and r1["page_errors"] == 0 and r2["page_errors"] == 0
                and r1["failed_local_requests"] == 0 and r2["failed_local_requests"] == 0
            ),
        }

receipt = {
    "ts_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "base_commit": "f28fff8e9b9412347ae9443de44f5fc1eb89307a",
    "mode": "${MODE}",
    "vm_name": "${VM_NAME}",
    "zone": "${ZONE}",
    "machine_type": "${MACHINE_TYPE}",
    "platform": platform.platform(),
    "node_version": subprocess.check_output(["node", "-v"], text=True).strip(),
    "nvidia_smi": json.loads('${NVIDIA_SMI_JSON}'),
    "webgl_probe": probe["selected"],
    "bench_gev_aa": {
        "summary": aa_summary,
        "run1": aa1,
        "run2": aa2,
    },
    "bench_photoreal_desktop": p_desk,
    "bench_photoreal_8k": p_8k,
}

out = work / "receipt.json"
out.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
print("Wrote", out, "size=", out.stat().st_size)
PY

echo "=== [REMOTE] Uploading receipt.json to ${RECEIPT_GCS} ==="
gcloud storage cp "${WORK}/receipt.json" "${RECEIPT_GCS}"
echo "=== [REMOTE] Completed successfully ==="
