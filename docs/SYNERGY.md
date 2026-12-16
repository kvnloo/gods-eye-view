# Synergy relief desk

Run `npm run dev`, open `/?synergy=1` and dismiss the welcome dialog. Choose
Harvey, Rasuwa or Darfur to center the map. Each example uses the first
road path with geometry in the published HUM-15 theater. The white point
is the depot and the orange point is the destination. Pin a dossier to
keep its geometry when switching theaters. Sites and corridors are independent
desk overlays. Changing them leaves the normal layer registry and share links alone.

The p95 metric describes the whole theater under the modeled C policy.
It is not a risk estimate for the selected road. The simulation missed
its primary gate in [HUM-15](https://github.com/kvnloo/gods-eye-view/pull/357).
Never infer present conditions or use the paths to dispatch aid.
The desk verifies the published receipt's SHA-256, then checks the policy
against that receipt. An intact artifact is evidence about the experiment.
It cannot confirm field observations.

## Loading

The standalone Vite dev server selects the module by query. Preview internally
rewrites the same query to the independently built `synergy.html`.
Static hosts must implement that rewrite for `/` and `/index.html` and
key document caching by query. Alternatively use `/synergy.html?synergy=1`.
Serve over HTTPS or localhost for Web Crypto. The optional bundle supplies
English, French and Spanish desk labels. Other locales fall back to English.

## Group review

Offline demo stays in the page and shows one simulated agent cursor.
Shared tabs joins the same-origin `ripple-gev-bridge` BroadcastChannel.
All participating tabs on that origin share one room. WebSocket mode
requires a trusted host relay at `/synergy/room` on the same origin.
There is no hosted relay, pairing service or automatic network join.
Only use shared modes with trusted participants. The host owns room access,
identity, permission checks and any persistence into the Ripple Loro document.

The relay forwards JSON strings. A `gev.join.v1` message with an actor ID
requests the latest shared values. For example, a host can send a focus update.

```json
{"type":"gev.room.v1","actor":"peer-a","clock":12,"key":"focus","value":"rasuwa"}
```

Each key has its own Lamport clock with actor ID as the final tie breaker.
Use a unique actor ID per session. The other keys are `pin/<theater>`
(boolean), `layers` (subset of `sites` and `corridors`), and `viewport`
(longitude x, latitude y, camera height in meters as zoom, north up).
Share view sends that camera position explicitly. Pointer movement in shared
mode sends ephemeral Ripple presence including normalized cursor x/y,
selection and viewport. Idle peer cursors disappear after 15 seconds.
Use human and agent kinds as display metadata only.

The [JEV router](https://github.com/kvnloo/gods-eye-view/pull/356) is optional.
A fired `gev:jev-shadow` event produces a `gev.aodl.intent` observation with
the route and confidence. The desk omits speech text, abstentions and ignore.
Incoming intents are displayed for review and never execute a tool.
The router, weights and Ripple host are separate from this distribution.

## Handoffs

Export task + receipt downloads a single JSON object containing the brief,
the HUM-15 `claim_bundle.v1.json` with the selected coordinates, and a draft
[synergy-tasks](https://github.com/kvnloo/synergy-tasks) receipt. For a manual
72-hour claim draft, enter the issue number, GitHub login and current
synergy-tasks base SHA. Claim acceptance, tests, final head binding and
independent verification belong to the task repository. No issue or comment
is posted. Send to Civ emits a local `civ:glass-pane` event with a
`civ.glass-pane.v0` detail, an unverified evidence badge and a public source link.
A listening host can use it to open policy review. No game code is bundled.

## Reproduction

Build bab2cc08e and the candidate with the same Node version and lockfile.
Set `GEV_BASE_DIST` to the saved baseline distribution and run `npm test`
after building the candidate. This turns on the byte comparison in the desk
tests. The benchmark uses two independent builds, an isolated GPU runner,
four cold ABBA blocks and two active samples per block. See
`octave_work/synergy/run.sh` for the expected layout. The active profile
checks the 1080p canvas, map features, camera movement and provenance rows.
It permits the NASA CMR Client-Id preflight in the synthetic external API
fixture. Each browser identifies its GPU on an empty page before cold navigation. Run
`python3 octave_work/synergy/score.py results` on downloaded samples, and
verify package boundaries and the entry comparison separately before
interpreting the report.

## Rendering a simulation

While the desk is connected, automatic Smart Layers enables are held back.
Saved layers stay in place. Use the normal layer controls to add live data
explicitly. That data can keep the globe rendering while the camera is still
and is separate from the simulated route. Closing the page releases the
visibility guard without writing a Smart Layers preference.

Each desk owns one point collection and one polyline collection. Changes to
the visible dossiers or overlay switches rebuild their contents. Cursor
traffic, peer expiry and task handoff leave the scene alone. On narrow
Camera drags and wheel zooms stop quickly in the desk. Teardown restores the
previous coasting settings unless the user changed them during review.
screens the desk docks along the bottom and scrolls independently.
