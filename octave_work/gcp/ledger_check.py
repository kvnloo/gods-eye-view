#!/usr/bin/env python3
"""Append to and validate a hash-chained experiment ledger (JSON Lines). Stdlib only, Python 3.11+.

  ledger_check.py check  LEDGER.jsonl           exit 0 when valid, 1 with one line per problem
  ledger_check.py append LEDGER.jsonl 'JSON'    add seq, ts and prev, then write one line

Record types: prereg, amend, result, note. See ../SKILL.md for the fields.
"""
from __future__ import annotations

import hashlib
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

GENESIS = "0" * 64
VERDICTS = {"keep", "discard", "inconclusive", "null"}
REQUIRED = {
    "prereg": ("question", "primary_metric", "n", "stop_rule"),
    "amend": ("amends", "changes", "cause"),
    "result": ("prereg", "arm", "verdict", "n", "device", "command"),
    "note": ("text",),
}


def line_hash(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def check_lines(lines: list[str]) -> list[str]:
    """Return one message per problem; an empty list means the ledger is valid."""
    problems: list[str] = []
    prev = GENESIS
    last_ts = ""
    prereg_of: dict = {}  # prereg seq -> experiment
    has_result: set[str] = set()
    for idx, raw in enumerate(lines, 1):
        def bad(msg: str) -> None:
            problems.append(f"line {idx}: {msg}")

        try:
            rec = json.loads(raw)
        except json.JSONDecodeError as e:
            bad(f"not JSON ({e.msg})")
            prev = line_hash(raw)
            continue
        if not isinstance(rec, dict):
            bad("record is not an object")
            prev = line_hash(raw)
            continue
        if rec.get("seq") != idx:
            bad(f"seq is {rec.get('seq')!r}, expected {idx}")
        if rec.get("prev") != prev:
            bad("prev does not match the hash of the previous line (edited, reordered or deleted)")
        ts = rec.get("ts")
        if not isinstance(ts, str) or not ts:
            bad("ts missing")
        elif ts < last_ts:
            bad("ts goes backwards")
        else:
            last_ts = ts
        kind, exp = rec.get("type"), rec.get("experiment")
        if kind not in REQUIRED:
            bad(f"type {kind!r} is not one of {sorted(REQUIRED)}")
        else:
            for key in REQUIRED[kind]:
                if rec.get(key) in (None, ""):
                    bad(f"{kind} needs '{key}'")
            if kind != "note" or exp:
                if not isinstance(exp, str) or not exp:
                    bad("experiment missing")
        if kind == "prereg" and isinstance(exp, str):
            if exp in prereg_of.values():
                bad(f"experiment {exp!r} already has a prereg; use amend")
            prereg_of[idx] = exp
        elif kind == "amend":
            if prereg_of.get(rec.get("amends")) != exp:
                bad("amends must name a prereg seq of the same experiment")
            if exp in has_result:
                bad("amend after a result; a change after scoring is a new experiment")
        elif kind == "result":
            if prereg_of.get(rec.get("prereg")) != exp:
                bad("result must cite the prereg seq of the same experiment (no prereg, no result)")
            if rec.get("verdict") not in VERDICTS:
                bad(f"verdict must be one of {sorted(VERDICTS)}")
            elif rec["verdict"] == "null" and not rec.get("notes"):
                bad("a null verdict needs 'notes' saying why")
            if isinstance(exp, str):
                has_result.add(exp)
        prev = line_hash(raw)
    return problems


def read_lines(path: Path) -> list[str]:
    return [ln for ln in path.read_text(encoding="utf-8").split("\n") if ln.strip()]


def append(path: Path, record: dict, now: datetime | None = None) -> dict:
    """Append `record` after validating the result; the file is untouched when the new line is invalid."""
    lines = read_lines(path) if path.exists() else []
    prev = line_hash(lines[-1]) if lines else GENESIS
    ts = (now or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ")
    full = {"seq": len(lines) + 1, "ts": ts, "prev": prev, **record}
    full.update(seq=len(lines) + 1, prev=prev)
    raw = json.dumps(full, sort_keys=True, separators=(",", ":"))
    problems = check_lines(lines + [raw])
    if problems:
        raise ValueError("; ".join(problems))
    with path.open("a", encoding="utf-8") as fh:
        fh.write(raw + "\n")
    return full


def main(argv: list[str]) -> int:
    if len(argv) >= 2 and argv[0] == "check":
        problems = check_lines(read_lines(Path(argv[1])))
        print("\n".join(problems) if problems else f"OK {argv[1]}")
        return 1 if problems else 0
    if len(argv) == 3 and argv[0] == "append":
        try:
            rec = append(Path(argv[1]), json.loads(argv[2]))
        except (ValueError, TypeError) as e:
            print(f"refused: {e}", file=sys.stderr)
            return 1
        print(f"appended seq {rec['seq']}")
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
