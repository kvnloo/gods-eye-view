import test from 'node:test';
import assert from 'node:assert/strict';
import { twoline2satrec } from 'satellite.js';
import { sampleOrbit } from './motion.js';
import {
  ORBIT_SAMPLE_STRIDE,
  propagateSgp4Batch,
  unpackOrbitSample,
} from './sgp4BatchKernel.js';
import { createSgp4WorkerClient } from './sgp4WorkerClient.js';

const ISS_SATREC = twoline2satrec(
  '1 25544U 98067A   24001.50000000  .00016717  00000-0  10270-3 0  9004',
  '2 25544  51.6416 247.4627 0006703 130.5360 325.0288 15.49814310 12345',
);
const HST_SATREC = twoline2satrec(
  '1 20580U 90037B   24001.50000000  .00001250  00000-0  67000-4 0  9992',
  '2 20580  28.4700 288.8102 0002613 321.7208 133.2117 15.09299130 12345',
);

test('propagateSgp4Batch matches sampleOrbit bit-for-bit across valid and null satrecs', () => {
  const atMs = Date.UTC(2024, 0, 1, 13, 0, 0);
  const satrecs = [ISS_SATREC, null, HST_SATREC];
  const { out, validCount } = propagateSgp4Batch(satrecs, atMs);
  assert.equal(validCount, 2);
  assert.equal(out.length, 3 * ORBIT_SAMPLE_STRIDE);

  const expectedIss = sampleOrbit(ISS_SATREC, atMs);
  const unpackedIss = unpackOrbitSample(out, 0);
  assert.ok(unpackedIss);
  assert.deepEqual([...unpackedIss], [...expectedIss]);
  assert.equal(unpackOrbitSample(out, 1), null);

  const expectedHst = sampleOrbit(HST_SATREC, atMs);
  const unpackedHst = unpackOrbitSample(out, 2);
  assert.deepEqual([...unpackedHst], [...expectedHst]);
});

test('createSgp4WorkerClient falls back synchronously when Worker is absent', async () => {
  const client = createSgp4WorkerClient({ createWorker: () => null });
  const atMs = Date.UTC(2024, 0, 1, 14, 0, 0);
  const res = await client.propagate([ISS_SATREC, HST_SATREC], atMs);
  assert.equal(res.transferred, false);
  assert.equal(res.superseded, false);
  assert.equal(res.validCount, 2);
  assert.deepEqual(
    [...unpackOrbitSample(res.samples, 0)],
    [...sampleOrbit(ISS_SATREC, atMs)],
  );
  client.dispose();
});

test('createSgp4WorkerClient transfers ArrayBuffer zero-copy and supersedes stale epochs', async () => {
  const transfers = [];
  const queue = [];
  const fakeWorker = {
    onmessage: null,
    onerror: null,
    terminated: false,
    postMessage(msg, transferList) {
      transfers.push(transferList);
      queue.push(msg);
    },
    terminate() {
      this.terminated = true;
    },
  };
  const client = createSgp4WorkerClient({ createWorker: () => fakeWorker });
  const t1 = Date.UTC(2024, 0, 1, 12, 0, 0);
  const t2 = Date.UTC(2024, 0, 1, 12, 5, 0);
  const p1 = client.propagate([ISS_SATREC], t1);
  const p2 = client.propagate([ISS_SATREC], t2);
  assert.equal(transfers.length, 2);
  assert.ok(transfers[0][0] instanceof ArrayBuffer);

  for (const req of queue) {
    const out = new Float64Array(req.buffer, 0, ORBIT_SAMPLE_STRIDE);
    const { validCount } = propagateSgp4Batch(req.satrecs, req.atMs, out);
    fakeWorker.onmessage({
      data: {
        id: req.id,
        ok: true,
        atMs: req.atMs,
        count: req.satrecs.length,
        validCount,
        buffer: out.buffer,
      },
    });
  }
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.superseded, true);
  assert.equal(r1.samples, null);
  assert.equal(r2.superseded, false);
  assert.equal(r2.transferred, true);
  assert.deepEqual(
    [...unpackOrbitSample(r2.samples, 0)],
    [...sampleOrbit(ISS_SATREC, t2)],
  );
  client.recycle(r2.samples);
  client.dispose();
  assert.equal(fakeWorker.terminated, true);
});
