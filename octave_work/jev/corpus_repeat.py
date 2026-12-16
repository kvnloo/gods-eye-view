#!/usr/bin/env python3
"""Freeze a second fresh evaluation while reusing the preregistered training corpus."""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
from pathlib import Path

from corpus_gen import Generator, LABELS, SIZES, model_input
from corpus_v2 import V1_HELDOUT_SHA, sample, text_key

SEED = 2026121603

def line(row):
    return json.dumps({"id": row["id"], "input": model_input(row), "label": row["label"],
                       "template": row["template"]}, sort_keys=True, separators=(",", ":")) + "\n"

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--previous", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    args = parser.parse_args()
    g = Generator()
    v1 = g.build()["heldout"]
    if hashlib.sha256("".join(map(line, v1)).encode()).hexdigest() != V1_HELDOUT_SHA:
        raise ValueError("historical held-out content changed")
    manifest = json.loads((args.previous / "manifest.json").read_text())
    blocked = {"v1_heldout": {text_key(row) for row in v1}}
    args.out_dir.mkdir(parents=True, exist_ok=True)
    for split, meta in manifest["splits"].items():
        src = args.previous / f"{split}.jsonl"
        blob = src.read_bytes()
        if hashlib.sha256(blob).hexdigest() != meta["sha256"]:
            raise ValueError(f"previous {split} content changed")
        blocked["previous_heldout" if split == "heldout" else split] = {
            text_key({"text": json.loads(item)["input"].split(": ", 1)[1]})
            for item in blob.splitlines()
        }
        if split != "heldout":
            shutil.copyfile(src, args.out_dir / src.name)
    heldout, new_keys = sample(g, "heldout", SIZES["heldout"], LABELS,
                               set().union(*blocked.values()), seed=SEED)
    for index, row in enumerate(heldout):
        row["id"] = f"heldout-{index:05d}"
    raw = "".join(map(line, heldout)).encode()
    (args.out_dir / "heldout.jsonl").write_bytes(raw)
    manifest["previous_heldout_sha256"] = manifest["splits"]["heldout"]["sha256"]
    manifest["splits"]["heldout"].update({
        "sha256": hashlib.sha256(raw).hexdigest(),
        "templates": len({row["template"] for row in heldout}),
    })
    manifest["seed"] = SEED
    manifest["repeat"] = True
    for split, keys in blocked.items():
        overlap = len(keys & new_keys)
        if overlap:
            raise ValueError(f"new held-out overlap with {split}: {overlap}")
        manifest["disjoint"][f"normalized_text_overlap_heldout_{split}"] = overlap
    (args.out_dir / "manifest.json").write_text(json.dumps(manifest, indent=1, sort_keys=True) + "\n")

if __name__ == "__main__":
    main()
