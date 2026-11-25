"""Per-view OSM class masks for the scorer (gev-dreamloop/capture-1 `class_mask`).

The mask comes from the views1000 REFERENCE capture of the same view id (rgb.png + the theme engine's OSM debug
overlay osm.png), so it is identical for every candidate build and for the target, which is painted from that rgb.
Decoder: gevg.class_mask (GEV-G), at full frame size. Output: 1-channel PNG of class indices
0 water, 1 veg, 2 building, 3 road, 4 other; plus <file>.json with view_id, sha256 and the source shas.
GEV-G's decoder has no "unknown" output, so 255 is never written.

usage: gevg/.venv/bin/python -I classmask.py <selection.json> <out_dir> [view_id ...]
"""
import sys, json, pathlib, hashlib
sys.path.insert(0, "/Users/kvn/workspace/sandbox/tek/work/gev-factory/gevg")
import cv2, gevg  # noqa: E402

sha = lambda p: hashlib.sha256(pathlib.Path(p).read_bytes()).hexdigest()


def main(sel_file, out_dir, ids):
    sel = json.loads(pathlib.Path(sel_file).read_text())
    ref_root = pathlib.Path(sel["targets"]["refRoot"])
    gevg.BULK = ref_root
    out = pathlib.Path(out_dir); out.mkdir(parents=True, exist_ok=True)
    W, H = sel["frame"]["width"], sel["frame"]["height"]
    for v in sel["views"]:
        vid = v["view_id"]
        if ids and vid not in ids: continue
        d = ref_root / vid
        rgb_sha = sha(d / "rgb.png")
        if rgb_sha != v["ref"]["rgb_sha256"]:
            print(json.dumps({"id": vid, "ok": False, "reason": "reference_rgb_changed"})); continue
        lab = gevg.class_mask(vid, size=(W, H)).astype("uint8")
        f = out / f"{vid}.classes.png"
        cv2.imwrite(str(f), lab)
        meta = {"view_id": vid, "sha256": sha(f), "classes": gevg.CLASSES, "decoder": "gevg.class_mask",
                "reference_rgb_sha256": rgb_sha, "reference_osm_sha256": sha(d / "osm.png"), "size": [W, H],
                "share": {c: round(float((lab == i).mean()), 4) for i, c in enumerate(gevg.CLASSES)}}
        (out / f"{vid}.classes.png.json").write_text(json.dumps(meta, indent=1))
        print(json.dumps({"id": vid, "ok": True, "share": meta["share"]}), flush=True)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], set(sys.argv[3:]))
