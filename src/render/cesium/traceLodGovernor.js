/**
 * @module render/cesium/traceLodGovernor
 * @description Adjusts the photorealistic tileset's streaming knobs while the
 * camera moves, by how it moves and how much is still loading, and puts back
 * the shipped values once everything in view has loaded.
 *
 * The tables below are generated (`octave_work/tpu/emit_trace_lod_governor.py`)
 * from a surrogate fitted to real per-frame Cesium traces captured on a Spot L4
 * across network regimes (`octave_work/trace_capture.mjs`), then searched for
 * the settings with the lowest tail of tile-miss stall and settle time over
 * 10,000 perturbed networks on a TPU (`octave_work/tpu/trace_lod_jax.py`).
 *
 * Each scene tick (drawn or not) the governor sorts the camera into one state:
 *
 * - `descend`: moving, mostly downwards (a zoom in or a flight landing).
 * - `lateral`: moving, mostly sideways or turning (an orbit or a pan).
 * - `settle`: still, with tiles in view not yet loaded. Never changes the
 *   screen-space error, so what loads is the shipped detail.
 * - `parked`: still and loaded. Every knob is back at its shipped value, so a
 *   parked view is exactly as sharp as without the governor.
 *
 * A knob is only handed back if it still holds what the governor set: a value
 * someone set since (the quality setting's error, for one) is kept and becomes
 * that knob's own value. The screen-space error is moved by a ratio of its own
 * value, so it follows the quality setting.
 */

/** Cesium3DTileset properties the tables may set. */
export const TILESET_KNOBS = Object.freeze([
  'maximumScreenSpaceError',
  'skipLevelOfDetail',
  'baseScreenSpaceError',
  'skipScreenSpaceErrorFactor',
  'skipLevels',
  'immediatelyLoadDesiredLevelOfDetail',
  'loadSiblings',
  'cullRequestsWhileMoving',
  'cullRequestsWhileMovingMultiplier',
  'progressiveResolutionHeightFraction',
  'foveatedScreenSpaceError',
  'foveatedConeSize',
  'foveatedTimeDelay',
  'dynamicScreenSpaceError',
  'dynamicScreenSpaceErrorDensity',
  'dynamicScreenSpaceErrorFactor',
]);

/** Request scheduler limits the tables may set. */
export const SCHEDULER_KNOBS = Object.freeze([
  'maximumRequests',
  'requestsByServer',
]);

/** The tile host `requestsByServer` limits. */
export const TILE_HOST = 'tile.googleapis.com:443';

// <generated:trace-lod-tables>
export const TRACE_LOD_TABLES = Object.freeze({
  schema: 'gev-opt-tpu-trace-lod/1',
  run: '20261217T010113Z-6abfb0',
  sse: 16,
  descend: Object.freeze({
    maximumScreenSpaceError: 24,
    skipLevelOfDetail: false,
    baseScreenSpaceError: 4096,
    skipLevels: 3,
    immediatelyLoadDesiredLevelOfDetail: true,
    foveatedTimeDelay: 0,
  }),
  lateral: Object.freeze({
    cullRequestsWhileMovingMultiplier: 120,
    progressiveResolutionHeightFraction: 0,
  }),
  settle: Object.freeze({
    skipLevels: 3,
    immediatelyLoadDesiredLevelOfDetail: true,
    cullRequestsWhileMoving: false,
    cullRequestsWhileMovingMultiplier: 15,
    foveatedScreenSpaceError: false,
    dynamicScreenSpaceErrorDensity: 0.0008,
    maximumRequests: 24,
    requestsByServer: 72,
  }),
});
// </generated:trace-lod-tables>

/**
 * Translation per second, as a fraction of the height above the ground, under
 * which the camera counts as still.
 */
export const STILL_SPEED = 0.01;
/** Turn per tick (radians) under which the camera counts as not turning. */
export const STILL_TURN = 1e-4;
/** The time constant (seconds) the direction of travel is smoothed over. */
export const MOTION_TAU_S = 0.15;

/**
 * The state for one tick.
 * @param {{moving: boolean, down: number, side: number, loaded: boolean,
 *   queue: number}} sample `down` is the smoothed descent speed (m/s,
 *   positive descending), `side` the smoothed sideways speed (m/s), `queue`
 *   the tile requests pending or processing.
 * @returns {'descend'|'lateral'|'settle'|'parked'}
 */
export function governorState({ moving, down, side, loaded, queue }) {
  if (moving) return down > side ? 'descend' : 'lateral';
  return loaded && queue <= 0 ? 'parked' : 'settle';
}

/**
 * The knob values for a state, over the knobs' own values.
 * @param {'descend'|'lateral'|'settle'|'parked'} state
 * @param {Record<string, unknown>} own
 * @param {typeof TRACE_LOD_TABLES} [tables]
 * @returns {Record<string, unknown>} Only the knobs that differ from `own`.
 */
export function knobsFor(state, own, tables = TRACE_LOD_TABLES) {
  const table = state === 'parked' ? null : tables[state];
  const out = {};
  if (!table) return out;
  for (const [knob, value] of Object.entries(table)) {
    if (!(knob in own)) continue;
    let next = value;
    // The error is a ratio of the value it was searched against.
    if (knob === 'maximumScreenSpaceError')
      next = (own[knob] * value) / (tables.sse || 16);
    if (next !== own[knob]) out[knob] = next;
  }
  return out;
}

const sub = (a, b) => [a.x - b.x, a.y - b.y, a.z - b.z];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a) => Math.sqrt(dot(a, a));

/**
 * Govern `tileset`'s streaming knobs from the camera of each scene tick.
 * A stand-in without `prePassesUpdate` (a test's) is left alone.
 *
 * @param {object} tileset Cesium3DTileset.
 * @param {{scheduler?: object, requestRender?: () => void,
 *   tables?: typeof TRACE_LOD_TABLES, now?: () => number}} [options]
 *   `scheduler` is Cesium's `RequestScheduler`; `requestRender` draws a frame
 *   (in request-render mode a knob handed back needs one to take effect);
 *   `now` is in milliseconds.
 * @returns {{detach: () => void, state: () => string}}
 */
export function attachTraceLodGovernor(
  tileset,
  {
    scheduler = null,
    requestRender = () => {},
    tables = TRACE_LOD_TABLES,
    now = () => globalThis.performance.now(),
  } = {},
) {
  const none = { detach: () => {}, state: () => 'parked' };
  if (typeof tileset?.prePassesUpdate !== 'function') return none;
  if (!['descend', 'lateral', 'settle'].some((s) => tables[s])) return none;

  // With no entry for the tile host, Cesium limits it per server.
  const readKnob = (knob) =>
    knob === 'requestsByServer'
      ? (scheduler?.requestsByServer?.[TILE_HOST] ??
        scheduler?.maximumRequestsPerServer)
      : knob === 'maximumRequests'
        ? scheduler?.maximumRequests
        : tileset[knob];
  const writeKnob = (knob, value) => {
    if (knob === 'requestsByServer') {
      if (!scheduler) return;
      scheduler.requestsByServer ??= {};
      scheduler.requestsByServer[TILE_HOST] = value;
    } else if (knob === 'maximumRequests') {
      if (scheduler) scheduler.maximumRequests = value;
    } else tileset[knob] = value;
  };
  const knobs = [
    ...TILESET_KNOBS,
    ...(scheduler ? SCHEDULER_KNOBS : []),
  ].filter((knob) => readKnob(knob) !== undefined);

  /** Each knob the governor changed: {own, applied}. */
  const changed = new Map();
  let state = 'parked';
  let last = null;
  let down = 0;
  let side = 0;
  let detached = false;

  function own() {
    const values = {};
    for (const knob of knobs) {
      const entry = changed.get(knob);
      const current = readKnob(knob);
      // A value someone set since is that knob's own from then on.
      values[knob] = entry && current === entry.applied ? entry.own : current;
    }
    return values;
  }

  /** Brings the knobs to `state`'s values; true if any knob changed. */
  function enter(next) {
    const base = own();
    const wanted = knobsFor(next, base, tables);
    let any = false;
    for (const knob of knobs) {
      const current = readKnob(knob);
      const entry = changed.get(knob);
      if (entry && current !== entry.applied) changed.delete(knob);
      if (knob in wanted) {
        if (current !== wanted[knob]) {
          writeKnob(knob, wanted[knob]);
          any = true;
        }
        changed.set(knob, { own: base[knob], applied: wanted[knob] });
      } else if (changed.has(knob)) {
        writeKnob(knob, base[knob]);
        changed.delete(knob);
        any = true;
      }
    }
    state = next;
    return any;
  }

  const prePassesUpdate = tileset.prePassesUpdate;
  const governed = function (frameState) {
    if (!detached) {
      try {
        tick(frameState);
      } catch {
        // A camera mid-teardown: leave the knobs for the next tick.
      }
    }
    return prePassesUpdate.call(this, frameState);
  };
  tileset.prePassesUpdate = governed;

  function tick(frameState) {
    if (tileset.isDestroyed?.()) return detach();
    const camera = frameState?.camera;
    const position = camera?.positionWC;
    const direction = camera?.directionWC;
    if (!position || !direction) return;
    const t = now();
    const height = Math.max(
      Math.abs(camera.positionCartographic?.height ?? 1),
      1,
    );
    let moving = false;
    if (last) {
      const dt = Math.max((t - last.t) / 1000, 1e-3);
      const step = sub(position, last.position);
      const turn =
        1 -
        dot(
          [direction.x, direction.y, direction.z],
          [last.direction.x, last.direction.y, last.direction.z],
        );
      const speed = len(step) / dt;
      moving =
        speed > STILL_SPEED * height || turn > (STILL_TURN * STILL_TURN) / 2;
      // Up is away from the earth's centre.
      const r = len([position.x, position.y, position.z]) || 1;
      const up = [position.x / r, position.y / r, position.z / r];
      const vUp = dot(step, up) / dt;
      const vSide = Math.sqrt(Math.max(speed * speed - vUp * vUp, 0));
      const k = 1 - Math.exp(-dt / MOTION_TAU_S);
      if (moving) {
        down += k * (-vUp - down);
        side += k * (vSide - side);
      } else {
        down = 0;
        side = 0;
      }
    }
    last = {
      t,
      position: { x: position.x, y: position.y, z: position.z },
      direction: { x: direction.x, y: direction.y, z: direction.z },
    };
    const stats = tileset.statistics ?? {};
    const queue =
      (stats.numberOfPendingRequests ?? 0) +
      (stats.numberOfTilesProcessing ?? 0);
    const next = governorState({
      moving,
      down,
      side,
      loaded: tileset.tilesLoaded !== false,
      queue,
    });
    if (next === state) return;
    // A still camera may draw no frame: one is needed for the knobs to apply.
    if (enter(next) && (next === 'settle' || next === 'parked'))
      requestRender();
  }

  function detach() {
    if (detached) return;
    detached = true;
    if (!tileset.isDestroyed?.()) enter('parked');
    if (tileset.prePassesUpdate === governed)
      tileset.prePassesUpdate = prePassesUpdate;
  }

  return { detach, state: () => state };
}
