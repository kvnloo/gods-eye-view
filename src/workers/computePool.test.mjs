import assert from 'node:assert/strict';
import test from 'node:test';
import { latLngToCell } from 'h3-js';
import { twoline2satrec } from 'satellite.js';
import { createComputePool } from './computePool.js';
import { h3KeyAt, kernels } from './kernels.js';
import {
  orbitPathGeodetic,
  orbitPathOffsets,
  orbitalPeriodSeconds,
} from '../layers/satellites/orbitPath.js';

const ISS_TLE = [
  '1 25544U 98067A   26338.50000000  .00016717  00000-0  10270-3 0  9993',
  '2 25544  51.6400 208.9163 0006317  69.9862  25.2906 15.50000000400000',
];

/** A Worker double that answers on a microtask, running the real kernels. */
function fakeWorker() {
  const worker = {
    terminated: false,
    transfers: [],
    postMessage({ id, kernel, payload }, transfer) {
      worker.transfers.push(transfer);
      queueMicrotask(() => {
        try {
          const { result } = kernels[kernel](payload);
          worker.onmessage?.({ data: { id, ok: true, result } });
        } catch (error) {
          worker.onmessage?.({ data: { id, ok: false, error: error.message } });
        }
      });
    },
    terminate() {
      worker.terminated = true;
    },
  };
  return worker;
}

test('h3Bin gives the same keys as latLngToCell, for index strings of any width', async () => {
  const points = [
    [37.7955, -122.3937],
    [-33.8688, 151.2093],
    [90, 0],
    [0, 179.999],
  ];
  const coords = Float64Array.from(points.flat());
  const pool = createComputePool({ createWorker: null });
  const cells = await pool.run('h3Bin', { coords, resolution: 4 });
  points.forEach(([lat, lon], i) =>
    assert.equal(h3KeyAt(cells, i), latLngToCell(lat, lon, 4)),
  );
});

test('h3Bin leaves a point without a position as the zero pair', async () => {
  const pool = createComputePool({ createWorker: null });
  const cells = await pool.run('h3Bin', {
    coords: Float64Array.from([NaN, 5, 10, 10]),
    resolution: 3,
  });
  assert.deepEqual([...cells.slice(0, 2)], [0, 0]);
  assert.equal(h3KeyAt(cells, 1), latLngToCell(10, 10, 3));
});

test('orbitPath matches the main-thread sampling for a centered ring', async () => {
  const satrec = twoline2satrec(...ISS_TLE);
  const referenceMs = Date.UTC(2026, 11, 4, 12);
  const pool = createComputePool({ createWorker: null });
  const viaKernel = await pool.run('orbitPath', {
    satrec,
    referenceMs,
    centered: true,
  });
  const direct = orbitPathGeodetic(
    satrec,
    referenceMs,
    orbitPathOffsets(orbitalPeriodSeconds(satrec), true),
  );
  assert.equal(viaKernel.length % 3, 0);
  assert.ok(viaKernel.length > 3 * 100);
  assert.deepEqual(viaKernel, direct);
});

test('the pool posts work to workers, transferring the buffers it is given', async () => {
  const made = [];
  const pool = createComputePool({
    size: 2,
    createWorker: () => {
      const worker = fakeWorker();
      made.push(worker);
      return worker;
    },
  });
  const coords = Float64Array.from([10, 10, 20, 20]);
  const cells = await pool.run('h3Bin', { coords, resolution: 2 }, [
    coords.buffer,
  ]);
  assert.equal(h3KeyAt(cells, 1), latLngToCell(20, 20, 2));
  assert.equal(made.length, 1);
  assert.deepEqual(made[0].transfers[0], [coords.buffer]);
  await Promise.all([
    pool.run('h3Bin', { coords: Float64Array.of(1, 1), resolution: 2 }),
    pool.run('h3Bin', { coords: Float64Array.of(2, 2), resolution: 2 }),
  ]);
  assert.equal(made.length, 2, 'grows to its size, no further');
  pool.close();
  assert.ok(made.every((w) => w.terminated));
});

test('a worker that errors fails its calls and is replaced', async () => {
  const made = [];
  const pool = createComputePool({
    size: 1,
    createWorker: () => {
      const worker = fakeWorker();
      made.push(worker);
      return worker;
    },
  });
  const first = pool.run('h3Bin', {
    coords: Float64Array.of(1, 1),
    resolution: 2,
  });
  made[0].onerror({ message: 'boom' });
  await assert.rejects(first, /boom/);
  assert.ok(made[0].terminated);
  await pool.run('h3Bin', { coords: Float64Array.of(1, 1), resolution: 2 });
  assert.equal(made.length, 2);
});

test('an unknown kernel rejects', async () => {
  const pool = createComputePool({ createWorker: null });
  await assert.rejects(pool.run('nope', {}), TypeError);
});
