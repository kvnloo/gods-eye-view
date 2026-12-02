import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import {
  createKardashevLayers,
  createEngineFrames,
  engineState,
} from './kardashevLayers.js';

const file = new URL('../../public/kardashev/replay.json', import.meta.url);
const pack = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
const local = { skip: !pack && 'requires locally exported research pack' };
const palette = {
  high: 'red',
  mid: 'yellow',
  low: 'blue',
  repair: 'pink',
  bus: 'cyan',
  win: 'green',
  loss: 'rose',
  tie: 'gray',
};
test('Kardashev is opt in and does not hook normal or existing twin sessions', () => {
  for (const search of [
    '',
    '?plain=1',
    '?twinLayers=1',
    '?pypsa=de',
    '?kardashev=0',
  ])
    assert.deepEqual(createKardashevLayers({ search }), []);
});
test('invalid URL states reset to the first frame of the selected series', () => {
  const data = { plans: [{ frames: [{}] }, { frames: [{}, {}] }], world: [{}] };
  assert.deepEqual(
    engineState(data, { view: 'unknown', plan: -1, frame: NaN }),
    { view: 'grid', plan: 0, frame: 0 },
  );
  assert.equal(
    engineState(data, { view: 'world', plan: 1, frame: 1 }).frame,
    0,
  );
  assert.equal(engineState(data, { view: 'grid', plan: 1, frame: 1 }).frame, 1);
});
test(
  'both dispatch arms keep IDs, endpoints, units and DC limits for every hour',
  local,
  () => {
    const render = createEngineFrames(pack, palette);
    let ids;
    for (const [plan, p] of pack.plans.entries()) {
      assert.equal(p.frames.length, 48);
      const counts = {};
      for (const [frame, f] of p.frames.entries()) {
        const features = render({ view: 'grid', plan, frame });
        ids ??= features.map((r) => r.id);
        assert.deepEqual(
          features.map((r) => r.id),
          ids,
        );
        assert.equal(new Set(ids).size, 166);
        const lines = features.filter((r) => r.geometry.type === 'LineString');
        assert.equal(lines.length, 95);
        for (const [i, l] of lines.entries()) {
          assert.equal(l.properties.utc, f.time);
          assert.equal(l.properties.plan, p.name);
          assert.deepEqual(
            l.geometry.coordinates[0],
            pack.grid.xy[pack.grid.bus.indexOf(pack.grid.from_bus[i])],
          );
          assert.deepEqual(
            l.geometry.coordinates.at(-1),
            pack.grid.xy[pack.grid.bus.indexOf(pack.grid.to_bus[i])],
          );
          const ratio = Math.abs(f.flow[i]) / p.limit[i];
          assert.ok(Math.abs(l.properties.loading_pct - 100 * ratio) < 0.00051);
          assert.equal(
            l.properties.stroke,
            ratio >= 0.98
              ? palette.high
              : ratio >= 0.5
                ? palette.mid
                : palette.low,
          );
        }
        counts[f.ac] = (counts[f.ac] ?? 0) + 1;
        const cuts = features.filter(
          (r) => r.properties['marker-color'] === palette.repair,
        );
        assert.equal(
          cuts.length,
          plan === 0 && [35, 36, 37].includes(frame) ? 1 : 0,
        );
        if (cuts.length) assert.equal(cuts[0].id, 'bus-162');
      }
      assert.deepEqual(counts, p.counts);
    }
  },
);
test(
  'the two follow-up controls stay separate from the map and reconcile to source totals',
  local,
  () => {
    const { checks, hours, savedTonnes, extraLossMWh, servedMWh } =
      pack.control;
    const frames = pack.plans[0].frames;
    assert.equal(checks.fixed, frames.filter((f) => f.ac === 'passed').length);
    assert.equal(checks.bounded, frames.filter((f) => f.boundedPass).length);
    assert.equal(
      checks.repaired,
      checks.bounded + frames.filter((f) => f.repair).length,
    );
    assert.ok(
      Math.abs(
        checks.cutMWh - frames.reduce((s, f) => s + (f.repair?.cutMW ?? 0), 0),
      ) < 1e-4,
    );
    assert.equal(hours.length, 48);
    for (const [k, v] of Object.entries({ savedTonnes, extraLossMWh }))
      assert.ok(Math.abs(hours.reduce((s, h) => s + h[k], 0) - v) < 0.001);
    assert.ok(
      Math.abs(frames.reduce((s, f) => s + f.demand, 0) - servedMWh) < 0.001,
    );
    assert.ok(pack.evidence.some((e) => e.title.includes('withheld')));
  },
);
test(
  'holdout counts countries once per year, with peak risk independent of mean gain',
  local,
  () => {
    const render = createEngineFrames(pack, palette);
    let worse = 0;
    assert.equal(pack.world.length, 15);
    for (const [frame, w] of pack.world.entries()) {
      const points = render({ view: 'world', frame });
      assert.equal(new Set(points.map((f) => f.id)).size, 40);
      assert.equal(points.length, 40);
      assert.equal(Number(w.label), 2004 + frame);
      assert.equal(
        points.filter((f) => f.properties['marker-color'] === palette.win)
          .length,
        w.positive,
      );
      worse += points.filter(
        (f) => f.properties.higher_peak_backup === 'yes',
      ).length;
    }
    assert.equal(worse, 260);
  },
);
