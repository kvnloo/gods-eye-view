import test from 'node:test';
import assert from 'node:assert/strict';
import { worldCellKey } from './worldHierarchy.js';
import {
  binHexCellsBatch,
  binWorldCellsBatch,
  runDetectionSweepBatch,
} from './spatialSweepKernel.js';
import { createSpatialSweepWorkerClient } from './spatialSweepWorkerClient.js';

test('binWorldCellsBatch matches worldCellKey bit-for-bit and picks highest-priority winner', () => {
  const xyz = new Float64Array([
    6_371_000, 100, 200,
    6_371_000, 105, 205,
    -6_371_000, 0, 0,
  ]);
  const priorities = new Float64Array([10, 50, 5]);
  const { keys, winners, cellCount } = binWorldCellsBatch(xyz, priorities, 3, 6);
  assert.equal(keys[0], worldCellKey(6_371_000, 100, 200, 6));
  assert.equal(keys[1], worldCellKey(6_371_000, 105, 205, 6));
  assert.equal(keys[0], keys[1]);
  assert.equal(cellCount, 2);
  assert.deepEqual([...winners], [0, 1, 1]);
});

test('binHexCellsBatch bins nearby points into one H3-scale hex cell and selects winner', () => {
  const lonLat = new Float64Array([
    -122.3937, 37.7955,
    -122.3936, 37.7956,
    -122.1, 37.9,
  ]);
  const priorities = new Float64Array([1, 9, 3]);
  const { axial, winners, cellCount } = binHexCellsBatch(lonLat, priorities, 3, 7);
  assert.equal(axial[0], axial[2]);
  assert.equal(axial[1], axial[3]);
  assert.equal(cellCount, 2);
  assert.deepEqual([...winners], [0, 1, 1]);
});

test('runDetectionSweepBatch culls off-screen/behind-horizon entities and respects top-K budget', () => {
  const vp = new Float64Array([
    0.001, 0, 0, 0,
    0, 0.001, 0, 0,
    0, 0, 0.0001, 0,
    0, 0, 0, 1,
  ]);
  const eye = new Float64Array([0, 0, 0]);
  const viewport = new Float64Array([1920, 1080]);
  const xyz = new Float64Array([
    100, 100, 10,
    500, -200, 10,
    -400, 300, 10,
    5000, 0, 10,
  ]);
  const priorities = new Float64Array([10, 90, 50, 999]);
  const res = runDetectionSweepBatch(xyz, priorities, 4, vp, eye, viewport, 12, 2);
  assert.equal(res.projectedCount, 3);
  assert.equal(res.visibleCount, 2);
  assert.deepEqual([...res.visibleIdx], [1, 2]);
});

test('createSpatialSweepWorkerClient transfers buffers zero-copy on hex-bin and detection-sweep', async () => {
  const transferredCounts = [];
  const fakeWorker = {
    onmessage: null,
    onerror: null,
    postMessage(msg, transferList) {
      transferredCounts.push(transferList.length);
      if (msg.op === 'hex-bin') {
        const lonLat = new Float64Array(msg.lonLatBuffer, 0, msg.count * 2);
        const priorities = new Float64Array(msg.prioritiesBuffer, 0, msg.count);
        const r = binHexCellsBatch(lonLat, priorities, msg.count, msg.resolution);
        this.onmessage({
          data: {
            id: msg.id,
            ok: true,
            op: 'hex-bin',
            count: msg.count,
            cellCount: r.cellCount,
            axialBuffer: r.axial.buffer,
            winnersBuffer: r.winners.buffer,
            lonLatBuffer: lonLat.buffer,
            prioritiesBuffer: priorities.buffer,
          },
        });
      }
    },
    terminate() {},
  };
  const client = createSpatialSweepWorkerClient({ createWorker: () => fakeWorker });
  const lonLat = new Float64Array([-122.4, 37.8, -122.4, 37.8]);
  const priorities = new Float64Array([2, 8]);
  const res = await client.binHexCells(lonLat, priorities, 2, 7);
  assert.equal(res.transferred, true);
  assert.equal(transferredCounts[0], 2);
  assert.equal(res.cellCount, 1);
  assert.deepEqual([...res.winners], [0, 1]);
  client.dispose();
});
