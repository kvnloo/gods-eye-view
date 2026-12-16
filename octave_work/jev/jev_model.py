"""Pure-JAX BERT encoder + mean-pool + 6-way head for the JEV shadow router.

Parameter names mirror Hugging Face BertModel state-dict keys, so the same flat
dict loads into torch (export_onnx.py) without a mapping table. No flax and no
transformers on the TPU guest: only jax, numpy and optax.

Base: sentence-transformers/all-MiniLM-L6-v2 (Apache-2.0), pinned by revision and
sha256 in BASE below; downloaded by the consumer, never mirrored.
"""
from __future__ import annotations

import hashlib
import json
import math
import struct
import urllib.request
from pathlib import Path

import numpy as np

LABELS = ("direct", "manipulate", "query", "delegate", "ask", "ignore")
MAX_LEN = 32

BASE = {
    "repo": "sentence-transformers/all-MiniLM-L6-v2",
    "revision": "1110a243fdf4706b3f48f1d95db1a4f5529b4d41",
    "license": "apache-2.0",
    "file": "model.safetensors",
    "sha256": None,  # filled from the HF LFS oid by prep_tokens.py into base_manifest.json
}
CFG = {"layers": 6, "hidden": 384, "heads": 12, "intermediate": 1536, "eps": 1e-12,
       "vocab": 30522, "positions": 512}


# ------------------------------------------------------------------ weights I/O
def read_safetensors(path: str | Path) -> dict[str, np.ndarray]:
    """Minimal safetensors reader (F32/F16/BF16 only) so the guest needs no extra wheel."""
    raw = Path(path).read_bytes()
    (n,) = struct.unpack("<Q", raw[:8])
    header = json.loads(raw[8:8 + n])
    base = 8 + n
    out = {}
    for k, v in header.items():
        if k == "__metadata__":
            continue
        a, b = v["data_offsets"]
        buf = raw[base + a: base + b]
        dt = v["dtype"]
        if dt == "F32":
            arr = np.frombuffer(buf, dtype="<f4")
        elif dt == "F16":
            arr = np.frombuffer(buf, dtype="<f2").astype(np.float32)
        elif dt == "BF16":
            u = np.frombuffer(buf, dtype="<u2").astype(np.uint32) << 16
            arr = u.view(np.float32)
        elif dt == "I64":
            arr = np.frombuffer(buf, dtype="<i8")
        else:
            raise ValueError(f"unsupported dtype {dt} for {k}")
        out[k] = arr.reshape(v["shape"]).copy()
    return out


def fetch_base(dest: Path, sha256: str) -> Path:
    """Download the pinned base weights (if absent) and verify sha256. Fail closed."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    if not dest.exists():
        url = f"https://huggingface.co/{BASE['repo']}/resolve/{BASE['revision']}/{BASE['file']}"
        with urllib.request.urlopen(url, timeout=120) as r:
            dest.write_bytes(r.read())
    got = hashlib.sha256(dest.read_bytes()).hexdigest()
    if got != sha256:
        raise SystemExit(f"base weights sha256 mismatch: {got} != {sha256}")
    return dest


def init_params(base: dict[str, np.ndarray], seed: int) -> dict[str, np.ndarray]:
    """Encoder from the pretrained base; fresh 6-way head from `seed`."""
    p = {}
    for k, v in base.items():
        k2 = k[5:] if k.startswith("bert.") else k
        if k2.startswith(("embeddings.", "encoder.")) and not k2.endswith("position_ids"):
            p[k2] = v.astype(np.float32)
    rng = np.random.default_rng(seed)
    h = CFG["hidden"]
    p["head.weight"] = (rng.standard_normal((len(LABELS), h)) * 0.02).astype(np.float32)
    p["head.bias"] = np.zeros((len(LABELS),), np.float32)
    return p


def param_count(p: dict) -> int:
    return int(sum(int(np.prod(v.shape)) for v in p.values()))


# ------------------------------------------------------------------ forward
def _ln(jnp, x, w, b, eps):
    mu = x.mean(-1, keepdims=True)
    var = ((x - mu) ** 2).mean(-1, keepdims=True)
    return (x - mu) / jnp.sqrt(var + eps) * w + b


def _lin(x, p, name):
    return x @ p[name + ".weight"].T + p[name + ".bias"]


def forward(p, ids, mask, *, jnp, erf, dropout_rng=None, rate=0.1):
    """ids, mask: [B, L] int. Returns logits [B, 6]. `jnp`/`erf` injected (jax or numpy)."""
    c = CFG
    B, L = ids.shape
    x = p["embeddings.word_embeddings.weight"][ids]
    x = x + p["embeddings.position_embeddings.weight"][:L][None]
    x = x + p["embeddings.token_type_embeddings.weight"][0][None, None]
    x = _ln(jnp, x, p["embeddings.LayerNorm.weight"], p["embeddings.LayerNorm.bias"], c["eps"])
    nh, dh = c["heads"], c["hidden"] // c["heads"]
    m = mask.astype(x.dtype)
    bias = (1.0 - m)[:, None, None, :] * -1e9
    for i in range(c["layers"]):
        pre = f"encoder.layer.{i}."
        q = _lin(x, p, pre + "attention.self.query").reshape(B, L, nh, dh)
        k = _lin(x, p, pre + "attention.self.key").reshape(B, L, nh, dh)
        v = _lin(x, p, pre + "attention.self.value").reshape(B, L, nh, dh)
        s = jnp.einsum("bqhd,bkhd->bhqk", q, k) / math.sqrt(dh) + bias
        s = s - s.max(-1, keepdims=True)
        e = jnp.exp(s)
        a = e / e.sum(-1, keepdims=True)
        ctx = jnp.einsum("bhqk,bkhd->bqhd", a, v).reshape(B, L, c["hidden"])
        x = _ln(jnp, x + _lin(ctx, p, pre + "attention.output.dense"),
                p[pre + "attention.output.LayerNorm.weight"], p[pre + "attention.output.LayerNorm.bias"], c["eps"])
        h = _lin(x, p, pre + "intermediate.dense")
        h = 0.5 * h * (1.0 + erf(h / math.sqrt(2.0)))
        x = _ln(jnp, x + _lin(h, p, pre + "output.dense"),
                p[pre + "output.LayerNorm.weight"], p[pre + "output.LayerNorm.bias"], c["eps"])
    pooled = (x * m[..., None]).sum(1) / jnp.maximum(m.sum(1, keepdims=True), 1.0)
    if dropout_rng is not None:
        import jax
        keep = jax.random.bernoulli(dropout_rng, 1.0 - rate, pooled.shape)
        pooled = jnp.where(keep, pooled / (1.0 - rate), 0.0)
    return pooled @ p["head.weight"].T + p["head.bias"]


def numpy_forward(p, ids, mask):
    from math import erf as _erf
    verf = np.vectorize(_erf, otypes=[np.float32])
    return forward(p, ids, mask, jnp=np, erf=verf)


# ------------------------------------------------------------------ metrics
def confusion(y, pred, k=len(LABELS)):
    cm = np.zeros((k, k), np.int64)
    for a, b in zip(y, pred):
        cm[int(a), int(b)] += 1
    return cm


def macro_f1(y, pred) -> float:
    cm = confusion(y, pred)
    f1s = []
    for i in range(cm.shape[0]):
        tp = cm[i, i]
        fp = cm[:, i].sum() - tp
        fn = cm[i, :].sum() - tp
        d = 2 * tp + fp + fn
        f1s.append(0.0 if d == 0 else 2 * tp / d)
    return float(np.mean(f1s))


def false_direct_rate(y, pred, conf=None, tau=0.0) -> float:
    """P(router fires `direct` | gold != direct). With conf/tau, only fires at conf >= tau."""
    y = np.asarray(y)
    pred = np.asarray(pred)
    fire = pred == 0
    if conf is not None:
        fire = fire & (np.asarray(conf) >= tau)
    neg = y != 0
    return float((fire & neg).sum() / max(int(neg.sum()), 1))


def softmax(z, t=1.0):
    z = np.asarray(z, np.float64) / t
    z = z - z.max(-1, keepdims=True)
    e = np.exp(z)
    return e / e.sum(-1, keepdims=True)


def fit_temperature(logits, y) -> float:
    """1-D NLL minimisation over T in [0.05, 20] (golden section on log T)."""
    y = np.asarray(y)

    def nll(logt):
        pr = softmax(logits, math.exp(logt))
        return -float(np.log(np.clip(pr[np.arange(len(y)), y], 1e-12, 1)).mean())

    a, b = math.log(0.05), math.log(20.0)
    g = (math.sqrt(5) - 1) / 2
    c1, c2 = b - g * (b - a), a + g * (b - a)
    f1, f2 = nll(c1), nll(c2)
    for _ in range(80):
        if f1 < f2:
            b, c2, f2 = c2, c1, f1
            c1 = b - g * (b - a)
            f1 = nll(c1)
        else:
            a, c1, f1 = c1, c2, f2
            c2 = a + g * (b - a)
            f2 = nll(c2)
    return float(math.exp((a + b) / 2))


def ece(probs, y, bins=15) -> float:
    conf = probs.max(-1)
    pred = probs.argmax(-1)
    acc = (pred == np.asarray(y)).astype(float)
    e = 0.0
    edges = np.linspace(0, 1, bins + 1)
    for lo, hi in zip(edges[:-1], edges[1:]):
        sel = (conf > lo) & (conf <= hi)
        if sel.any():
            e += sel.mean() * abs(acc[sel].mean() - conf[sel].mean())
    return float(e)
