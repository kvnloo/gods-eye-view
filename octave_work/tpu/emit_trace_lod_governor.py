#!/usr/bin/env python3
"""Write the TPU search's tables into src/render/cesium/traceLodGovernor.js.

    python3 octave_work/tpu/emit_trace_lod_governor.py governor_params.json --run <run-id>

Only the block between the `<generated:trace-lod-tables>` markers changes.
Knobs are written in the governor's own order, so the same params always
produce the same file (run `npx prettier --write` on it afterwards).
"""

import argparse
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TARGET = ROOT / "src/render/cesium/traceLodGovernor.js"
ORDER = [
    "maximumScreenSpaceError",
    "skipLevelOfDetail",
    "baseScreenSpaceError",
    "skipScreenSpaceErrorFactor",
    "skipLevels",
    "immediatelyLoadDesiredLevelOfDetail",
    "loadSiblings",
    "cullRequestsWhileMoving",
    "cullRequestsWhileMovingMultiplier",
    "progressiveResolutionHeightFraction",
    "foveatedScreenSpaceError",
    "foveatedConeSize",
    "foveatedTimeDelay",
    "dynamicScreenSpaceError",
    "dynamicScreenSpaceErrorDensity",
    "dynamicScreenSpaceErrorFactor",
    "maximumRequests",
    "requestsByServer",
]


def js(v):
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        return repr(int(v)) if v.is_integer() else repr(v)
    raise TypeError(v)


def table(t: dict) -> str:
    unknown = set(t) - set(ORDER)
    assert not unknown, unknown
    body = ", ".join(f"{k}: {js(t[k])}" for k in ORDER if k in t)
    return f"Object.freeze({{ {body} }})" if body else "Object.freeze({})"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("params")
    ap.add_argument("--run", required=True)
    ap.add_argument("--target", default=str(TARGET))
    a = ap.parse_args()
    g = json.loads(Path(a.params).read_text())
    assert g["schema"] == "gev-opt-tpu-trace-lod/1", g["schema"]
    tables = g["tables"]
    assert "maximumScreenSpaceError" not in tables["settle"], "settle may not change the error"
    block = (
        "// <generated:trace-lod-tables>\n"
        "export const TRACE_LOD_TABLES = Object.freeze({\n"
        f"  schema: '{g['schema']}',\n"
        f"  run: '{a.run}',\n"
        f"  sse: {js(g['defaults']['maximumScreenSpaceError'])},\n"
        f"  descend: {table(tables['descend'])},\n"
        f"  lateral: {table(tables['lateral'])},\n"
        f"  settle: {table(tables['settle'])},\n"
        "});\n"
        "// </generated:trace-lod-tables>"
    )
    target = Path(a.target)
    src = target.read_text()
    pat = re.compile(r"// <generated:trace-lod-tables>.*?// </generated:trace-lod-tables>", re.S)
    assert len(pat.findall(src)) == 1
    target.write_text(pat.sub(lambda _: block, src))
    print(block)


if __name__ == "__main__":
    main()
