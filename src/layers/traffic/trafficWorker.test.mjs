import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TRAFFIC_GEOM_STRIDE,
  TRAFFIC_META_STRIDE,
  TRAFFIC_OUT_STRIDE,
  interpolateTrafficBatch,
} from './trafficInterpKernel.js';
import { createTrafficWorkerClient } from './trafficWorkerClient.js';

test('interpolateTrafficBatch computes lateral lane offset and clamps t to [0, 1]', () => {
  const count = 2;
  const geom = new Float64Array(count * TRAFFIC_GEOM_STRIDE);
  const meta = new Float64Array(count * TRAFFIC_META_STRIDE);
  geom.set([0, 0, 0, 100, 0, 0, 0, 1, 0, 0, 1, 0], 0);
  meta.set([1000, 2000, 0, 1, 2.5], 0);
  geom.set([10, 20, 30, 110, 20, 30, 0, 0, 0, 0, 0, 0], TRAFFIC_GEOM_STRIDE);
  meta.set([1000, 500, 0.2, 0.8, 0], TRAFFIC_META_STRIDE);

  const out = interpolateTrafficBatch(geom, meta, count, 2000);
  assert.equal(out.length, count * TRAFFIC_OUT_STRIDE);
  assert.equal(out[0], 50);
  assert.equal(out[1], 2.5);
  assert.equal(out[2], 0);
  assert.equal(out[3], 0.5);
  assert.equal(out[4], 90);
  assert.equal(out[7], 0.8);
});

test('createTrafficWorkerClient transfers geom/meta/out ArrayBuffers zero-copy', async () => {
  const seenTransfers = [];
  const fakeWorker = {
    onmessage: null,
    onerror: null,
    postMessage(msg, transferList) {
      seenTransfers.push(transferList);
      const geom = new Float64Array(msg.geomBuffer);
      const meta = new Float64Array(msg.metaBuffer);
      const out = new Float64Array(msg.outBuffer);
      interpolateTrafficBatch(geom, meta, msg.count, msg.nowMs, out);
      this.onmessage({
        data: {
          id: msg.id,
          ok: true,
          count: msg.count,
          nowMs: msg.nowMs,
          outBuffer: out.buffer,
          geomBuffer: geom.buffer,
          metaBuffer: meta.buffer,
        },
      });
    },
    terminate() {},
  };
  const client = createTrafficWorkerClient({ createWorker: () => fakeWorker });
  const geom = new Float64Array(TRAFFIC_GEOM_STRIDE);
  geom.set([0, 0, 0, 200, 0, 0, 0, 0, 0, 0, 0, 0]);
  const meta = new Float64Array([0, 1000, 0, 1, 0]);
  const res = await client.interpolate(geom, meta, 1, 250);
  assert.equal(res.transferred, true);
  assert.equal(seenTransfers[0].length, 3);
  assert.equal(res.positions[0], 50);
  assert.equal(res.positions[3], 0.25);
  client.recycle(res.positions);
  client.dispose();
});
