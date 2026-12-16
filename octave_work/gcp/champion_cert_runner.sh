#!/usr/bin/env bash
# champion_cert_runner.sh — runs inside one Spot NVIDIA L4 VM for gev-champion-stack-v1.
#
# Installs the Chromium/Vulkan runtime and Node 24, refuses to continue unless Chromium
# reports a hardware NVIDIA renderer (no SwiftShader/llvmpipe), unpacks the three prebuilt
# trees (genesis, base, champion), then runs the job lines it is given, syncing every
# finished run to GCS as it goes.
#
# usage: champion_cert_runner.sh STAGE_GCS RESULT_GCS VM_NAME ZONE MACHINE_TYPE
# The job lines come from instance metadata `cert-jobs` (one champion_cert_vm.py argument
# list per line, e.g. `gev --blocks 0-1`).
set -euo pipefail
export PATH="/snap/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"

STAGE_GCS="${1:?stage_gcs}"
RESULT_GCS="${2:?result_gcs}"
VM_NAME="${3:?vm_name}"
ZONE="${4:?zone}"
MACHINE_TYPE="${5:-g2-standard-8}"

WORK="/tmp/gev-cert"
OUT="${WORK}/out"
LOG="${OUT}/runner.log"
mkdir -p "${WORK}" "${OUT}"
exec > >(tee -a "${LOG}") 2>&1
sync_out() { gcloud storage rsync -r "${OUT}" "${RESULT_GCS}" >/dev/null 2>&1 || true; }
trap sync_out EXIT TERM INT

echo "=== [cert] ${VM_NAME} ${ZONE} ${MACHINE_TYPE} $(date -u +%FT%TZ)"
JOBS="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/attributes/cert-jobs)"
echo "jobs:"; echo "${JOBS}"

for i in $(seq 1 24); do nvidia-smi >/dev/null 2>&1 && break; echo "waiting for NVIDIA driver (${i}/24)"; sleep 5; done
nvidia-smi
GPU_NAME="$(nvidia-smi --query-gpu=name --format=csv,noheader | head -n1 | xargs)"
DRIVER_VER="$(nvidia-smi --query-gpu=driver_version --format=csv,noheader | head -n1 | xargs)"
DRIVER_MAJOR="${DRIVER_VER%%.*}"
case "${GPU_NAME}" in *L4*) ;; *) echo "[ERROR] not an L4: ${GPU_NAME}"; exit 3 ;; esac

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl xz-utils unzip jq \
  libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 libxkbcommon0 \
  libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2t64 libpango-1.0-0 \
  libcairo2 libgtk-3-0t64 libegl1 libgles2 libgl1 libvulkan1 vulkan-tools fonts-liberation
if [[ ! -f /usr/share/vulkan/icd.d/nvidia_icd.json && ! -f /etc/vulkan/icd.d/nvidia_icd.json ]]; then
  apt-get install -y -qq "libnvidia-gl-${DRIVER_MAJOR}" || apt-get install -y -qq "libnvidia-gl-${DRIVER_MAJOR}-server" || true
fi

NODE_VER="v24.14.1"
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v)" != v24.* ]]; then
  curl -fsSL "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-linux-x64.tar.xz" -o /tmp/node.tar.xz
  tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1
  rm -f /tmp/node.tar.xz
fi
node -v

echo "=== [cert] fetching trees"
gcloud storage cp "${STAGE_GCS}/trees.tar.gz" "${WORK}/trees.tar.gz"
mkdir -p "${WORK}/trees"
tar -xzf "${WORK}/trees.tar.gz" -C "${WORK}/trees"
TREES="${WORK}/trees"
cd "${TREES}/champ"
PUPPETEER_SKIP_DOWNLOAD=true npm ci --no-audit --no-fund
rm -rf /root/.cache/puppeteer
npx puppeteer browsers install chrome
for arm in gen base; do ln -sfn "${TREES}/champ/node_modules" "${TREES}/${arm}/node_modules"; done

echo "=== [cert] probing WebGL"
vulkaninfo --summary 2>/dev/null | grep -A 25 "Devices:" || true
cat > "${TREES}/champ/.probe_webgl.mjs" <<'EOF'
import puppeteer from 'puppeteer';
const candidates = [
  { angle: 'vulkan', extra: ['--enable-gpu', '--ignore-gpu-blocklist', '--enable-features=Vulkan', '--use-vulkan=native', '--disable-gpu-sandbox'] },
  { angle: 'vulkan', extra: ['--enable-gpu', '--ignore-gpu-blocklist', '--enable-features=Vulkan', '--disable-gpu-sandbox'] },
  { angle: 'gl-egl', extra: ['--enable-gpu', '--ignore-gpu-blocklist', '--disable-gpu-sandbox'] },
  { angle: 'opengles', extra: ['--enable-gpu', '--ignore-gpu-blocklist', '--disable-gpu-sandbox'] },
];
const probes = [];
let selected = null;
for (const cand of candidates) {
  let browser;
  try {
    browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--use-gl=angle', `--use-angle=${cand.angle}`, ...cand.extra] });
    const page = await browser.newPage();
    const info = await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl2');
      if (!gl) return { ok: false, error: 'no webgl2' };
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      return { ok: true, vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : null, renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null };
    });
    probes.push({ ...cand, ...info });
    const r = String(info.renderer || '');
    if (/nvidia|l4/i.test(r) && !/swiftshader|llvmpipe|software/i.test(r)) { selected = { ...cand, ...info }; break; }
  } catch (err) {
    probes.push({ ...cand, ok: false, error: String(err?.message || err) });
  } finally {
    await browser?.close().catch(() => {});
  }
}
console.log(JSON.stringify({ selected, probes }));
process.exit(selected ? 0 : 1);
EOF
PROBE_RC=0
( cd "${TREES}/champ" && node .probe_webgl.mjs > "${OUT}/webgl_probe.json" ) || PROBE_RC=$?
rm -f "${TREES}/champ/.probe_webgl.mjs"
cat "${OUT}/webgl_probe.json"
[[ "${PROBE_RC}" -eq 0 ]] || { echo "[ERROR] no hardware NVIDIA WebGL renderer"; exit 4; }
export GEV_BENCH_NO_SANDBOX=1
export GEV_BENCH_ANGLE="$(jq -r '.selected.angle' "${OUT}/webgl_probe.json")"
export GEV_BENCH_EXTRA_CHROME_ARGS="$(jq -r '.selected.extra | join(" ")' "${OUT}/webgl_probe.json")"
python3 - <<PY
import json, platform, subprocess
probe = json.load(open("${OUT}/webgl_probe.json"))["selected"]
json.dump({"vm": "${VM_NAME}", "zone": "${ZONE}", "machine_type": "${MACHINE_TYPE}", "gpu": "${GPU_NAME}",
           "driver": "${DRIVER_VER}", "angle": probe["angle"], "renderer": probe["renderer"],
           "node": subprocess.check_output(["node", "-v"], text=True).strip(),
           "platform": platform.platform()}, open("${OUT}/meta.json", "w"), indent=2)
PY
sync_out

echo "=== [cert] running jobs"
RC=0
while IFS= read -r line; do
  [[ -z "${line// }" ]] && continue
  echo "--- job: ${line}"
  # shellcheck disable=SC2086
  python3 "${TREES}/champ/octave_work/champion_cert_vm.py" ${line} --trees "${TREES}" --out "${OUT}" --sync "${RESULT_GCS}" --tag "${VM_NAME}" || RC=$?
done <<< "${JOBS}"

sync_out
printf '{"ok":%s,"rc":%d,"vm":"%s","zone":"%s","ts":"%s"}\n' "$([ ${RC} -eq 0 ] && echo true || echo false)" "${RC}" "${VM_NAME}" "${ZONE}" "$(date -u +%FT%TZ)" > "${OUT}/status.json"
sync_out
echo "=== [cert] done rc=${RC}"
