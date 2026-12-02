# World Campaign · Kevin’s GEV field guide

**Working interpretation, December 21, 2026:** The reward is being able to point at a real system, show what changed because of your work and choose the next move. A globe of repo headquarters or green contribution squares would answer the wrong question. A missing link in the evidence is a useful mission, not a failure or a reason to invent a location.

[Open World Campaign on Studio](http://127.0.0.1:5199/) · [Grid and weather replay](http://127.0.0.1:5199/explore/?kardashev=1&frame=36#v=2&lat=9&lon=13&alt=2900000&pitch=-90) · [Europe](http://127.0.0.1:5199/explore/europe) · [Illinois](http://127.0.0.1:5199/explore/illinois) · [Water](http://127.0.0.1:5199/explore/water)

## Play the next turn

1. Choose **Projects → mcap**. Look at the published benchmark and the viewer’s dependency pin. Choose **Track objective**. Switch to **Field → Sidewalk delivery**. Same project, different claim: a delivery fleet uses that format, but which reader and release does it use?
2. Choose **Projects → PyPSA** for a result you can reproduce now. Then **Models → Power through the night** for a separate counterfactual in Nigeria. A working patch and a better dispatch are different achievements. Explore the hours that failed, not just the annual average.
3. Use **Networks** to see where you have a known connection. A connection is not an endorsement, an adoption event or a verified close friend. No automatic messages or actions on GitHub. Scouting and tracking are browser-local progress, not impact scores.
4. **Play on TV** on Studio opens a time-limited receiver. Use the displayed address in the TV browser on the same Wi-Fi. Return to the globe on Studio to steer it. The review panels, globe, model results, sources and tracked objective stay on screen. The TV tours the board until you take control. **Stop sharing** closes the listener; otherwise it expires after four hours. Use a trusted network. Mirror only the receiver view if using AirPlay.

## What we carried forward

| Prior work or request | Requirement this creates | What is in the build |
|---|---|---|
| December 2 America thread, [Yohei reference](https://x.com/yoheinakajima/status/2125786714455359784), `civ-america-20261202/PLAN.md`, [USACiv](https://github.com/kvnloo/usaciv) | The Karpathy-inspired real-data explorer and the Factory game are separate. Share rendering and data plumbing; never turn a statistic about an area into a personal achievement. | Native GEV globe with source-backed missions, geographic cells, local county, water and grid drill-downs. Not a replacement for the full county explorer. |
| `kvnloo/gev-civ`, downstream `exp/city-game-hud`, `land/city-world-game-preview`, `docs/city-civ-coop` | Keep the map visible. Use the hex view to choose a place, then inspect a specific claim. Distinguish observed conditions from proposed changes. | H3 cells and selectable briefings over Cesium. Unlocated work stays searchable off-map. No fabricated cities or copied game assets. |
| `civ-gamification/docs/DOGFOOD_ALPHA.md` | “What changed? Which cities need me? What is blocked? Why does this work matter? Where should I go next?” A city is a persistent program. A trade route should mean actual reuse. | One tracked objective, next evidence question, sources, filters and exploration progress. A full historical Chronicle, Council and dependency routes are not yet implemented. |
| `oss-factory/README.md`, `factory/VERIFIED_OSS_LOOP.md`, the flow-engineering and energy-twin threads | Separate activity from accepted work, package inclusion, adoption and measured outcomes. Decide what to work on next instead of maximizing merges. | Read-only public merge and tag collection; selected package, downstream and regression checks; human-reviewed deployment examples. No changes to Factory scheduling. |
| `oss-factory/2026-12-21-energy-twins/README.md`, `oss-factory/kardashev/Progress.md`, PyPSA and the existing GEV replay | Show the constraint, baseline, adverse result, intervention and remaining uncertainty. Model results are neither live telemetry nor energy delivered. | Country weather comparisons, Nigeria replay and Europe/Germany line inspection alongside OSS work. No conversion from contributions to watts. |
| Nexus and contact-mapping threads | Use existing relationships, not scraped addresses or employer headquarters. Let a trusted introduction be a possible next step, never an automatic one. | Private country-level clusters with profile links; separate aggregate TV view. |
| `gev-promotion-1221/Review.md`, `promote/tv-relay-opt-in-1221`, `feat/cast-mobile` | Preserve the existing casting path. A display across the room needs the whole campaign, not a stripped globe. | Recovered relay, sender, receiver and Tizen launcher. Browser receiver verified at 1920×1080. Physical Samsung, Google Cast and AirPlay have not been independently verified in this run. |

## Research engine and findings

The snapshot enumerated **324 merged public contributions across 144 repositories outside the kvnloo namespace**. This includes forks. For each repository, the collector checks the newest eligible merge at the publication date of its latest GitHub release. In **80 repositories** that merge is an ancestor of the tag. This is a lower bound under that test, not a package or user count. A missing match may mean a backport, missing release, a branch split or no eligible candidate. A monorepo release for another component is not proof that a package includes a change.

| Lead | What the evidence actually supports | Next useful research |
|---|---|---|
| Robotics · Foxglove MCAP | Your 100k single-message chunk benchmark is in the [published Rust 0.26.0 source](https://docs.rs/crate/mcap/0.26.0/source/benches/reader.rs), absent from 0.25.0. The [reader was refactored](https://docs.rs/crate/mcap/0.26.0/source/src/sans_io/indexed_reader.rs). [Rerun 0.47.0](https://github.com/rerun-io/rerun/blob/0.47.0/Cargo.lock) pins 0.25.0. [Coco](https://foxglove.dev/customers/coco) combines robot logs with MCAP. Neither its decoder version nor use of your separate Python schema fix is established. | Run the indexed-reader comparison on one public robot recording. Look for the first downstream pin that includes the change and exercises that path. Do not claim faster deliveries. |
| Runtime · Ada | [Node adopted Ada](https://nodejs.org/en/blog/release/v18.16.0) before your optimization. [Node 26.13.1](https://github.com/nodejs/node/blob/v26.13.1/deps/ada/ada.h) embeds Ada 4.0.0, before that merge. | Verify both a newer dependency and the call path before timing Node. |
| Energy · PyPSA | In PyPSA 1.4.0, HiGHS solved the two-scenario meshed example with transmission losses. Both flow tables were finite, aligned and 10 × 14. Applying the removed conversion to the same three-dimensional loss array raised `ValueError`. This compares the specific conversion, not two entire installations. | Find a published study that uses both scenarios and line losses, with a pinned version. |
| Fusion · OpenFUSIONToolkit | [The SPARC/ARC analysis](https://meetings-archive.aps.org/dpp/2024/to06/5/) used TokaMaker. [SPARC](https://cfs.energy/technology/sparc/) provides a site to inspect. The research predates your spline fix. | Test a zero-axis profile against a public equilibrium. Look for downstream version evidence. |
| Film · OpenEXR | [OpenEXR](https://openexr.com/en/latest/about.html) is in the VFX Reference Platform. That does not establish which productions ran your code. | Verify a specific Python package and round-trip the affected attribute. |

**Kardashev:** Across 600 modeled country-years (40 countries, 2004–18), mean demand served rose from 83.888% with a common mix to 85.181% with local mixes. Peak backup got worse in 260 cases. In the Nigeria simulation, the archived design passed fixed AC checks in 10 of 48 hours versus 12 for nominal. Redispatch reached 45; another 32.05 MWh of solar curtailment reached 48. These are scenario checks, not a field intervention. The next experiment is a held-out weather window with explicit backup and curtailment costs.

**Network coverage:** 7 of 9 GitHub mutuals, 3 of 201 X mutuals and 2 of 3,418 LinkedIn connections have usable country evidence. That is 12 account links across five countries, not necessarily 12 people. Use public profile country evidence and corroborated explicit links, not name similarity. Country markers are not live locations. Missing locations remain unknown. The TV omits names, profile links and groups with fewer than three account links; a private network selection sends only the network category. The TV shows two aggregate groups. This reduces disclosure; account overlap means it is not a guarantee of anonymity.

## Operations and next decisions

- Run the following from the GEV campaign worktree. The first two commands reproduce specific claims. `research.py` rebuilds from local snapshots; add `--refresh` to recollect public GitHub and local Nexus data. The snapshot is on demand, not a live feed. Reviewed project-use examples and individual artifact versions remain pinned until explicitly updated.

```sh
uv run --python 3.12 scripts/world/prove.py
uv run --python 3.12 scripts/world/trace.py
uv run --python 3.12 scripts/world/research.py
node scripts/world/qa.mjs
```

- The local installation lives in `~/.local/share/gev-layers/world/`. Never serve that parent directory as a static site. Only its `site/` subtree contains built assets. The server chooses a separate JSON export for the receiver. Optional `countries.csv` uses `platform,id,country` with exact network identifiers and ISO two-letter countries; only use confirmed entries. Keep it outside the repository. Never put contact exports in a shared build or issue.
- If stopped, run `python3 ~/.local/share/gev-layers/serve.py` for drill-downs and `node ~/.local/share/gev-layers/world/world.mjs` for the campaign in separate sessions. Automatic launch after reboot was not verified. The TV listener is off by default. A compatible Samsung installation needs the existing app and configured address; the browser path does not.
- Next priority: retain dated evidence changes between refreshes. A useful turn is “my benchmark is now in a published package, but this downstream viewer still pins the prior version.” The next unlock is a reproducible downstream effect, not more points. Add routes only for verified dependency edges. Keep local contacts and all outreach separate from the public graph.
