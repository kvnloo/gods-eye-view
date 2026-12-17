#!/usr/bin/env bash
# remote_l4_job.sh — runs inside a Spot L4 VM started by launch_l4_job.sh.
#
# Clones the public repo at a commit over HTTPS, installs Chrome's runtime,
# the NVIDIA GL/EGL ICD and Node 24, proves hardware WebGL on the L4
# (ANGLE gl-egl first, then Vulkan; SwiftShader and llvmpipe are refused),
# builds one bench-key dist per BUILDS entry, runs JOB from the repo root and
# copies OUT (every minute, and at the end) to OUT_GCS.
#
# Environment (from the startup script):
#   REPO_URL REF         repository and the commit the job's code comes from
#   BUILDS               "name=sha ..." dists to build: $WORK/dist_<name>
#   JOB_B64              base64 of the bash command to run (sees $WORK, $OUT, $DIST_<name>)
#   OUT_GCS LOG_GCS      where results and the runner log go
set -euo pipefail
export PATH="/snap/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"
: "${REPO_URL:?}" "${REF:?}" "${BUILDS:?}" "${JOB_B64:?}" "${OUT_GCS:?}" "${LOG_GCS:?}"

WORK=/tmp/gev-opt-work
OUT="${WORK}/out"
mkdir -p "${OUT}"
LOG_FILE="${OUT}/runner.log"
exec > >(tee -a "${LOG_FILE}") 2>&1
sync_out() { gcloud storage rsync "${OUT}" "${OUT_GCS}" --quiet >/dev/null 2>&1 || true; }
trap sync_out EXIT TERM INT

echo "=== [REMOTE] $(hostname) $(date -u +%FT%TZ) ref=${REF} builds=${BUILDS}"
for i in $(seq 1 24); do nvidia-smi >/dev/null 2>&1 && break; echo "waiting for driver ${i}"; sleep 5; done
nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv | tee "${OUT}/nvidia_smi.csv"
DRIVER_MAJOR="$(nvidia-smi --query-gpu=driver_version --format=csv,noheader | head -n1 | cut -d. -f1)"

export DEBIAN_FRONTEND=noninteractive
sudo apt-get update -qq
sudo apt-get install -y -qq git ca-certificates curl xz-utils unzip jq \
  libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 libxkbcommon0 \
  libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2t64 libpango-1.0-0 \
  libcairo2 libgtk-3-0t64 libegl1 libgles2 libgl1 libvulkan1 fonts-liberation >/dev/null
if [[ ! -f /usr/share/glvnd/egl_vendor.d/10_nvidia.json ]]; then
  sudo apt-get install -y -qq "libnvidia-gl-${DRIVER_MAJOR}" >/dev/null || sudo apt-get install -y -qq "libnvidia-gl-${DRIVER_MAJOR}-server" >/dev/null || true
fi
ls /usr/share/glvnd/egl_vendor.d/ /usr/share/vulkan/icd.d/ 2>/dev/null || true

NODE_VER=v24.14.1
if [[ "$(node -v 2>/dev/null)" != v24.* ]]; then
  curl -fsSL "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-linux-x64.tar.xz" -o /tmp/node.tar.xz
  sudo tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1
fi
node -v

git clone --quiet --filter=blob:none "${REPO_URL}" "${WORK}/gev"
cd "${WORK}/gev"
git checkout --quiet "${REF}"
PUPPETEER_SKIP_DOWNLOAD=true npm ci --no-audit --no-fund --loglevel=error
npx puppeteer browsers install chrome >/dev/null
export PUPPETEER_EXECUTABLE_PATH="$(node -e "import('puppeteer').then(async (p)=>console.log(await p.default.executablePath()))")"
echo "chrome: ${PUPPETEER_EXECUTABLE_PATH}"
[[ -x "${PUPPETEER_EXECUTABLE_PATH}" ]] || { echo "no chrome binary at ${PUPPETEER_EXECUTABLE_PATH}"; exit 3; }

cat > "${WORK}/probe.mjs" <<'PROBE'
import puppeteer from 'puppeteer';
const base = ['--enable-gpu', '--ignore-gpu-blocklist', '--disable-gpu-sandbox'];
const candidates = [
  { angle: 'gl-egl', extra: base },
  { angle: 'vulkan', extra: [...base, '--enable-features=Vulkan', '--use-vulkan=native'] },
];
const probes = [];
let selected = null;
for (const c of candidates) {
  let b;
  try {
    b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-gl=angle', `--use-angle=${c.angle}`, ...c.extra] });
    const p = await b.newPage();
    const info = await p.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl2');
      if (!gl) return { ok: false };
      const e = gl.getExtension('WEBGL_debug_renderer_info');
      return { ok: true, vendor: gl.getParameter(e.UNMASKED_VENDOR_WEBGL), renderer: gl.getParameter(e.UNMASKED_RENDERER_WEBGL) };
    });
    const gpu = await p.goto('chrome://gpu').then(() => p.evaluate(() => document.body.innerText.slice(0, 4000))).catch(() => '');
    probes.push({ ...c, ...info, gpu_page: gpu.split('\n').filter((l) => /WebGL|Rasterization|Compositing|GL_RENDERER|ANGLE/.test(l)).slice(0, 12) });
    if (/nvidia|L4/i.test(info.renderer || '') && !/swiftshader|llvmpipe|software/i.test(info.renderer)) { selected = { ...c, ...info }; break; }
  } catch (e) { probes.push({ ...c, ok: false, error: String(e.message || e) }); }
  finally { await b?.close().catch(() => {}); }
}
console.log(JSON.stringify({ selected, probes }));
if (!selected) process.exit(1);
PROBE
cp "${WORK}/probe.mjs" "${WORK}/gev/.probe.mjs"
node "${WORK}/gev/.probe.mjs" > "${OUT}/webgl_probe.json"
rm -f "${WORK}/gev/.probe.mjs"
cat "${OUT}/webgl_probe.json"
export GEV_BENCH_NO_SANDBOX=1
export GEV_BENCH_ANGLE="$(jq -r .selected.angle "${OUT}/webgl_probe.json")"
export GEV_BENCH_EXTRA_CHROME_ARGS="$(jq -r '.selected.extra | join(" ")' "${OUT}/webgl_probe.json")"
sync_out

for b in ${BUILDS}; do
  name="${b%%=*}"; sha="${b#*=}"
  src="${WORK}/src_${name}"
  git worktree add --quiet --detach "${src}" "${sha}"
  ln -s "${WORK}/gev/node_modules" "${src}/node_modules"
  (cd "${src}" && GOOGLE_MAPS_API_KEY=bench-key CESIUM_ION_TOKEN="" npx vite build --logLevel error --outDir "${WORK}/dist_${name}")
  export "DIST_${name}=${WORK}/dist_${name}"
  echo "built ${name} at ${sha}: $(du -sh "${WORK}/dist_${name}" | cut -f1)"
done

( while sleep 60; do sync_out; done ) &
SYNC_PID=$!
export WORK OUT
echo "=== [REMOTE] job start $(date -u +%FT%TZ)"
bash -c "$(echo "${JOB_B64}" | base64 -d)"
echo "=== [REMOTE] job done $(date -u +%FT%TZ)"
kill "${SYNC_PID}" 2>/dev/null || true
