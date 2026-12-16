#!/usr/bin/env python3
"""Average verified independent JEV checkpoints into one deployable MiniLM."""
from __future__ import annotations

import argparse
from contextlib import ExitStack
import hashlib
import json
from pathlib import Path

import numpy as np

def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("checkpoints", type=Path, nargs="+")
    args = parser.parse_args()
    digests = [sha(path) for path in args.checkpoints]
    if len(digests) != 4 or len(set(digests)) != 4:
        raise ValueError("each arm needs four different seed checkpoints")
    averaged = {}
    with ExitStack() as stack:
        sources = [stack.enter_context(np.load(path)) for path in args.checkpoints]
        keys = sources[0].files
        if any(set(source.files) != set(keys) for source in sources):
            raise ValueError("checkpoint parameter names disagree")
        for key in keys:
            reference = sources[0][key]
            total = reference.astype(np.float64)
            for source in sources[1:]:
                value = source[key]
                if value.shape != reference.shape or value.dtype != reference.dtype:
                    raise ValueError(f"checkpoint parameter mismatch: {key}")
                total += value
            averaged[key] = (total / len(sources)).astype(np.float32)
    np.savez(args.out, **averaged)
    receipt = {"schema": "gev.jev.weight-average.v1",
               "checkpoint_sha256": digests, "params_sha256": sha(args.out)}
    args.out.with_suffix(".json").write_text(json.dumps(receipt, indent=2) + "\n")

if __name__ == "__main__":
    main()
