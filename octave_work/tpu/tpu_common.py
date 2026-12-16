"""Shared helpers for the Stage-0 TPU kernels (HUM-15 relief, USACiv sweep, LOD governor).

Everything here is T0: public or synthetic data only. No credentials, no private files.
The same code runs on a laptop CPU (tests) and on a Cloud TPU v5litepod-4 (live run).
"""

from __future__ import annotations

import hashlib
import json
import os
import platform
import time
from contextlib import contextmanager
from pathlib import Path

import numpy as np


def jax_mod():
    """Import JAX lazily so the float64 verifiers stay importable without it."""
    import jax  # noqa: PLC0415

    return jax


def device_report() -> dict:
    jax = jax_mod()
    devs = jax.devices()
    return {
        "backend": jax.default_backend(),
        "jax_version": jax.__version__,
        "device_count": len(devs),
        "local_device_count": jax.local_device_count(),
        "devices": [str(d) for d in devs],
        "device_kind": getattr(devs[0], "device_kind", "unknown"),
        "host": platform.node() and "redacted-host",
        "host_vcpus": os.cpu_count(),
        "python": platform.python_version(),
    }


def shard_batch(x, n_dev: int):
    """Reshape a leading batch axis B into (n_dev, B // n_dev, ...) for pmap."""
    b = x.shape[0]
    if b % n_dev:
        raise ValueError(f"batch {b} not divisible by device count {n_dev}")
    return x.reshape((n_dev, b // n_dev) + tuple(x.shape[1:]))


def unshard(x):
    return x.reshape((x.shape[0] * x.shape[1],) + tuple(x.shape[2:]))


@contextmanager
def timed(store: dict, key: str):
    t0 = time.perf_counter()
    yield
    store[key] = round(time.perf_counter() - t0, 4)


def block(tree):
    jax = jax_mod()
    return jax.tree_util.tree_map(lambda a: a.block_until_ready() if hasattr(a, "block_until_ready") else a, tree)


def sha256_file(path: str | Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def _round_floats(o, nd: int):
    if isinstance(o, float):
        return round(o, nd)
    if isinstance(o, dict):
        return {k: _round_floats(v, nd) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [_round_floats(v, nd) for v in o]
    if isinstance(o, np.generic):
        return _round_floats(o.item(), nd)
    if isinstance(o, np.ndarray):
        return _round_floats(o.tolist(), nd)
    return o


def write_json(path: str | Path, obj, nd: int = 6, max_bytes: int | None = None) -> dict:
    """Write compact, deterministic JSON; returns {path, bytes, sha256}. Fails closed on size."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    data = json.dumps(_round_floats(obj, nd), sort_keys=True, separators=(",", ":")).encode()
    if max_bytes is not None and len(data) > max_bytes:
        raise ValueError(f"{path.name} is {len(data)} bytes > cap {max_bytes}")
    path.write_bytes(data + b"\n")
    return {"path": str(path), "bytes": len(data) + 1, "sha256": sha256_file(path)}


def claim_bundle(claim_id: str, title: str, claims: list[dict], artifacts: list[dict], verifier_path: str,
                 run_meta: dict) -> dict:
    """synergy.ai-compatible provenance receipt (claim_bundle.v1).

    Stratigraphic layer L0 = physical simulation output checked by an independent float64 verifier.
    Every number cites the artifact SHA-256 it came from; nothing here is a field observation.
    """
    return {
        "schema": "claim_bundle.v1",
        "id": claim_id,
        "title": title,
        "layer": "L0",
        "layer_note": "L0 physical simulation; synthetic/T0-public inputs; not a field observation or safety claim.",
        "claims": claims,
        "provenance": {
            "artifacts": artifacts,
            "verifier": {"path": verifier_path, "sha256": sha256_file(verifier_path), "dtype": "float64"},
            "run": run_meta,
        },
        "independence": {
            "producer": "jax/xla float32 kernels",
            "checker": "numpy/scipy float64 verifier (separate code path)",
            "data_class": "T0",
        },
    }
