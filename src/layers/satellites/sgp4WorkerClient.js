/**
 * @module layers/satellites/sgp4WorkerClient
 * @description Client for batch SGP4 orbital propagation over a transferable
 * ArrayBuffer WebWorker, with automatic synchronous fallback when `Worker` is
 * unavailable (Node unit tests / SSR).
 */
import {
  ORBIT_SAMPLE_STRIDE,
  propagateSgp4Batch,
  unpackOrbitSample,
} from './sgp4BatchKernel.js';

export { ORBIT_SAMPLE_STRIDE, unpackOrbitSample };

function defaultCreateWorker() {
  if (typeof Worker !== 'function') return null;
  try {
    return new Worker(new URL('./sgp4.worker.js', import.meta.url), {
      type: 'module',
    });
  } catch {
    return null;
  }
}

/**
 * Create a transferable-ArrayBuffer SGP4 propagation worker client.
 * @param {{ createWorker?: () => Worker | null }} [options]
 */
export function createSgp4WorkerClient({
  createWorker = defaultCreateWorker,
} = {}) {
  let worker = null;
  let workerAttempted = false;
  let disposed = false;
  let nextId = 1;
  let latestId = 0;
  let recycledBuffer = null;
  const pending = new Map();

  function ensureWorker() {
    if (disposed || workerAttempted) return worker;
    workerAttempted = true;
    worker = createWorker();
    if (worker) {
      worker.onmessage = (event) => {
        const msg = event?.data;
        if (!msg) return;
        const entry = pending.get(msg.id);
        if (!entry) {
          if (msg.buffer instanceof ArrayBuffer) recycledBuffer = msg.buffer;
          return;
        }
        pending.delete(msg.id);
        if (!msg.ok) {
          entry.reject(new Error(msg.error || 'SGP4 worker failed'));
          return;
        }
        if (msg.id < latestId) {
          if (msg.buffer instanceof ArrayBuffer) recycledBuffer = msg.buffer;
          entry.resolve({
            superseded: true,
            atMs: msg.atMs,
            count: msg.count,
            validCount: msg.validCount,
            samples: null,
            transferred: true,
          });
          return;
        }
        const samples =
          msg.buffer instanceof ArrayBuffer
            ? new Float64Array(msg.buffer, 0, msg.count * ORBIT_SAMPLE_STRIDE)
            : new Float64Array(0);
        entry.resolve({
          superseded: false,
          atMs: msg.atMs,
          count: msg.count,
          validCount: msg.validCount,
          samples,
          transferred: true,
        });
      };
      worker.onerror = (err) => {
        const error = new Error(err?.message || 'SGP4 worker error');
        for (const entry of pending.values()) entry.reject(error);
        pending.clear();
      };
    }
    return worker;
  }

  /** Return a previously received Float64Array buffer to the ping-pong pool. */
  function recycle(samples) {
    if (
      samples?.buffer instanceof ArrayBuffer &&
      samples.buffer.byteLength > 0
    ) {
      recycledBuffer = samples.buffer;
    }
  }

  /** Propagate `satrecs` at `atMs`, offloading to the worker when available. */
  function propagate(satrecs, atMs) {
    if (disposed)
      return Promise.reject(new Error('SGP4 worker client disposed'));
    const id = nextId++;
    latestId = id;
    const w = ensureWorker();
    if (!w) {
      const { out, validCount } = propagateSgp4Batch(satrecs, atMs);
      return Promise.resolve({
        superseded: false,
        atMs,
        count: satrecs.length,
        validCount,
        samples: out,
        transferred: false,
      });
    }
    const neededBytes =
      satrecs.length * ORBIT_SAMPLE_STRIDE * Float64Array.BYTES_PER_ELEMENT;
    let buffer = recycledBuffer;
    recycledBuffer = null;
    if (!buffer || buffer.byteLength < neededBytes) {
      buffer = new ArrayBuffer(neededBytes);
    }
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      w.postMessage({ id, type: 'propagate', satrecs, atMs, buffer }, [buffer]);
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const entry of pending.values()) {
      entry.reject(new Error('SGP4 worker client disposed'));
    }
    pending.clear();
    recycledBuffer = null;
    if (worker) {
      worker.terminate?.();
      worker = null;
    }
  }

  return { propagate, recycle, dispose };
}
