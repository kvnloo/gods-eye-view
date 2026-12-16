#!/usr/bin/env python3
"""Fine-tune the JEV shadow router in JAX (data-parallel over all local devices).

Runs the A/A pair (two seeds, identical config) in one process and writes:
  out/params_seed{S}.npz   float32 weights (HF BertModel key names + head.*)
  out/val_logits_seed{S}.npy
  out/jev_train_receipt.json

Reads only train/val tokens. The held-out split is not in the bundle and is never
touched here (prereg seq 4: read once, on the exported INT8 artifact).

  python train_jev.py --tokens tokens_trainval.npz --base-manifest base_manifest.json --out-dir out
  python train_jev.py ... --smoke     # tiny CPU check: 512 train rows, 1 epoch
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import time
from pathlib import Path

import numpy as np

import jev_model as M


def sha256_file(p: Path) -> str:
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--tokens", type=Path, required=True)
    ap.add_argument("--base-manifest", type=Path, required=True)
    ap.add_argument("--base-cache", type=Path, default=Path(".cache/minilm.safetensors"))
    ap.add_argument("--out-dir", type=Path, default=Path("out"))
    ap.add_argument("--seeds", default="0,1")
    ap.add_argument("--epochs", type=int, default=4)
    ap.add_argument("--batch", type=int, default=256)
    ap.add_argument("--lr", type=float, default=1e-4)
    ap.add_argument("--wd", type=float, default=0.01)
    ap.add_argument("--warmup", type=float, default=0.06)
    ap.add_argument("--smoke", action="store_true")
    a = ap.parse_args()
    man = json.loads(a.base_manifest.read_text())
    stable = man.get("training_profile") == "stabilization-v2"
    label_smoothing = 0.05 if stable else 0
    dropout = 0.05 if stable else 0.1
    order_seed = 2026121602 if stable else None
    if stable:
        a.epochs, a.lr, a.wd = 10, 7e-5, 0.03

    import jax
    import jax.numpy as jnp
    import optax
    from jax.scipy.special import erf
    from jax.sharding import Mesh, NamedSharding, PartitionSpec as P

    a.out_dir.mkdir(parents=True, exist_ok=True)
    base_path = M.fetch_base(a.base_cache, man["sha256"])
    base = M.read_safetensors(base_path)

    tok = np.load(a.tokens)
    tr_ids, tr_mask, tr_y = tok["train_ids"].astype(np.int32), tok["train_mask"].astype(np.int32), tok["train_y"].astype(np.int32)
    va_ids, va_mask, va_y = tok["val_ids"].astype(np.int32), tok["val_mask"].astype(np.int32), tok["val_y"].astype(np.int32)
    if a.smoke:
        tr_ids, tr_mask, tr_y = tr_ids[:512], tr_mask[:512], tr_y[:512]
        va_ids, va_mask, va_y = va_ids[:256], va_mask[:256], va_y[:256]
        a.epochs = 1
        a.batch = min(a.batch, 64)

    devs = jax.devices()
    nd = len(devs)
    assert a.batch % nd == 0, f"batch {a.batch} not divisible by {nd} devices"
    mesh = Mesh(np.array(devs), ("d",))
    data_sh = NamedSharding(mesh, P("d"))
    repl = NamedSharding(mesh, P())

    steps_per_epoch = len(tr_y) // a.batch
    total = steps_per_epoch * a.epochs
    sched = optax.warmup_cosine_decay_schedule(0.0, a.lr, max(1, int(total * a.warmup)), max(total, 2), a.lr * 0.05)
    no_decay = lambda p: {k: not (k.endswith(".bias") or "LayerNorm" in k) for k in p}  # noqa: E731
    tx = optax.chain(optax.clip_by_global_norm(1.0), optax.adamw(sched, weight_decay=a.wd, mask=no_decay))

    def loss_fn(p, ids, mask, y, rng):
        logits = M.forward(p, ids, mask, jnp=jnp, erf=erf, dropout_rng=rng, rate=dropout)
        labels = jax.nn.one_hot(y, len(M.LABELS))
        labels = optax.smooth_labels(labels, label_smoothing)
        return optax.softmax_cross_entropy(logits, labels).mean()

    @jax.jit
    def train_step(p, s, ids, mask, y, rng):
        loss, g = jax.value_and_grad(loss_fn)(p, ids, mask, y, rng)
        upd, s = tx.update(g, s, p)
        return optax.apply_updates(p, upd), s, loss

    @jax.jit
    def eval_logits(p, ids, mask):
        return M.forward(p, ids, mask, jnp=jnp, erf=erf)

    def predict(p, ids, mask):
        eb = 512 if len(ids) >= 512 else len(ids)
        eb -= eb % nd
        outs = []
        for i in range(0, len(ids), eb):
            bi, bm = ids[i:i + eb], mask[i:i + eb]
            pad = (-len(bi)) % nd
            if pad:
                bi = np.concatenate([bi, np.zeros((pad, bi.shape[1]), bi.dtype)])
                bm = np.concatenate([bm, np.ones((pad, bm.shape[1]), bm.dtype)])
            lo = eval_logits(p, jax.device_put(bi, data_sh), jax.device_put(bm, data_sh))
            outs.append(np.asarray(lo)[: len(bi) - pad])
        return np.concatenate(outs)

    runs = {}
    t_all = time.time()
    for seed in [int(s) for s in a.seeds.split(",")]:
        params = jax.device_put({k: jnp.asarray(v) for k, v in M.init_params(base, seed).items()}, repl)
        opt = jax.device_put(tx.init(params), repl)
        rng = jax.random.PRNGKey(seed)
        order_rng = np.random.default_rng(seed if order_seed is None else order_seed)
        averaged = None
        averaged_epochs = 0
        hist, best_f1, stale = [], -1.0, 0
        t0 = time.time()
        stopped = "max_epochs"
        for ep in range(a.epochs):
            perm = order_rng.permutation(len(tr_y))
            losses = []
            te = time.time()
            for st in range(steps_per_epoch):
                idx = perm[st * a.batch:(st + 1) * a.batch]
                rng, sub = jax.random.split(rng)
                params, opt, loss = train_step(params, opt,
                                               jax.device_put(tr_ids[idx], data_sh),
                                               jax.device_put(tr_mask[idx], data_sh),
                                               jax.device_put(tr_y[idx], data_sh), sub)
                losses.append(loss)
            losses = [float(x) for x in losses]
            if stable and ep >= a.epochs // 2:
                averaged_epochs += 1
                averaged = params if averaged is None else jax.tree.map(
                    lambda avg, cur: avg + (cur - avg) / averaged_epochs, averaged, params
                )
            vl = predict(params if averaged is None else averaged, va_ids, va_mask)
            f1 = M.macro_f1(va_y, vl.argmax(-1))
            fdr = M.false_direct_rate(va_y, vl.argmax(-1))
            hist.append({"epoch": ep + 1, "train_loss": round(float(np.mean(losses)), 5),
                         "val_macro_f1": round(f1, 5), "val_false_direct_rate": round(fdr, 5),
                         "epoch_s": round(time.time() - te, 2)})
            print(json.dumps({"seed": seed, **hist[-1]}), flush=True)
            # prereg stop rule: < 0.005 val F1 gain over 2 epochs
            if stable:
                continue
            if f1 >= best_f1 + 0.005:
                best_f1, stale = f1, 0
            else:
                stale += 1
                if stale >= 2:
                    stopped = "val_f1_plateau_2_epochs"
                    break
        if averaged is not None:
            params = averaged
        host = {k: np.asarray(v, np.float32) for k, v in params.items()}
        pp = a.out_dir / f"params_seed{seed}.npz"
        np.savez(pp, **host)
        vl = predict(params, va_ids, va_mask)
        np.save(a.out_dir / f"val_logits_seed{seed}.npy", vl.astype(np.float32))
        runs[str(seed)] = {
            "history": hist, "averaged_epochs": averaged_epochs, "stopped": stopped, "train_s": round(time.time() - t0, 2),
            "val_macro_f1": round(M.macro_f1(va_y, vl.argmax(-1)), 6),
            "val_false_direct_rate": round(M.false_direct_rate(va_y, vl.argmax(-1)), 6),
            "params_sha256": sha256_file(pp), "param_count": M.param_count(host),
        }

    seeds = list(runs)
    aa = abs(runs[seeds[0]]["val_macro_f1"] - runs[seeds[-1]]["val_macro_f1"]) if len(seeds) > 1 else None
    receipt = {
        "schema": "gev.tpu.jev_train.receipt.v1",
        "utc": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "device": {"backend": jax.default_backend(), "device_count": nd,
                   "device_kind": str(devs[0].device_kind), "jax": jax.__version__},
        "config": {k: (str(v) if isinstance(v, Path) else v) for k, v in vars(a).items()},
        "inputs": {"tokens_sha256": sha256_file(a.tokens), "base": {**M.BASE, "sha256": man["sha256"]}},
        "training_profile": man.get("training_profile"),
        "label_smoothing": label_smoothing,
        "dropout": dropout,
        "shared_order_seed": order_seed,
        "steps_per_epoch": steps_per_epoch,
        "runs": runs,
        "aa_seed_drift_val_macro_f1": aa,
        "wall_s": round(time.time() - t_all, 2),
    }
    (a.out_dir / "jev_train_receipt.json").write_text(json.dumps(receipt, indent=1))
    print(json.dumps({"aa": aa, "f1": {s: runs[s]["val_macro_f1"] for s in seeds}, "wall_s": receipt["wall_s"]}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
