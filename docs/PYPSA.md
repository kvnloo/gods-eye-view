# Local PyPSA layers

These are **solved simulations**, not grid telemetry. GEV draws straight bus
connections, not surveyed power-line routes. Only PyPSA `Line` components are
shown; links and transformers are not inferred. The globe does not run a solver.

[![SciGRID-DE simulated line loading and the Infrastructure panel](media/pypsa/grid.webp)](media/pypsa/walkthrough.webp)

[Watch the layer toggle and globe navigation](media/pypsa/walkthrough.webp).
The example shows SciGRID-DE (OSM-derived grid © OpenStreetMap contributors,
[ODbL](https://www.openstreetmap.org/copyright)). See [data sources](../DATA_SOURCES.md#local-pypsa-simulations-opt-in) before sharing a replay.

## Open a pack

Generate the pack below, run `npm run dev`, and append one of these queries:

- `?pypsaLayers=1&pypsaGrid=eur&pypsaShow=1` — seasonal European dispatch.
- `?pypsaLayers=1&pypsaGrid=de&pypsaShow=1` — SciGRID Germany.
- `?pypsaLayers=1&pypsaGrid=custom&pypsaShow=1` — a solved NetCDF network.

`pypsaShow=1` turns Lines on at startup. Omit it for manual toggles under
**Data Layers → Infrastructure**. `VITE_GEV_PYPSA_LAYERS=1` can enable the
catalog at build time instead of `pypsaLayers=1`. The default grid is `eur`.
Use **Zoom to layer**, then step through available samples with ‹ / › or
cycle scenarios with the scenario button. All enabled PyPSA layers follow.
`pypsaFrame` (zero-based) and `pypsaCase` select the initial sample and case.
Samples are model timestamps; the app does not interpolate gaps or follow the
wall clock. In Europe « / » jump between sampled days, not calendar days.

Click a line for its signed `flowMW` (`p0`, positive from bus0 to bus1),
effective `limitMW` and `loadingPct` = `100 × abs(p0) / limitMW`. Colors
change at 80% and 95%. `nominalMVA` and scenario `addedMVA` are ratings,
not MW dispatch. Bus maximum loading concerns incident Lines only. Distinct
components can share a location. German generator dispatch and demand are
in MW. Positive storage power is discharge; state of charge is MWh.

## Export

From the repo root, run only the command for the data you have:

```sh
uv run --python 3.12 --with pypsa==1.4.0 --with netcdf4 python scripts/export-pypsa.py custom /path/to/solved.nc
uv run --python 3.12 --with numpy==2.5.5 python scripts/export-pypsa.py eur /path/to/seasons
uv run --python 3.12 --with numpy==2.5.5 python scripts/export-pypsa.py de /path/to/gridusd21-primary
```

- **Custom:** one investment period, WGS84 bus coordinates, positive effective
  ratings and `lines_t.p0` for every line. Uses `s_nom_opt` for extendable
  lines and time-varying `s_max_pu` where supplied. Lines and buses only.
- **Europe:** energy-twin `network.json` and matched `resultNN.json` /
  `flowsNN.npz` receipts. Uses the held-out 12:00–23:00 samples only, not the
  training mornings. The 2013 seasonal pack covers 12 sampled days. The five
  original-demand cases are `base`, `ranked`, `uniform`, `frozen` and
  `frozen_uniform`. Ranked upgrades use that day's training scores; frozen
  keeps the first ranking. Uniform cases redistribute the corresponding extra
  MVA proportionally. These simulations allow unmet demand; do not interpret
  low loading as proof all demand was served.
- **Germany:** SciGRID-DE `dispatch.json`, `topology.json`, and `base` and
  `thermal` `.npy`/`.npz` arrays. The 24 hourly samples on 2011-01-01 compare
  baseline against a 10% line rating increase. Only this pack includes the
  optional generator, load and storage series.

The exporter writes a same-origin `public/pypsa/<grid>/index.json` and one
content-addressed JSON file per sample. Refresh the page after changing a pack.
The directory is git-ignored, **not private on a hosted server**. Vite copies
`public/` into `dist/` even with the flag off. Keep private packs on a local
server bound to loopback; use a clean checkout for a distributable build.
Replay layers do not get shared layer-state tokens.

## Checks

```sh
node --test src/app/pypsaLayers.test.mjs
# With both energy-twin packs exported and the dev server running:
node scripts/qa-pypsa.mjs http://127.0.0.1:5196
```
