#!/usr/bin/env python3
"""Tokenize the frozen corpus with the pinned base tokenizer (runs in boat.dev, not on TPU).

Writes:
  tokens_trainval.npz   train/val ids+mask+labels (goes into the TPU bundle)
  tokens_heldout.npz    sealed held-out tokens (NEVER bundled; read once by eval_jev.py)
  base_manifest.json    pinned base repo/revision + sha256 of model.safetensors and vocab.txt
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

import numpy as np

import jev_model as M


def lfs_sha(repo: str, rev: str, fname: str) -> str:
    from huggingface_hub import HfApi
    info = HfApi().model_info(repo, revision=rev, files_metadata=True)
    for s in info.siblings:
        if s.rfilename == fname:
            if s.lfs is not None:
                return s.lfs.sha256
    raise SystemExit(f"no LFS sha for {fname}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data-dir", type=Path, required=True)
    ap.add_argument("--out-dir", type=Path, required=True)
    a = ap.parse_args()
    from huggingface_hub import hf_hub_download
    from transformers import AutoTokenizer

    tok = AutoTokenizer.from_pretrained(M.BASE["repo"], revision=M.BASE["revision"])
    vocab_path = hf_hub_download(M.BASE["repo"], "vocab.txt", revision=M.BASE["revision"])
    a.out_dir.mkdir(parents=True, exist_ok=True)
    lab = {l: i for i, l in enumerate(M.LABELS)}
    arrays, stats = {}, {}
    corpus = json.loads((a.data_dir / "manifest.json").read_text())
    for split in corpus["splits"]:
        if split not in ("calibration", "train", "val", "heldout"):
            raise ValueError(f"unknown split: {split}")
        rows = [json.loads(x) for x in (a.data_dir / f"{split}.jsonl").read_text().splitlines()]
        enc = tok([r["input"] for r in rows], padding="max_length", truncation=True,
                  max_length=M.MAX_LEN, return_tensors="np")
        full = tok([r["input"] for r in rows], truncation=False)["input_ids"]
        stats[split] = {"n": len(rows), "max_tokens": max(map(len, full)),
                        "truncated": int(sum(len(x) > M.MAX_LEN for x in full))}
        arrays[split] = {
            f"{split}_ids": enc["input_ids"].astype(np.int16),
            f"{split}_mask": enc["attention_mask"].astype(np.int8),
            f"{split}_y": np.array([lab[r["label"]] for r in rows], np.int8),
        }
    np.savez_compressed(a.out_dir / "tokens_trainval.npz", **arrays["train"], **arrays["val"])
    np.savez_compressed(a.out_dir / "tokens_heldout.npz", **arrays["heldout"])
    if "calibration" in arrays:
        np.savez_compressed(a.out_dir / "tokens_calibration.npz", **arrays["calibration"])
        if any(stats[split]["truncated"] for split in stats):
            raise ValueError(f"truncation would change intent evidence: {stats}")
    man = {**M.BASE,
           "sha256": lfs_sha(M.BASE["repo"], M.BASE["revision"], M.BASE["file"]),
           "vocab_sha256": hashlib.sha256(Path(vocab_path).read_bytes()).hexdigest(),
           "max_len": M.MAX_LEN,
           "training_profile": "stabilization-v2" if corpus["generator"] == "jev-stream2b-v2" else None, "token_stats": stats,
           "data_manifest_sha256": hashlib.sha256((a.data_dir / "manifest.json").read_bytes()).hexdigest()}
    (a.out_dir / "base_manifest.json").write_text(json.dumps(man, indent=1, sort_keys=True) + "\n")
    print(json.dumps(man, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
