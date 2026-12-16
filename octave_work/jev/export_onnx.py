#!/usr/bin/env python3
"""Export trained JEV params -> ONNX fp32 -> dynamic INT8, with parity receipts (boat.dev, CPU).

  python export_onnx.py --params out/params_seed0.npz --tokens tokens_trainval.npz \
      --val-logits out/val_logits_seed0.npy --out-dir export
Writes export/jev_router.fp32.onnx, export/jev_router.int8.onnx, export/export_receipt.json.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

import numpy as np

import jev_model as M


def sha(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def build_torch(params: dict):
    import torch
    from transformers import BertConfig, BertModel

    cfg = BertConfig.from_pretrained(M.BASE["repo"], revision=M.BASE["revision"])

    class Router(torch.nn.Module):
        def __init__(self):
            super().__init__()
            self.bert = BertModel(cfg, add_pooling_layer=False)
            self.head = torch.nn.Linear(cfg.hidden_size, len(M.LABELS))

        def forward(self, input_ids, attention_mask):
            h = self.bert(input_ids=input_ids, attention_mask=attention_mask).last_hidden_state
            m = attention_mask.unsqueeze(-1).to(h.dtype)
            pooled = (h * m).sum(1) / m.sum(1).clamp(min=1.0)
            return self.head(pooled)

    model = Router().eval()
    sd = {}
    for k, v in params.items():
        sd[k if k.startswith("head.") else "bert." + k] = torch.from_numpy(np.asarray(v, np.float32))
    missing, unexpected = model.load_state_dict(sd, strict=False)
    missing = [m for m in missing if not m.endswith("position_ids") and "token_type_ids" not in m]
    if missing or unexpected:
        raise SystemExit(f"state dict mismatch: missing={missing} unexpected={unexpected}")
    return model


def ort_logits(path: Path, ids: np.ndarray, mask: np.ndarray, bs=256) -> np.ndarray:
    import onnxruntime as ort
    s = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    out = []
    for i in range(0, len(ids), bs):
        out.append(s.run(["logits"], {"input_ids": ids[i:i + bs].astype(np.int64),
                                      "attention_mask": mask[i:i + bs].astype(np.int64)})[0])
    return np.concatenate(out)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--params", type=Path, required=True)
    ap.add_argument("--tokens", type=Path, required=True)
    ap.add_argument("--val-logits", type=Path,
                    help="optional TPU diagnostic from the same checkpoint")
    ap.add_argument("--out-dir", type=Path, default=Path("export"))
    a = ap.parse_args()
    import torch
    from onnxruntime.quantization import QuantType, quantize_dynamic

    a.out_dir.mkdir(parents=True, exist_ok=True)
    params = dict(np.load(a.params))
    model = build_torch(params)
    tok = np.load(a.tokens)
    ids, mask, y = tok["val_ids"].astype(np.int64), tok["val_mask"].astype(np.int64), tok["val_y"].astype(np.int64)

    with torch.no_grad():
        t_logits = model(torch.from_numpy(ids[:256]), torch.from_numpy(mask[:256])).numpy()
    # Gating reference = CPU fp32 forward of the same params. --val-logits are the trainer's
    # own logits: on TPU they come from default (bf16-pass) matmul precision, ~0.1 off fp32,
    # so they are reported as a diagnostic only (run 20261216T073700Z-0c325e: 0.083 / 0.123).
    jax_logits = np.concatenate([M.numpy_forward(params, ids[i:i + 250], mask[i:i + 250])
                                 for i in range(0, len(ids), 250)])
    fp32 = a.out_dir / "jev_router.fp32.onnx"
    int8 = a.out_dir / "jev_router.int8.onnx"
    torch.onnx.export(model, (torch.from_numpy(ids[:2]), torch.from_numpy(mask[:2])), str(fp32),
                      input_names=["input_ids", "attention_mask"], output_names=["logits"],
                      dynamic_axes={"input_ids": {0: "batch", 1: "seq"}, "attention_mask": {0: "batch", 1: "seq"},
                                    "logits": {0: "batch"}},
                      opset_version=17, do_constant_folding=True, dynamo=False)
    # Default dynamic op set (MatMul + embedding Gather), per-channel QInt8: 23 MB, and better
    # argmax agreement than MatMul-only in the plumbing check (0.9865 vs 0.980 on a v1 model).
    quantize_dynamic(str(fp32), str(int8), weight_type=QuantType.QInt8, per_channel=True)

    l32 = ort_logits(fp32, ids, mask)
    l8 = ort_logits(int8, ids, mask)
    rec = {
        "schema": "gev.jev.export.receipt.v1",
        "params_sha256": sha(a.params),
        "param_count": M.param_count(params),
        "fp32": {"path": fp32.name, "bytes": fp32.stat().st_size, "sha256": sha(fp32)},
        "int8": {"path": int8.name, "bytes": int8.stat().st_size, "sha256": sha(int8)},
        "parity": {
            "torch_vs_cpu_fp32_max_abs": float(np.abs(t_logits - jax_logits[:256]).max()),
            "onnx_fp32_vs_cpu_fp32_max_abs": float(np.abs(l32 - jax_logits).max()),
            "int8_vs_fp32_argmax_agree": float((l8.argmax(-1) == l32.argmax(-1)).mean()),
        },
        "val": {
            "fp32_macro_f1": M.macro_f1(y, l32.argmax(-1)),
            "int8_macro_f1": M.macro_f1(y, l8.argmax(-1)),
            "int8_false_direct_rate_argmax": M.false_direct_rate(y, l8.argmax(-1)),
        },
    }
    if a.val_logits:
        trainer_logits = np.load(a.val_logits)
        rec["parity"].update({
            "trainer_logits_vs_cpu_fp32_max_abs": float(np.abs(trainer_logits - jax_logits).max()),
            "trainer_logits_vs_cpu_fp32_argmax_agree": float((trainer_logits.argmax(-1) == jax_logits.argmax(-1)).mean()),
        })
    np.save(a.out_dir / "val_logits_int8.npy", l8.astype(np.float32))
    ok = rec["parity"]["onnx_fp32_vs_cpu_fp32_max_abs"] < 1e-2 and rec["parity"]["int8_vs_fp32_argmax_agree"] >= 0.99
    rec["parity"]["pass"] = bool(ok)
    (a.out_dir / "export_receipt.json").write_text(json.dumps(rec, indent=1))
    print(json.dumps(rec, indent=1))
    return 0 if ok else 3


if __name__ == "__main__":
    raise SystemExit(main())
