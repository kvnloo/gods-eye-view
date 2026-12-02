import test from 'node:test';
import assert from 'node:assert/strict';
import { createPypsaLayers } from './pypsaLayers.js';
import {
  loadingLegend,
  replayFeatures,
  validateIndex,
} from '../data/pypsaReplay.js';

function sample() {
  const index = {
    schema: 1,
    snapshots: [['t1', 'a'.repeat(64) + '.json']],
    cases: ['base', 'thermal'],
    buses: [
      ['a', 8, 50],
      ['b', 9, 51],
      ['c', 9, 51],
    ],
    lines: [['AB', 0, 1, 120]],
    generators: [['G', 1, 'wind']],
    loads: [['L', 2, '']],
    storage: [['S', 1, 'battery']],
  };
  const dispatch = {
    flowMW: [-95],
    limitMW: [100],
    addedMVA: [0],
    generators: [110],
    loads: [104],
    storage: [-6],
    socMWh: [20],
  };
  const frame = {
    time: 't1',
    cases: {
      base: dispatch,
      thermal: { ...dispatch, limitMW: [125], addedMVA: [30] },
    },
  };
  return { index, frame };
}
const kinds = ['lines', 'buses', 'generators', 'loads', 'storage'];

test('registration is opt-in, local only, lazy, and scoped to the selected network', () => {
  const layers = (search, env = {}) =>
    createPypsaLayers({
      services: { overlayHost: {} },
      search,
      env,
      fetchImpl: () => assert.fail('eager fetch'),
    });
  assert.deepEqual(layers(''), []);
  assert.deepEqual(layers('?pypsaLayers=1&pypsaGrid=../other'), []);
  assert.deepEqual(
    layers('?pypsaLayers=1&pypsaGrid=de').map((l) => l.id),
    kinds.map((k) => 'pypsa-' + k),
  );
  for (const modules of [
    layers('?pypsaLayers=1'),
    layers('?pypsaGrid=custom', { VITE_GEV_PYPSA_LAYERS: '1' }),
  ]) {
    assert.deepEqual(
      modules.map((l) => l.id),
      ['pypsa-lines', 'pypsa-buses'],
    );
    assert.deepEqual(modules[0].getAnalystRecords(), []);
  }
});

test('bus0 to bus1 order, signed MW and scenario-specific effective limits survive projection', () => {
  const { index, frame } = sample();
  validateIndex(index, kinds);
  const { lines, buses, generators, loads, storage } = replayFeatures(
    index,
    frame,
    0,
    'base',
  );
  assert.deepEqual(lines[0].geometry.coordinates, [
    [8, 50],
    [9, 51],
  ]);
  assert.equal(lines[0].properties.flowMW, -95);
  assert.equal(lines[0].properties.loadingPct, 95);
  assert.equal(lines[0].properties.stroke, loadingLegend[2].color);
  assert.equal(buses[1].properties.maxLoadingPct, 95);
  assert.equal(buses[2].properties.maxLoadingPct, null);
  assert.deepEqual(
    generators[0].geometry.coordinates,
    loads[0].geometry.coordinates,
  );
  assert.equal(generators[0].properties.bus, 'b');
  assert.equal(loads[0].properties.bus, 'c');
  assert.equal(storage[0].properties.powerMW, -6);
  assert.equal(storage[0].properties.socMWh, 20);
  const p = replayFeatures(index, frame, 0, 'thermal').lines[0].properties;
  assert.equal(p.loadingPct, 76);
  assert.equal(p.addedMVA, 30);
  assert.equal(p.stroke, loadingLegend[0].color);
});

test('invalid topology, frame paths and mismatched dispatch fail closed', () => {
  for (const mutate of [
    (i) => (i.lines[0][1] = 3),
    (i) => (i.buses[0][2] = 91),
    (i) => (i.buses[2][0] = 'a'),
    (i) => (i.snapshots[0][1] = '../another.json'),
  ]) {
    const { index } = sample();
    mutate(index);
    assert.throws(() => validateIndex(index, kinds), /Invalid PyPSA/);
  }
  for (const mutate of [
    (f) => (f.time = 't2'),
    (f) => (f.cases.base.flowMW = []),
    (f) => (f.cases.base.limitMW = [0]),
    (f) => (f.cases.base.socMWh = [NaN]),
    (f) => delete f.cases.base,
  ]) {
    const { index, frame } = sample();
    mutate(frame);
    assert.throws(
      () => replayFeatures(index, frame, 0, 'base'),
      /Invalid PyPSA/,
    );
  }
});
