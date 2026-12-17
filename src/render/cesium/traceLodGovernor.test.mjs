import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TILE_HOST,
  TRACE_LOD_TABLES,
  attachTraceLodGovernor,
  governorState,
  knobsFor,
} from './traceLodGovernor.js';

const R = 6_378_137;
const TABLES = Object.freeze({
  schema: 'gev-opt-tpu-trace-lod/1',
  run: 'test',
  sse: 16,
  descend: { maximumScreenSpaceError: 32, skipLevels: 2, maximumRequests: 48 },
  lateral: { cullRequestsWhileMovingMultiplier: 120, requestsByServer: 36 },
  settle: { loadSiblings: true },
});

/** A Cesium3DTileset stand-in with the shipped streaming values. */
function tileset() {
  const calls = [];
  return {
    calls,
    maximumScreenSpaceError: 16,
    skipLevelOfDetail: true,
    baseScreenSpaceError: 1024,
    skipScreenSpaceErrorFactor: 16,
    skipLevels: 1,
    immediatelyLoadDesiredLevelOfDetail: false,
    loadSiblings: false,
    cullRequestsWhileMoving: true,
    cullRequestsWhileMovingMultiplier: 60,
    progressiveResolutionHeightFraction: 0.5,
    foveatedScreenSpaceError: true,
    foveatedConeSize: 0.35,
    foveatedTimeDelay: 0.05,
    dynamicScreenSpaceError: true,
    dynamicScreenSpaceErrorDensity: 2e-4,
    dynamicScreenSpaceErrorFactor: 16,
    tilesLoaded: true,
    statistics: { numberOfPendingRequests: 0, numberOfTilesProcessing: 0 },
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
    prePassesUpdate(frameState) {
      calls.push(frameState.frameNumber);
    },
  };
}

/** A camera at `h` metres over (0, 0), looking `direction`. */
function frame(h, { east = 0, direction = { x: -1, y: 0, z: 0 } } = {}) {
  return {
    frameNumber: 0,
    camera: {
      positionWC: { x: R + h, y: east, z: 0 },
      directionWC: direction,
      positionCartographic: { height: h },
    },
  };
}

function rig(tables = TABLES) {
  const ts = tileset();
  const scheduler = {
    maximumRequests: 24,
    requestsByServer: { [TILE_HOST]: 18 },
  };
  let t = 0;
  let renders = 0;
  const gov = attachTraceLodGovernor(ts, {
    scheduler,
    tables,
    requestRender: () => renders++,
    now: () => t,
  });
  const tick = (f) => {
    t += 16;
    ts.prePassesUpdate(f);
  };
  return { ts, scheduler, gov, tick, renders: () => renders };
}

test('states: moving by direction of travel, still by what is loading', () => {
  const s = { moving: true, down: 10, side: 2, loaded: true, queue: 0 };
  assert.equal(governorState(s), 'descend');
  assert.equal(governorState({ ...s, down: 1 }), 'lateral');
  assert.equal(governorState({ ...s, down: -50 }), 'lateral');
  assert.equal(governorState({ ...s, moving: false, loaded: false }), 'settle');
  assert.equal(governorState({ ...s, moving: false, queue: 3 }), 'settle');
  assert.equal(governorState({ ...s, moving: false }), 'parked');
});

test('knobsFor scales the error by its own value and skips what is unchanged', () => {
  const own = {
    maximumScreenSpaceError: 8,
    skipLevels: 2,
    maximumRequests: 24,
  };
  assert.deepEqual(knobsFor('descend', own, TABLES), {
    maximumScreenSpaceError: 16,
    maximumRequests: 48,
  });
  assert.deepEqual(knobsFor('parked', own, TABLES), {});
});

test('a dive takes the descend table and parks back on the shipped values', () => {
  const { ts, scheduler, gov, tick, renders } = rig();
  tick(frame(1500));
  assert.equal(gov.state(), 'parked');
  tick(frame(1400));
  tick(frame(1300));
  assert.equal(gov.state(), 'descend');
  assert.equal(ts.maximumScreenSpaceError, 32);
  assert.equal(ts.skipLevels, 2);
  assert.equal(scheduler.maximumRequests, 48);
  // Stopped with tiles still loading: the settle table, at the shipped error.
  ts.tilesLoaded = false;
  ts.statistics.numberOfPendingRequests = 4;
  tick(frame(1300));
  assert.equal(gov.state(), 'settle');
  assert.equal(ts.maximumScreenSpaceError, 16);
  assert.equal(ts.skipLevels, 1);
  assert.equal(scheduler.maximumRequests, 24);
  assert.equal(ts.loadSiblings, true);
  assert.equal(renders(), 1);
  ts.tilesLoaded = true;
  ts.statistics.numberOfPendingRequests = 0;
  tick(frame(1300));
  assert.equal(gov.state(), 'parked');
  assert.equal(ts.loadSiblings, false);
  assert.equal(renders(), 2);
  // The wrapped update still runs every tick.
  assert.equal(ts.calls.length, 5);
});

test('an orbit or pan takes the lateral table', () => {
  const { ts, scheduler, gov, tick } = rig();
  tick(frame(250));
  tick(frame(250, { east: 20 }));
  tick(frame(250, { east: 40 }));
  assert.equal(gov.state(), 'lateral');
  assert.equal(ts.cullRequestsWhileMovingMultiplier, 120);
  assert.equal(scheduler.requestsByServer[TILE_HOST], 36);
  assert.equal(ts.maximumScreenSpaceError, 16);
  tick(frame(250, { east: 40 }));
  assert.equal(gov.state(), 'parked');
  assert.equal(ts.cullRequestsWhileMovingMultiplier, 60);
  assert.equal(scheduler.requestsByServer[TILE_HOST], 18);
});

test('a tile host with no entry is limited per server, and gets that back', () => {
  const ts = tileset();
  const scheduler = {
    maximumRequests: 50,
    maximumRequestsPerServer: 18,
    requestsByServer: {},
  };
  let t = 0;
  attachTraceLodGovernor(ts, { scheduler, tables: TABLES, now: () => t });
  const tick = (f) => {
    t += 16;
    ts.prePassesUpdate(f);
  };
  tick(frame(250));
  tick(frame(250, { east: 20 }));
  assert.equal(scheduler.requestsByServer[TILE_HOST], 36);
  tick(frame(250, { east: 20 }));
  assert.equal(scheduler.requestsByServer[TILE_HOST], 18);
});

test('turning in place counts as lateral motion', () => {
  const { gov, tick } = rig();
  tick(frame(250));
  tick(frame(250, { direction: { x: -0.99, y: 0.141, z: 0 } }));
  assert.equal(gov.state(), 'lateral');
});

test('a value set while moving is kept and becomes the knob’s own', () => {
  const { ts, gov, tick } = rig();
  tick(frame(1500));
  tick(frame(1200));
  assert.equal(ts.maximumScreenSpaceError, 32);
  // The quality setting lowers detail mid-flight.
  ts.maximumScreenSpaceError = 40;
  tick(frame(1200));
  assert.equal(gov.state(), 'parked');
  assert.equal(ts.maximumScreenSpaceError, 40);
  // The next dive scales from the new value.
  tick(frame(900));
  assert.equal(ts.maximumScreenSpaceError, 80);
});

test('detach hands back every knob and the original update', () => {
  const { ts, scheduler, gov, tick } = rig();
  const governed = ts.prePassesUpdate;
  tick(frame(1500));
  tick(frame(1000));
  assert.equal(ts.skipLevels, 2);
  gov.detach();
  assert.equal(ts.skipLevels, 1);
  assert.equal(ts.maximumScreenSpaceError, 16);
  assert.equal(scheduler.maximumRequests, 24);
  assert.notEqual(ts.prePassesUpdate, governed);
});

test('a destroyed tileset detaches on its next tick', () => {
  const { ts, gov, tick } = rig();
  tick(frame(1500));
  ts.destroyed = true;
  tick(frame(1000));
  assert.equal(gov.state(), 'parked');
});

test('stand-ins and empty tables are left alone', () => {
  const plain = {};
  assert.equal(attachTraceLodGovernor(plain).state(), 'parked');
  const ts = tileset();
  const update = ts.prePassesUpdate;
  attachTraceLodGovernor(ts, {
    tables: { ...TABLES, descend: null, lateral: null, settle: null },
  });
  assert.equal(ts.prePassesUpdate, update);
});

test('the generated tables only name knobs the governor knows', () => {
  assert.equal(TRACE_LOD_TABLES.schema, 'gev-opt-tpu-trace-lod/1');
  const known = new Set([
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
    'maximumRequests',
    'requestsByServer',
  ]);
  for (const state of ['descend', 'lateral', 'settle'])
    for (const knob of Object.keys(TRACE_LOD_TABLES[state]))
      assert.ok(known.has(knob), `${state}.${knob}`);
  assert.ok(!('maximumScreenSpaceError' in TRACE_LOD_TABLES.settle));
});
