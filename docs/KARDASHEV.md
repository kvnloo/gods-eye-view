# Kardashev Engine · local GEV replay

This opt-in data layer reads a snapshot of two independent experiments. No live telemetry or power-system solver runs in the browser. Ordinary GEV loads do not request the snapshot.

- [Nigeria, 6 March 2013 at noon UTC](http://127.0.0.1:5198/?kardashev=1&frame=36#v=2&lat=9&lon=13&alt=2900000&pitch=-90) — move back or forward an hour to inspect the three targeted curtailments. Switch Octave / Nominal LP at the same time. Pick a line for signed MW and a bus for generation. Details explains the controls.
- [World, 2004–2018](http://127.0.0.1:5198/?kardashev=1&view=world#v=2&lat=10&lon=20&alt=20000000&pitch=-90) — scrub across held-out years. Select countries to compare demand served and peak backup. Pins are schematic label points, not plant locations.

## Reading the evidence

The world study uses [Tong et al.](https://doi.org/10.5281/zenodo.5463202) and Natural Earth label locations. The local wind/solar mixes raise mean service from 83.888% to 85.181% with equal weight per country-year. Peak backup rises in 260 of 600 comparisons. This is not a global energy-weighted gain. OpenUSD checks preserve the exported values; they do not establish grid feasibility.

The Nigeria case uses the PyPSA-Earth model and a separate Octave search over 64 equal-budget candidates. The chosen allocation is 72% solar, 18% wind, 10% battery and 0% lines. The globe shows the original dispatch: 71 buses and 95 DC line flows relative to 70% of nominal ratings. Hourly AC tests are separate checks with 0.95 lagging power factor and half compensation, not replacement line flows. The fixed schedule passed 10/48 hours for Octave and 12/48 for Nominal LP.

For Octave, bounded redispatch reached 45/48. An additional 32.05 MWh of modeled solar curtailment at bus 162 over the remaining three hours cleared all 48 in the follow-up trial. The pink marker identifies the location; the map does not substitute a new dispatch. Passing the checks does not mean extra energy was delivered. The same-service emissions comparison is a separate experiment. No least-cost winner is shown when its audit fails. This is not an investment recommendation or a civilization-scale power estimate.

## Rebuild locally

Set `TWIN_ROOT` to the run containing `global/` and `earth/`, and `ENGINE_ROOT` to the matching engine evidence directory containing `integrity/`, `redispatch/`, `spill_check/`, `branch_losses/` and `least_cost/`. Use the matching revision of both runs. The exporter checks input alignment and audit totals before writing the pack.

```sh
uv run --python 3.12 --with numpy --with usd-core python scripts/export-kardashev.py "$TWIN_ROOT" "$ENGINE_ROOT" public/kardashev/replay.json
node --import=./build/registerVue.js --test src/app/kardashevLayers.test.mjs
npm run build
```

Serve the build locally and run `node scripts/qa-kardashev.mjs http://127.0.0.1:5198` against it. Pass an existing output directory as the next argument for browser screenshots. The generated JSON is git-ignored, but Vite copies it into the build. Do not publish the local build or copy the dataset into a public branch.
