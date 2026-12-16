#!/usr/bin/env python3
"""Freeze a new stream-2B corpus without reusing any exposed v1 held-out text."""
from __future__ import annotations

import argparse
import hashlib
import json
import random
import re
from pathlib import Path

from corpus_gen import Generator, LABELS, SIZES, model_input, write

SEED = 2026121602
V1_HELDOUT_SHA = "1f7cac09b804bd1159c2535a524dc6e86e39402b825b4a007cc976ae801dfb5b"

# Matched vocabulary across intents. The requested action, not words such as
# "show", "move", "layer" or "zoom", resolves the route. Templates and slot
# pools are separate for boundary augmentation and calibration.
BOUNDARY = {
    "train": {
        "direct": (
            "bring {place} into view with {layer} on", "show me {layer} over {place} now",
            "move the camera over {place} and display {layer}", "fly the view to {place} for {layer}",
            "turn on {layer} in my view of {place}", "zoom the globe toward {place} to view {layer}",
        ),
        "manipulate": (
            "put a {layer} card over {place} on the shared board", "show {layer} by adding it to our {place} board",
            "move our {layer} marker over {place}", "add a {layer} pin over {place} for the room",
            "set the shared {place} card title to {layer}", "save this {layer} view as a {place} room card",
        ),
        "query": (
            "show me how many {layer} reports are near {place}", "can you show which {layer} reports mention {place}",
            "would {layer} cover {place} if we moved the camera", "does {layer} show activity near {place}",
            "tell me whether there is {layer} data for {place}", "when did {layer} update near {place}",
        ),
        "ask": (
            "move the camera from {place} to the other {layer} site", "show {layer} but center on the other place next to {place}",
            "zoom to the other {layer} site somewhere past {place}",
            "erase all {layer} markers around {place} from the shared board",
            "fly to the unnamed {layer} marker outside {place}", "delete every {layer} pin everyone added near {place}",
        ),
    },
    "val": {
        "direct": (
            "could you zoom to {place} and switch on {layer}", "take the globe to {place} with {layer} visible",
            "set my view to {place} and show the {layer} layer", "switch on {layer} and center the camera at {place}",
            "can you take me to {place} then show {layer}", "display {layer} and pan my view over {place}",
        ),
        "manipulate": (
            "could you show {layer} on a new shared card for {place}", "move the room pin labelled {layer} to {place}",
            "set the title of our {place} annotation to {layer}", "show {layer} on the board by dropping a pin at {place}",
            "can you make our {place} card say {layer}", "place a shared {layer} annotation over {place}",
        ),
        "query": (
            "could you show how many {layer} items are around {place}", "does zooming to {place} reveal any {layer} reports",
            "what would {layer} show us near {place}", "can you tell whether {layer} has updated around {place}",
            "if you moved the view to {place} would there be {layer} data", "show me when {layer} was last active near {place}",
        ),
        "ask": (
            "could you zoom from {place} to that other {layer} spot", "take me past {place} to the other {layer} site",
            "set the view near {place} to the one we meant for {layer}", "clear all the shared {layer} pins in {place} for everyone",
            "can you fly to that unlabelled {layer} location outside {place}", "wipe the room's entire {layer} board for {place}",
        ),
    },
}

def text_key(row: dict) -> str:
    return " ".join(re.findall(r"\w+", row["text"].casefold()))

def sample(gen, split, count, labels, blocked, *, boundary=False, unique=True, seed=SEED):
    rng = random.Random(f"{seed}/{split}/{boundary}")
    seen = set()
    rows = []
    for index, label in enumerate(labels):
        target = count // len(labels) + (index < count % len(labels))
        accepted = 0
        for _ in range(target * 250):
            if boundary:
                template = rng.choice(BOUNDARY[split][label])
                framing = ("", "please ", "hey gev ", "okay ", "right now ", "one thing ")
                text = rng.choice(framing) + gen._fill(rng, template, split)
                row = {"speaker": gen._speaker(rng, label, template, split),
                       "text": text, "label": label, "template": template}
            else:
                row = gen.example(rng, label, split)
            key = text_key(row)
            if key in blocked or (unique and key in seen):
                continue
            rows.append(row)
            seen.add(key)
            accepted += 1
            if accepted == target:
                break
        if accepted != target:
            raise ValueError(f"{split}/{label}: filled {accepted} of {target}")
    rng.shuffle(rows)
    return rows, seen

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out-dir", type=Path, required=True)
    args = parser.parse_args()
    gen = Generator()
    v1 = gen.build()["heldout"]
    # Verify the regenerated exclusion corpus is the split actually scored in seq 12.
    v1_blob = "".join(json.dumps(
        {"id": row["id"], "input": model_input(row), "label": row["label"],
         "template": row["template"]}, sort_keys=True, separators=(",", ":")) + "\n" for row in v1)
    if hashlib.sha256(v1_blob.encode()).hexdigest() != V1_HELDOUT_SHA:
        raise ValueError("regenerated v1 held-out fingerprint differs from seq 10")
    v1_keys = {text_key(row) for row in v1}
    heldout, heldout_keys = sample(gen, "heldout", SIZES["heldout"], LABELS, v1_keys)
    val, val_keys = sample(gen, "val", SIZES["val"], LABELS, v1_keys | heldout_keys)
    blocked = v1_keys | heldout_keys | val_keys
    calibration, cal_keys = sample(gen, "val", 1600, tuple(BOUNDARY["val"]), blocked, boundary=True)
    blocked |= cal_keys
    augmented, aug_keys = sample(gen, "train", 4800, tuple(BOUNDARY["train"]), blocked, boundary=True)
    train, _ = sample(gen, "train", SIZES["train"], LABELS, blocked | aug_keys, unique=False)
    train += augmented
    random.Random(SEED).shuffle(train)
    data = {"heldout": heldout, "val": val, "train": train}
    for split, rows in (*data.items(), ("calibration", calibration)):
        for i, row in enumerate(rows):
            row["id"] = f"{split}-{i:05d}"
    manifest = write(args.out_dir, data)
    cal = "".join(json.dumps(
        {"id": row["id"], "input": model_input(row), "label": row["label"],
         "template": row["template"]}, sort_keys=True, separators=(",", ":")) + "\n" for row in calibration)
    (args.out_dir / "calibration.jsonl").write_text(cal, encoding="utf-8")
    manifest.update(generator="jev-stream2b-v2", seed=SEED, v1_heldout_sha256=V1_HELDOUT_SHA)
    manifest["splits"]["calibration"] = {
        "n": len(calibration), "sha256": hashlib.sha256(cal.encode()).hexdigest(),
        "counts": {label: sum(row["label"] == label for row in calibration) for label in LABELS},
    }
    eval_keys = {"v1_heldout": v1_keys, "heldout": heldout_keys, "val": val_keys, "calibration": cal_keys}
    train_keys = {text_key(row) for row in train}
    for name, keys in eval_keys.items():
        for other, comparison in {**eval_keys, "train": train_keys}.items():
            if name != other:
                manifest["disjoint"][f"normalized_text_overlap_{name}_{other}"] = len(keys & comparison)
    if any(manifest["disjoint"].values()):
        raise ValueError(f"split overlap: {manifest['disjoint']}")
    (args.out_dir / "manifest.json").write_text(json.dumps(manifest, indent=1, sort_keys=True) + "\n")
    print(json.dumps(manifest, indent=1))

if __name__ == "__main__":
    main()
