#!/usr/bin/env bash
# multilayer_vm_runner.sh: runs inside a Spot NVIDIA L4 VM (as the GCE startup-script body).
# Clones the public repo, builds the control arm A (CTRL_SHA product code) and the candidate arm B
# (CAND_SHA) with the identical candidate benchmark sources, runs the dense n=8 ABBA panel on the
# hardware-composited L4, scores it, and uploads runs.jsonl + score.json + logs to GCS.
# __PLACEHOLDERS__ are filled in by launch_multilayer_bench.sh.
set -uo pipefail
export HOME=/root
export PATH="/snap/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
shutdown -h +55 "gev-opt runaway fuse" >/dev/null 2>&1 || true

RUN_ID="__RUN_ID__"; CAND_SHA="__CAND_SHA__"; CTRL_SHA="__CTRL_SHA__"
OUT_GCS="__OUT_GCS__"; REPO_URL="https://github.com/kvnloo/gods-eye-view.git"
export ML_BLOCKS="__BLOCKS__"   # ABBA blocks (8 for certification)
PANELS="__PANELS__"   # space separated: dense and/or four
WORK=/tmp/gev-opt-work; mkdir -p "$WORK"; LOG="$WORK/runner.log"
exec > >(tee -a "$LOG") 2>&1
upload() { gcloud storage cp "$LOG" "$OUT_GCS/runner.log" >/dev/null 2>&1 || true; }
finish() {
  rc=$1
  printf '{"ok":%s,"rc":%d,"ts":"%s"}\n' "$([ "$rc" -eq 0 ] && echo true || echo false)" "$rc" "$(date -u +%FT%TZ)" > "$WORK/status.json"
  upload; gcloud storage cp "$WORK/status.json" "$OUT_GCS/status.json" >/dev/null 2>&1 || true
}
fail() { echo "[FATAL] $*"; finish 1; exit 1; }
echo "=== run $RUN_ID cand=$CAND_SHA ctrl=$CTRL_SHA panels=$PANELS"; date -u

for i in $(seq 1 24); do nvidia-smi >/dev/null 2>&1 && break; echo "waiting for NVIDIA driver $i"; sleep 10; done
nvidia-smi || fail "no nvidia-smi"
GPU_NAME="$(nvidia-smi --query-gpu=name --format=csv,noheader | head -n1 | xargs)"
DRIVER_VER="$(nvidia-smi --query-gpu=driver_version --format=csv,noheader | head -n1 | xargs)"
echo "gpu=$GPU_NAME driver=$DRIVER_VER"
case "$GPU_NAME" in *L4*) ;; *) fail "not an L4: $GPU_NAME";; esac

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl xz-utils unzip jq git python3 \
  libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 libxkbcommon0 \
  libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2t64 libpango-1.0-0 libcairo2 \
  libgtk-3-0t64 libegl1 libgles2 libgl1 libvulkan1 vulkan-tools fonts-liberation \
  || fail "apt packages"
if [ ! -f /usr/share/glvnd/egl_vendor.d/10_nvidia.json ]; then
  apt-get install -y -qq "libnvidia-gl-${DRIVER_VER%%.*}" || apt-get install -y -qq "libnvidia-gl-${DRIVER_VER%%.*}-server" || true
fi
ls /usr/share/glvnd/egl_vendor.d/ 2>/dev/null || true
NODE_VER=v24.14.1
curl -fsSL "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-linux-x64.tar.xz" -o /tmp/node.tar.xz || fail "node download"
tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1; node -v; npm -v

cd "$WORK"
git clone --quiet "$REPO_URL" repo || fail "clone"
cd repo
git checkout --quiet "$CAND_SHA" || fail "checkout cand"
test "$(git rev-parse HEAD)" = "$(git rev-parse "$CAND_SHA")" || fail "cand sha mismatch"
git worktree add --quiet --detach "$WORK/ctrl" "$CTRL_SHA" || fail "worktree ctrl"
# The harness must be identical for both arms: copy the candidate's benchmark sources into control.
mkdir -p "$WORK/ctrl/octave_work/multilayer"
cp octave_work/multilayer/scene.js "$WORK/ctrl/octave_work/multilayer/scene.js"
cp octave_work/bench_multilayer.mjs "$WORK/ctrl/octave_work/bench_multilayer.mjs"
if ! diff -q package-lock.json "$WORK/ctrl/package-lock.json" >/dev/null; then echo "[WARN] package-lock differs between arms"; fi

PUPPETEER_SKIP_DOWNLOAD=true npm ci --no-audit --no-fund || fail "npm ci"
npx puppeteer browsers install chrome || fail "chrome install"
ln -s "$WORK/repo/node_modules" "$WORK/ctrl/node_modules"

# Hardware probe with the bench's own flags.
cat > "$WORK/probe.mjs" <<'JS'
import puppeteer from 'puppeteer';
const b = await puppeteer.launch({ headless: true, args: ['--no-sandbox','--disable-dev-shm-usage','--enable-gpu','--ignore-gpu-blocklist','--use-gl=angle','--use-angle=gl-egl','--disable-software-rasterizer','--disable-gpu-sandbox'] });
const p = await b.newPage();
const r = await p.evaluate(() => { const gl = document.createElement('canvas').getContext('webgl2'); return gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL); });
const cdp = await b.target().createCDPSession();
const { gpu } = await cdp.send('SystemInfo.getInfo');
console.log(JSON.stringify({ renderer: r, compositing: gpu.featureStatus.gpu_compositing }));
await b.close();
JS
cp "$WORK/probe.mjs" "$WORK/repo/probe.mjs"
PROBE="$(node "$WORK/repo/probe.mjs" 2>&1 | tail -n1)"; rm -f "$WORK/repo/probe.mjs"
echo "probe: $PROBE"
echo "$PROBE" | grep -Eq 'NVIDIA.*L4' || fail "no hardware L4 renderer: $PROBE"
echo "$PROBE" | grep -q '"compositing":"enabled' || fail "gpu compositing not enabled: $PROBE"

(cd "$WORK/ctrl" && node octave_work/bench_multilayer.mjs build "$WORK/armA") || fail "build A"
(cd "$WORK/repo" && node octave_work/bench_multilayer.mjs build "$WORK/armB") || fail "build B"
upload

cd "$WORK/repo"; RC=0
for panel in $([ "__PROFILE__" = 2 ] || echo "$PANELS"); do
  rm -f runs.jsonl
  if [ "$panel" = dense ]; then export DENSE_ROADS=1; else unset DENSE_ROADS; fi
  echo "=== panel $panel start $(date -u +%T)"
  node octave_work/bench_multilayer.mjs run "$WORK/armA" "$WORK/armB" > "$WORK/run_$panel.stdout" 2> "$WORK/run_$panel.stderr" || RC=$?
  echo "=== panel $panel rc=$RC end $(date -u +%T)"; tail -n 20 "$WORK/run_$panel.stderr"
  python3 octave_work/multilayer/score.py runs.jsonl > "$WORK/score_$panel.json" 2> "$WORK/score_$panel.err" || true
  cat "$WORK/score_$panel.json" | head -80; cat "$WORK/score_$panel.err"
  gcloud storage cp runs.jsonl "$OUT_GCS/runs_$panel.jsonl"
  gcloud storage cp "$WORK/score_$panel.json" "$OUT_GCS/score_$panel.json" || true
  gcloud storage cp "$WORK/run_$panel.stderr" "$OUT_GCS/run_$panel.stderr" || true
done
if [ "__PROFILE__" = 1 ]; then
  # Allocation attribution on the real L4 (unminified candidate, sampling heap profiler).
  (cd "$WORK/repo" && node octave_work/multilayer/build_dbg.mjs "$WORK/armBd" && DENSE_ROADS=1 timeout 1500 node octave_work/multilayer/profile_heap.mjs "$WORK/armBd" gpu > "$WORK/profile_l4.log" 2>&1) || true
  gcloud storage cp "$WORK/profile_l4.log" "$OUT_GCS/profile_l4.log" || true
fi
if [ "__PROFILE__" = 2 ]; then
  # Used vs live heap on the real L4, with the V8 GC trace, for each arm (no profiler attached).
  for arm in B A; do
    (cd "$WORK/repo" && DENSE_ROADS=1 TRACE_GC=1 timeout 900 node octave_work/multilayer/heap_probe.mjs "$WORK/arm$arm" gpu > "$WORK/heap_$arm.log" 2>&1) || true
    gcloud storage cp "$WORK/heap_$arm.log" "$OUT_GCS/heap_$arm.log" || true
  done
fi
nvidia-smi -q > "$WORK/nvidia_smi.txt" 2>&1; gcloud storage cp "$WORK/nvidia_smi.txt" "$OUT_GCS/nvidia_smi.txt" || true
finish "$RC"
