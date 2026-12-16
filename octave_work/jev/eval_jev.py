#!/usr/bin/env python3
"""Calibrate on val, then score the sealed held-out split exactly once (INT8 ONNX artifact).

  python eval_jev.py calibrate --model export/jev_router.int8.onnx --tokens tokens_trainval.npz --out export
  python eval_jev.py heldout-once --model export/jev_router.int8.onnx --heldout tokens_heldout.npz \
      --calibration export/calibration.json --seal export/HELDOUT_SEAL.json --out export

Abstention (shadow-safe): the router "fires" a class only when the temperature-scaled
max probability >= tau; `direct` uses its own stricter tau_direct, chosen on val as the
smallest threshold giving val false_direct_rate <= 0.01 (half the 0.02 gate).
Gates (prereg seq 4): macro_f1_6class (argmax) >= 0.90; false_direct_rate (at tau_direct) <= 0.02.
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
from pathlib import Path
from io import BytesIO

import numpy as np

import jev_model as M
from export_onnx import ort_logits


def sha(p: Path) -> str:
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


def metrics(logits, y, T, tau_direct, tau_any):
    pr = M.softmax(logits, T)
    pred = pr.argmax(-1)
    conf = pr.max(-1)
    fires = np.where(pred == 0, conf >= tau_direct, conf >= tau_any)
    per = {}
    cm = M.confusion(y, pred)
    for i, lab in enumerate(M.LABELS):
        tp = cm[i, i]
        p = tp / max(cm[:, i].sum(), 1)
        r = tp / max(cm[i, :].sum(), 1)
        per[lab] = {"precision": round(float(p), 4), "recall": round(float(r), 4),
                    "f1": round(float(0 if p + r == 0 else 2 * p * r / (p + r)), 4)}
    return {
        "n": int(len(y)),
        "macro_f1_6class": round(M.macro_f1(y, pred), 6),
        "accuracy": round(float((pred == y).mean()), 6),
        "false_direct_rate": round(M.false_direct_rate(y, pred, conf, tau_direct), 6),
        "false_direct_rate_argmax": round(M.false_direct_rate(y, pred), 6),
        "direct_recall_at_tau": round(float(((pred == 0) & (conf >= tau_direct) & (y == 0)).sum() / max((y == 0).sum(), 1)), 6),
        "abstain_rate": round(float((~fires).mean()), 6),
        "fired_accuracy": round(float((pred[fires] == y[fires]).mean()) if fires.any() else 0.0, 6),
        "ece_raw": round(M.ece(M.softmax(logits, 1.0), y), 6),
        "ece_calibrated": round(M.ece(pr, y), 6),
        "per_class": per,
        "confusion": cm.tolist(),
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("calibrate")
    c.add_argument("--model", type=Path, required=True)
    c.add_argument("--tokens", type=Path, required=True)
    c.add_argument("--split", choices=["val", "calibration"], default="val")
    c.add_argument("--direct-target", type=float, default=0.01)
    c.add_argument("--min-tau-direct", type=float, default=0.30)
    c.add_argument("--min-direct-recall", type=float, default=0.0)
    c.add_argument("--fine-direct-tail", action="store_true",
                   help="extend the confidence grid from 0.99 to 0.999 in 0.001 increments")
    c.add_argument("--out", type=Path, required=True)
    h = sub.add_parser("heldout-once")
    h.add_argument("--model", type=Path, required=True)
    h.add_argument("--heldout", type=Path, required=True)
    h.add_argument("--calibration", type=Path, required=True)
    h.add_argument("--seal", type=Path, required=True)
    h.add_argument("--out", type=Path, required=True)
    h.add_argument("--expected-heldout-sha256")
    h.add_argument("--expected-aa-sha256")
    h.add_argument("--aa-model", type=Path, default=None,
                   help="seed-B INT8 artifact scored in the same single read for A/A drift")
    a = ap.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)

    if a.cmd == "calibrate":
        t = np.load(a.tokens)
        y = t[f"{a.split}_y"].astype(np.int64)
        lo = ort_logits(a.model, t[f"{a.split}_ids"], t[f"{a.split}_mask"])
        T = M.fit_temperature(lo, y)
        pr = M.softmax(lo, T)
        pred, conf = pr.argmax(-1), pr.max(-1)
        if not (0 <= a.direct_target <= 1 and 0 <= a.min_direct_recall <= 1
                and 0.30 <= a.min_tau_direct <= 0.99):
            raise SystemExit("invalid direct calibration targets")
        grid = np.arange(30, 100) / 100
        if a.fine_direct_tail:
            grid = np.concatenate((grid, np.arange(991, 1000) / 1000))
        tau_direct = next((float(g) for g in grid if g >= a.min_tau_direct
                           and M.false_direct_rate(y, pred, conf, g) <= a.direct_target), float(grid[-1]))
        if a.split == "calibration" and M.false_direct_rate(y, pred, conf, tau_direct) > a.direct_target:
            raise SystemExit("boundary validation failed the false-direct target")
        tau_any = 0.5
        cal = {"schema": "gev.jev.calibration.v1", "model_sha256": sha(a.model), "temperature": T,
               "tau_direct": tau_direct, "tau_any": tau_any, "labels": list(M.LABELS),
               "fit_split": a.split, "fit_tokens_sha256": sha(a.tokens),
               "val": metrics(lo, y, T, tau_direct, tau_any)}
        if cal["val"]["direct_recall_at_tau"] < a.min_direct_recall:
            raise SystemExit("boundary validation failed the minimum direct recall")
        (a.out / "calibration.json").write_text(json.dumps(cal, indent=1))
        print(json.dumps({k: cal[k] for k in ("temperature", "tau_direct")} | {
            "val_f1": cal["val"]["macro_f1_6class"], "val_fdr": cal["val"]["false_direct_rate"]}))
        return 0

    # ---- held-out: read exactly once
    if a.seal.exists():
        raise SystemExit(f"REFUSING: held-out already read ({a.seal}); prereg seq 4 allows one read")
    cal = json.loads(a.calibration.read_text())
    if cal["model_sha256"] != sha(a.model):
        raise SystemExit("calibration was fit on a different model artifact")
    aa_sha = sha(a.aa_model) if a.aa_model else None
    if a.expected_aa_sha256 and a.expected_aa_sha256 != aa_sha:
        raise SystemExit("A/A artifact does not match the preregistered hash")
    # Read the dataset bytes once, then claim the seal exclusively before inference.
    heldout = a.heldout.read_bytes()
    heldout_sha = hashlib.sha256(heldout).hexdigest()
    if a.expected_heldout_sha256 and a.expected_heldout_sha256 != heldout_sha:
        raise SystemExit("held-out data does not match the preregistered hash")
    with a.seal.open("x") as seal:
        json.dump({"read_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                   "heldout_sha256": heldout_sha, "model_sha256": cal["model_sha256"],
                   "aa_sha256": aa_sha}, seal)
    t = np.load(BytesIO(heldout))
    y = t["heldout_y"].astype(np.int64)
    lo = ort_logits(a.model, t["heldout_ids"], t["heldout_mask"])
    m = metrics(lo, y, cal["temperature"], cal["tau_direct"], cal["tau_any"])
    gates = {"macro_f1_6class>=0.90": m["macro_f1_6class"] >= 0.90,
             "false_direct_rate<=0.02": m["false_direct_rate"] <= 0.02}
    aa = None
    if a.aa_model is not None:
        lo_b = ort_logits(a.aa_model, t["heldout_ids"], t["heldout_mask"])
        f1_b = M.macro_f1(y, lo_b.argmax(-1))
        drift = abs(M.macro_f1(y, lo.argmax(-1)) - f1_b)
        aa = {"model_b_sha256": aa_sha, "macro_f1_b": round(f1_b, 9), "drift": round(drift, 9)}
        gates["aa_seed_drift<=0.003"] = drift <= 0.003
    rec = {"aa": aa, "schema": "gev.jev.heldout.receipt.v1", "model_sha256": cal["model_sha256"],
           "heldout_tokens_sha256": heldout_sha, "calibration": {k: cal[k] for k in ("temperature", "tau_direct", "tau_any")},
           "heldout": m, "gates": gates, "pass": all(gates.values())}
    (a.out / "heldout_receipt.json").write_text(json.dumps(rec, indent=1))
    print(json.dumps({"macro_f1": m["macro_f1_6class"], "fdr": m["false_direct_rate"], "gates": gates}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
