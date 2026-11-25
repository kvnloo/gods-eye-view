# dream-loop app capture

Renders a candidate build of the real app (dev server on :8801) at exact views1000 view ids, pairs each render with
that view's own target, and writes a `gev-dreamloop/capture-1` manifest for the scorer
(`tools/dreamloop-eval`, contract in `../../dreamloop-eval/CONTRACT.md`).

## Files

| file | what it is |
|---|---|
| `split-gevg-L-v1.json` | Versioned GEV-G split on views1000 L-ids (`gev-dreamloop/split-1`): TRAIN = L00 L01 L02 L04 L05 L06 L07 L09, HELD-OUT = L03 L08. |
| `lib.mjs` | Split checks, target pairing, selection, build id, capture status, manifest records and checks. |
| `rig.mjs` | Browser rig. Its camera and tile-wait block is copied verbatim from `views1000/capture.mjs`. |
| `cli.mjs` | Commands (below). |
| `classmask.py` | Per-view 1-channel OSM class masks, built from the views1000 reference capture (decoder `gevg.class_mask`). |
| `capture.spec.mjs` | Tests: `node --test tools/dreamloop/capture/capture.spec.mjs` |

## Split provenance

The split comes from `gev-factory/apploop/split.json`. That file holds the GEV-G prereg held-out location indices
3 and 8 (H3, H8) and states "If the owner clears it, held-out = L03, L08". The split file records that source's
sha256 and the quoted statement. `verify-split`, `select` and `capture` fail if the source is missing, has changed,
or names other held-out L-ids. None of them substitutes or invents a split.

## Commands

```sh
cd tools/dreamloop/capture
node cli.mjs verify-split
node cli.mjs select                       # d1b targets: /Volumes/storage/gev-views/<view>/CURRENT.json
node cli.mjs select --targets d2:<dir>    # D2 targets: <dir>/<view>/TARGET.json (schema gev-dreamloop/target-1)
S=$(ls -t /Users/kvn/workspace/sandbox/tek/work/gev-factory/appcapture/selections/*.json | head -1)
PY=/Users/kvn/workspace/sandbox/tek/work/gev-factory/gevg/.venv/bin/python
$PY -I classmask.py $S /Users/kvn/workspace/sandbox/tek/work/gev-factory/appcapture/classmasks [view ...]
node cli.mjs capture --selection $S --theme wintercats --modes score,look,clear \
  [--per-panel N | --ids L03-S00-V00,...] [--query '&nearField=1'] [--theme-param theme] \
  --class-masks /Users/kvn/workspace/sandbox/tek/work/gev-factory/appcapture/classmasks [--run-id ID]
node cli.mjs finalize <run dir>           # rebuild a run's manifest from caps.jsonl + run-input.json
node cli.mjs check <manifest.jsonl>
node cli.mjs merge <out.jsonl> <a.jsonl> <b.jsonl> ...
```

- Each `select` run picks up new targets as D1b fills in. View ids never change. A D2 target for a view uses the
  same view id, and its `target.version` starts with `d2:`.
- Run the same `capture` again to recapture a build. The build id stays the same and only `run_id` changes.
- The default output root is `gev-factory/appcapture` (internal disk, about 3–4 MB per PNG per view and mode). For bulk runs,
  use `--out-root /Volumes/storage/gev-appcapture`.
- The rig refuses port 8797. It also refuses a server whose working directory is not this worktree, because the
  build identity would then be unknown.

## Identity and status rules

- `build_id = <theme>@t<app tree sha12>[+d<dirty diff sha8>][+q<query sha8>]`. The app tree is every tracked file
  except `tools/dreamloop*`, so a commit that only changes tooling does not change the build id. The record keeps
  `commit` (HEAD), `preset_sha256` (the preset the page actually loaded) and the server's pid and cwd. If the app tree
  or the dirty diff changes during a run, every record of that run is `excluded: build_changed_during_run`.
- Camera: the reference capture's recorded ground height is used, with no resampling. The code is the same `setView`
  as views1000. The realized camera is read at screenshot time and must match the reference `camera_check` within
  1e-7° and 1 cm. Otherwise the record is `excluded: camera_mismatch`.
- `incomplete` means one of: tiles not complete (3 stable polls, as in views1000), OSM mask not idle, near-field not
  idle, re-screenshot MAD > 1.0/255, or a capture error.
- `excluded` means one of: job, ground, camera, size or theme mismatch, theme errors, or build changed.
- A target pairs with a view only if all of these hold: `CURRENT.json.id` equals the view; the file sha equals the
  CURRENT sha; the views1000 manifest attempt passed; and that attempt's `source_sha256` equals the reference
  capture's `rgb_sha256`, which means the target was painted from this view's own frame. A target sha that would
  serve two views drops both. Views without a valid target are listed in the selection's `skipped` with a reason
  and are never captured.
- Render modes: `score` and `look` use the build as loaded. `clear` drops the optics techniques (`OPTICS = ['dof']`,
  the same as apploop's `*-clear` arms). Only `score` is scored.
