#!/usr/bin/env python3
"""Requantize an export at reduced INT8 range and verify parity on validation only."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
from onnxruntime.quantization import QuantType, quantize_dynamic

import jev_model as M
from export_onnx import ort_logits, sha

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--export-dir", required=True, type=Path)
    parser.add_argument("--tokens", required=True, type=Path)
    args = parser.parse_args()
    directory = args.export_dir
    receipt_path = directory / "export_receipt.json"
    receipt = json.loads(receipt_path.read_text())
    original = receipt["int8"]
    fp32 = directory / receipt["fp32"]["path"]
    if receipt["fp32"]["sha256"] != sha(fp32):
        raise ValueError("FP32 ONNX does not match the export receipt")
    with np.load(args.tokens) as tokens:
        ids, mask, y = (tokens[f"val_{key}"].astype(np.int64) for key in ("ids", "mask", "y"))

    with TemporaryDirectory(dir=directory) as work:
        candidate = Path(work) / original["path"]
        quantize_dynamic(str(fp32), str(candidate), weight_type=QuantType.QInt8,
                         per_channel=True, reduce_range=True)
        logits = ort_logits(candidate, ids, mask)
        pred = logits.argmax(-1)
        agreement = float((pred == ort_logits(fp32, ids, mask).argmax(-1)).mean())
        if agreement < 0.99 or receipt["parity"]["onnx_fp32_vs_cpu_fp32_max_abs"] >= 1e-2:
            raise ValueError(f"reduced-range artifact failed parity: {agreement}")
        receipt["quantization"] = {"per_channel": True, "reduce_range": True,
                                   "original_int8_sha256": original["sha256"],
                                   "original_argmax_agreement": receipt["parity"]["int8_vs_fp32_argmax_agree"]}
        receipt["int8"] = {"path": candidate.name, "bytes": candidate.stat().st_size, "sha256": sha(candidate)}
        receipt["parity"]["int8_vs_fp32_argmax_agree"] = agreement
        receipt["parity"]["pass"] = True
        receipt["val"].update(int8_macro_f1=M.macro_f1(y, pred),
                              int8_false_direct_rate_argmax=M.false_direct_rate(y, pred))
        candidate.replace(directory / candidate.name)

    np.save(directory / "val_logits_int8.npy", logits.astype(np.float32))
    receipt_path.write_text(json.dumps(receipt, indent=2) + "\n")
    print(json.dumps({"agreement": agreement, "model_sha256": receipt["int8"]["sha256"]}))

if __name__ == "__main__":
    main()
