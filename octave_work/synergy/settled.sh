#!/usr/bin/env bash
# Separate follow-up to the cold ABBA panel in an isolated GPU guest.
# Same build, same cameras and fixture, with 15 s to let imagery settle.
set -euo pipefail
: "${RECEIPTS:?GCS receipt directory required}"
test ! -e .git && test ! -e dist || exit 1
ln -s candidate dist
cp candidate.config server/standalone/vite.config.js
python3 octave_work/synergy/active.py
python3 - <<'PY'
from pathlib import Path

path = Path("octave_work/active.mjs")
source = path.read_text()
marker = "    const probe = await page.evaluate(() => {"
assert source.count(marker) == 1
source = source.replace(marker, "    await new Promise(r => setTimeout(r, 15000));\n" + marker)
marker = "        contextLost: !gl || gl.isContextLost(),"
assert source.count(marker) == 1
source = source.replace(marker, marker + """
        cesiumRenderer: gl?.getExtension('WEBGL_debug_renderer_info') ?
          gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL) : null,
        tilesLoaded: viewer.scene.globe.tilesLoaded,""")
path.write_text(source)
PY
mkdir results
cp "$WORK/webgl_probe.json" SCORING_COMMIT results/
for n in {1..8}; do
  node octave_work/active.mjs --scenarios desktop_local --seed 20261216 --verbose \
    --screenshot-dir "results/$n" > "results/$n.json"
  jq -e '.ok and (.scenarios[0].probe | (.cesiumRenderer | contains("NVIDIA") and contains("L4")) and (.canvas==[1920,1080]) and (.contextLost==false) and (.start != .end))' "results/$n.json" >/dev/null
  upload_log
done
