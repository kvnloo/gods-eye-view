"""God's Eye View candidate bundles for Octave-X.

A bundle is a canonical, deterministic text artifact:

    #%octave-gev-bundle v1
    #%meta {"base_sha": "<full git sha>", "config": {...}, "name": "<label>"}
    #%delete <path>                      (zero or more, sorted)
    #%file <path> <nbytes>               (text file; exactly <nbytes> utf-8 bytes follow the newline)
    <body>
    #%file64 <path> <nbytes>             (binary file; <nbytes> of base64 text follow)
    <body>
    #%end

The bundle is an *overlay* on the base git commit: ``genesis`` has no overlay files and is stock upstream. Because
the sections are length-prefixed, a file body can never be mistaken for a section header. Sections are sorted, so
the same working tree always packs to the same bytes (and therefore the same sha256).

``materialize_build`` turns a bundle into a built, benchmarkable candidate directory:

    <cache_dir>/<sha16>/{dist,build,server,vite.config.js,package.json,build_meta.json,node_modules@,public@}

The build runs in an isolated detached git worktree (/tmp/gev-octave-build-<sha16>) with ``node_modules`` linked in,
and never touches the main worktree. ``vite preview`` run from the cache directory serves the candidate's ``dist`` with
the candidate's own ``build/vite.js`` middleware (CSP, headers, compression), so server-side optimizations are tested.
"""

from __future__ import annotations

import base64
import fcntl
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path

MAGIC = "#%octave-gev-bundle v1"
BASE_REF = "f2a2438ed"  # stock upstream/main; genesis is exactly this commit
PACK_ROOTS = ("index.html", "style.css", "build", "src", "server", "scripts")
# Product files that do not exist at BASE_REF (so `git archive BASE_REF` cannot list them) but ship in candidates.
EXTRA_PACK_FILES = ("style.critical.css", "style.deferred.css")
EXCLUDE_PREFIXES = ("octave_work/", "node_modules/", "dist/")
# Files copied from the build tree into the candidate cache dir (everything vite preview needs to run).
CACHE_COPY = ("dist", "build", "server", "src", "config", "scripts", "tools", "vite.config.js", "package.json")
BUILD_PREFIX = "/tmp/gev-octave-build-"


class BundleError(ValueError):
    pass


# --------------------------------------------------------------------------- pack / unpack
def _safe_path(rel: str) -> str:
    p = Path(rel)
    if not rel or p.is_absolute() or ".." in p.parts or rel.startswith("octave_work") or "\n" in rel or " " in rel:
        raise BundleError(f"bad bundle path {rel!r}")
    return p.as_posix()


def pack(name: str, base_sha: str, files: dict[str, bytes], deletes=(), config: dict | None = None) -> bytes:
    """Canonical bundle bytes. ``files`` maps repo-relative path -> content; ``deletes`` are removed paths."""
    meta = {"base_sha": base_sha, "config": config or {}, "name": name}
    out = [MAGIC, "#%meta " + json.dumps(meta, sort_keys=True, separators=(",", ":"))]
    for rel in sorted({_safe_path(d) for d in deletes}):
        out.append(f"#%delete {rel}")
    overlap = {_safe_path(r) for r in files} & {_safe_path(d) for d in deletes}
    if overlap:
        raise BundleError(f"paths both written and deleted: {sorted(overlap)}")
    for rel in sorted(files):
        data = files[rel]
        rel = _safe_path(rel)
        try:
            text = data.decode("utf-8")
            if "\r" in text:
                raise UnicodeDecodeError("utf-8", b"", 0, 1, "CR")  # keep CRLF files byte-exact via base64
            out.append(f"#%file {rel} {len(data)}")
            out.append(text)
        except UnicodeDecodeError:
            enc = base64.b64encode(data).decode("ascii")
            out.append(f"#%file64 {rel} {len(enc)}")
            out.append(enc)
    out.append("#%end")
    return ("\n".join(out) + "\n").encode("utf-8")


def unpack(bundle: bytes) -> dict:
    """Parse a bundle to ``{name, base_sha, config, files: {path: bytes}, deletes: [path]}``. Fail closed."""
    try:
        buf = bytes(bundle)
        first, _, rest = buf.partition(b"\n")
        if first.decode() != MAGIC:
            raise BundleError("not an octave-gev bundle")
        line, _, rest = rest.partition(b"\n")
        if not line.startswith(b"#%meta "):
            raise BundleError("missing #%meta")
        meta = json.loads(line[len(b"#%meta "):])
        files: dict[str, bytes] = {}
        deletes: list[str] = []
        pos = 0
        while True:
            nl = rest.find(b"\n", pos)
            if nl < 0:
                raise BundleError("truncated bundle (no #%end)")
            head = rest[pos:nl].decode("utf-8")
            pos = nl + 1
            if head == "#%end":
                if rest[pos:].strip():
                    raise BundleError("trailing data after #%end")
                break
            if head.startswith("#%delete "):
                deletes.append(_safe_path(head[len("#%delete "):]))
                continue
            kind, _, tail = head.partition(" ")
            if kind not in ("#%file", "#%file64"):
                raise BundleError(f"bad section header {head[:40]!r}")
            rel, _, size = tail.rpartition(" ")
            n = int(size)
            body = rest[pos:pos + n]
            if len(body) != n or rest[pos + n:pos + n + 1] != b"\n":
                raise BundleError(f"section {rel!r} length mismatch")
            pos += n + 1
            rel = _safe_path(rel)
            if rel in files:
                raise BundleError(f"duplicate section {rel!r}")
            files[rel] = base64.b64decode(body, validate=True) if kind == "#%file64" else body
        if set(files) & set(deletes):
            raise BundleError("path both written and deleted")
        return {"name": meta["name"], "base_sha": meta["base_sha"], "config": meta.get("config", {}),
                "files": files, "deletes": sorted(deletes)}
    except (ValueError, KeyError, UnicodeDecodeError) as exc:
        if isinstance(exc, BundleError):
            raise
        raise BundleError(f"malformed bundle: {type(exc).__name__}: {exc}") from None


def bundle_sha(bundle: bytes) -> str:
    return hashlib.sha256(bundle).hexdigest()[:16]


def sections(bundle: bytes) -> dict[str, str]:
    """Overlay file contents as text (binary files omitted), for cut-list policies."""
    out = {}
    for rel, data in unpack(bundle)["files"].items():
        try:
            out[rel] = data.decode("utf-8")
        except UnicodeDecodeError:
            pass
    return out


# --------------------------------------------------------------------------- git
def _git(repo: Path, *args: str, text: bool = True) -> str | bytes:
    p = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=text)
    if p.returncode != 0:
        raise BundleError(f"git {' '.join(args[:2])} failed: {(p.stderr if text else p.stderr.decode())[-300:]}")
    return p.stdout


def base_sha(repo_root: Path | str, ref: str = BASE_REF) -> str:
    return _git(Path(repo_root), "rev-parse", "--verify", f"{ref}^{{commit}}").strip()


def _in_scope(rel: str) -> bool:
    if rel.startswith(EXCLUDE_PREFIXES):
        return False
    return rel in EXTRA_PACK_FILES or any(rel == r or rel.startswith(r + "/") for r in PACK_ROOTS)


def pack_from_git(repo_root: Path | str, name: str, config: dict | None = None, ref: str = BASE_REF) -> bytes:
    """Pack the working tree's deviation from ``ref``: tracked-modified + new files (and deletions) in scope."""
    repo = Path(repo_root)
    base = base_sha(repo, ref)
    files: dict[str, bytes] = {}
    deletes: list[str] = []
    status = _git(repo, "diff", "--name-status", "--no-renames", "-z", base, "--", *PACK_ROOTS, *EXTRA_PACK_FILES)
    toks = [t for t in status.split("\0") if t]
    for i in range(0, len(toks), 2):
        code, rel = toks[i], toks[i + 1]
        if not _in_scope(rel):
            continue
        if code.startswith("D") or not (repo / rel).exists():
            deletes.append(rel)
        else:
            files[rel] = (repo / rel).read_bytes()
    others = _git(repo, "ls-files", "--others", "--exclude-standard", "-z", "--", *PACK_ROOTS, *EXTRA_PACK_FILES)
    for rel in (t for t in others.split("\0") if t):
        if _in_scope(rel) and (repo / rel).is_file():
            files[rel] = (repo / rel).read_bytes()
    return pack(name, base, files, deletes, config)


# --------------------------------------------------------------------------- build
@contextmanager
def _lock(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


def _run(argv: list[str], cwd: Path, timeout: int, env: dict | None = None) -> tuple[int, str]:
    e = {**os.environ, "CI": "1", "NODE_ENV": "production", "GOOGLE_MAPS_API_KEY": "", "CESIUM_ION_TOKEN": "",
         "VITE_GOOGLE_MAPS_API_KEY": "", "VITE_CESIUM_ION_TOKEN": "", **(env or {})}
    try:
        p = subprocess.run(argv, cwd=cwd, capture_output=True, text=True, timeout=timeout, env=e)
    except subprocess.TimeoutExpired:
        return 124, f"timeout after {timeout}s: {' '.join(argv)}"
    return p.returncode, (p.stdout + p.stderr)


def _cache_valid(dest: Path, sha: str) -> dict | None:
    meta = dest / "build_meta.json"
    if not (dest / "dist" / "index.html").is_file() or not meta.is_file():
        return None
    try:
        m = json.loads(meta.read_text())
    except (OSError, ValueError):
        return None
    return m if m.get("bundle_sha16") == sha and m.get("ok") else None


def materialize_build(bundle_bytes: bytes, repo_root: Path | str, cache_dir: Path | str,
                      build_timeout: int = 900) -> dict:
    """Build the candidate described by ``bundle_bytes``; return ``{ok, dir, sha16, boundaries_ok, ...}``.

    Never raises on a bad candidate: failures come back as ``{"ok": False, "stage": ..., "log": ...}`` so callers fail
    closed. The main worktree is only read (``git worktree add`` writes under ``.git/worktrees`` and is removed again).
    """
    repo, cache = Path(repo_root).resolve(), Path(cache_dir).resolve()
    sha = bundle_sha(bundle_bytes)
    dest = cache / sha
    try:
        spec = unpack(bundle_bytes)
    except BundleError as exc:
        return {"ok": False, "stage": "unpack", "sha16": sha, "log": str(exc)}
    with _lock(cache / f".{sha}.lock"):
        meta = _cache_valid(dest, sha)
        if meta:
            return {**meta, "ok": True, "dir": str(dest), "cached": True}
        if dest.exists():
            shutil.rmtree(dest)
        work = Path(f"{BUILD_PREFIX}{sha}")
        t0 = time.monotonic()
        added = False
        try:
            if work.exists():
                _cleanup_worktree(repo, work)
            base = spec["base_sha"]
            _git(repo, "rev-parse", "--verify", f"{base}^{{commit}}")
            _git(repo, "worktree", "add", "--detach", "--force", str(work), base)
            added = True
            for rel in spec["deletes"]:
                tgt = work / rel
                if tgt.is_file() or tgt.is_symlink():
                    tgt.unlink()
            for rel, data in spec["files"].items():
                tgt = work / rel
                tgt.parent.mkdir(parents=True, exist_ok=True)
                tgt.write_bytes(data)
            nm = repo / "node_modules"
            if not nm.exists():
                return {"ok": False, "stage": "setup", "sha16": sha, "log": "repo has no node_modules to link"}
            os.symlink(nm, work / "node_modules")
            _git(work, "add", "-A")  # boundary checks read `git ls-files`
            code, log = _run(["npm", "run", "build", "--silent"], work, build_timeout)
            if code != 0 or not (work / "dist" / "index.html").is_file():
                return {"ok": False, "stage": "build", "sha16": sha, "log": log[-1500:]}
            bcode, blog = _run(["npm", "run", "check:boundaries", "--silent"], work, 300)
            if bcode != 0:
                return {"ok": False, "stage": "boundaries", "sha16": sha, "boundaries_ok": 0, "log": blog[-1500:]}
            tmp = cache / f".{sha}.tmp"
            if tmp.exists():
                shutil.rmtree(tmp)
            tmp.mkdir(parents=True)
            for name in CACHE_COPY:
                src = work / name
                if src.exists():
                    _clone(src, tmp / name)
            os.symlink(nm, tmp / "node_modules")
            os.symlink(repo / "public", tmp / "public")
            meta = {"ok": True, "bundle_sha16": sha, "name": spec["name"], "base_sha": base, "boundaries_ok": 1,
                    "build_seconds": round(time.monotonic() - t0, 1), "overlay_files": len(spec["files"]),
                    "overlay_deletes": len(spec["deletes"]), "config": spec["config"]}
            (tmp / "build_meta.json").write_text(json.dumps(meta, indent=1, sort_keys=True) + "\n")
            os.replace(tmp, dest)
            return {**meta, "dir": str(dest), "cached": False}
        except BundleError as exc:
            return {"ok": False, "stage": "git", "sha16": sha, "log": str(exc)}
        except OSError as exc:
            return {"ok": False, "stage": "io", "sha16": sha, "log": f"{type(exc).__name__}: {exc}"}
        finally:
            if added or work.exists():
                _cleanup_worktree(repo, work)


def _clone(src: Path, dst: Path) -> None:
    """Copy-on-write clone where the filesystem supports it (APFS), else a plain recursive copy."""
    flags = ["-cR"] if sys.platform == "darwin" else ["-R", "--reflink=auto"]
    if subprocess.run(["cp", *flags, str(src), str(dst)], capture_output=True).returncode != 0:
        subprocess.run(["cp", "-R", str(src), str(dst)], check=True)


def _cleanup_worktree(repo: Path, work: Path) -> None:
    try:
        link = work / "node_modules"
        if link.is_symlink():
            link.unlink()  # never let rmtree/worktree-remove follow into the shared node_modules
        subprocess.run(["git", "-C", str(repo), "worktree", "remove", "--force", str(work)], capture_output=True)
    finally:
        if work.exists():
            shutil.rmtree(work, ignore_errors=True)
        subprocess.run(["git", "-C", str(repo), "worktree", "prune"], capture_output=True)


if __name__ == "__main__":
    repo = Path(__file__).resolve().parent.parent
    cmd = sys.argv[1] if len(sys.argv) > 1 else "pack"
    if cmd == "pack":
        sys.stdout.buffer.write(pack_from_git(repo, sys.argv[2] if len(sys.argv) > 2 else "current"))
    elif cmd == "genesis":
        sys.stdout.buffer.write(pack("genesis", base_sha(repo), {}))
    elif cmd == "build":
        print(json.dumps(materialize_build(Path(sys.argv[2]).read_bytes(), repo, repo / "octave_work" / ".builds"), indent=1))
