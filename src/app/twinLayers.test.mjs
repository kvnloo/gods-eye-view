import assert from 'node:assert/strict';
import test from 'node:test';
import { createTwinLayers, loadFrame } from './twinLayers.js';
import { createPypsaLayers, weatherAt } from './pypsaLayers.js';
const options = (search) => ({
  search,
  services: { overlayHost: {} },
  fetchImpl: () => assert.fail('eager fetch'),
});
test('no local overlays by default; opting in does not enable unrelated sources', () => {
  assert.deepEqual(createTwinLayers(options('')), []);
  const auto = [];
  const layers = createTwinLayers(
    options(
      '?twinLayers=1&twinShow=demand,signals,water&twinExtras=__proto__,traffic',
    ),
  );
  for (const layer of layers)
    layer.attachReplayControls(
      () => {},
      (id) => auto.push(id),
    );
  assert.deepEqual(auto.sort(), ['twin-demand', 'twin-signals', 'twin-water']);
  assert.equal(layers.length, 12);
  assert(!layers.some((l) => l.id === 'twin-opendc'));
  assert(layers.every((l) => !l.getAnalystRecords().length));
});
test('weather available only on opted-in DE and EUR packs', () => {
  for (const grid of ['eur', 'de', 'custom']) {
    const layers = createPypsaLayers(
      options(`?twinLayers=1&pypsaLayers=1&pypsaGrid=${grid}`),
    );
    assert.equal(
      layers.some((l) => l.id === 'pypsa-weather'),
      grid !== 'custom',
    );
  }
});
test('weather must match both the grid and clock; missing is not calm', () => {
  const index = { inputSha256: 'one' };
  const cache = { ...index, frames: { t: [[11, 52, 0, 0, 0]] } };
  assert.equal(weatherAt(cache, index, 't')[0].properties.wind_100m_m_s, 0);
  assert.throws(() => weatherAt(cache, index, 'gap'));
  assert.throws(() => weatherAt(cache, { inputSha256: 'two' }, 't'));
  cache.frames.t[0][2] = null;
  assert.throws(() => weatherAt(cache, index, 't'));
});
test('facility demand changes by hour, not annual means or separate peaks', () => {
  const pack = {
    features: [
      { id: 'a', properties: { name: 'A' } },
      { id: 'b', properties: { name: 'B' } },
    ],
    samples: [
      ['hour1', 15, 10],
      ['hour2', 2, 20],
      ['bad', 4],
    ],
  };
  assert.match(loadFrame(pack, 0).info, /25.00 kW/);
  assert.equal(loadFrame(pack, 1).features[1].properties.facility_kw, 20);
  assert.equal(pack.features[1].properties.facility_kw, undefined);
  assert.throws(() => loadFrame(pack, 2));
});
