/**
 * @module layers/traffic/trafficWorkerClient
 * @description Client for transferable-ArrayBuffer OSRM/traffic interpolation
 * offload with synchronous fallback when `Worker` is absent.
 */
import {
  TRAFFIC_GEOM_STRIDE,
  TRAFFIC_META_STRIDE,
  TRAFFIC_OUT_STRIDE,
  interpolateTrafficBatch,
} from './trafficInterpKernel.js';

export { TRAFFIC_GEOM_STRIDE, TRAFFIC_META_STRIDE, TRAFFIC_OUT_STRIDE };

function defaultCreateWorker() {
  if (typeof Worker !== 'function') return null;
  try {
    return new Worker(new URL('./trafficInterp.worker.js', import.meta.url), {
      type: 'module',
    });
  } catch {
    return null;
  }
}

export function createTrafficWorkerClient({
  createWorker = defaultCreateWorker,
} = {}) {
  let worker = null;
  let workerAttempted = false;
  let disposed = false;
  let nextId = 1;
  let recycledOut = null;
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
        if (!entry) return;
        pending.delete(msg.id);
        if (!msg.ok) {
          entry.reject(new Error(msg.error || 'Traffic worker failed'));
          return;
        }
        entry.resolve({
          count: msg.count,
          nowMs: msg.nowMs,
          positions: new Float64Array(
            msg.outBuffer,
            0,
            msg.count * TRAFFIC_OUT_STRIDE,
          ),
          geom: new Float64Array(
            msg.geomBuffer,
            0,
            msg.count * TRAFFIC_GEOM_STRIDE,
          ),
          meta: new Float64Array(
            msg.metaBuffer,
            0,
            msg.count * TRAFFIC_META_STRIDE,
          ),
          transferred: true,
        });
      };
      worker.onerror = (err) => {
        const error = new Error(err?.message || 'Traffic worker error');
        for (const entry of pending.values()) entry.reject(error);
        pending.clear();
      };
    }
    return worker;
  }

  function recycle(positions) {
    if (
      positions?.buffer instanceof ArrayBuffer &&
      positions.buffer.byteLength > 0
    ) {
      recycledOut = positions.buffer;
    }
  }

  function interpolate(geomF64, metaF64, count, nowMs) {
    if (disposed)
      return Promise.reject(new Error('Traffic worker client disposed'));
    const w = ensureWorker();
    if (!w) {
      const positions = interpolateTrafficBatch(geomF64, metaF64, count, nowMs);
      return Promise.resolve({
        count,
        nowMs,
        positions,
        geom: geomF64,
        meta: metaF64,
        transferred: false,
      });
    }
    const id = nextId++;
    const neededBytes =
      count * TRAFFIC_OUT_STRIDE * Float64Array.BYTES_PER_ELEMENT;
    let outBuffer = recycledOut;
    recycledOut = null;
    if (!outBuffer || outBuffer.byteLength < neededBytes) {
      outBuffer = new ArrayBuffer(neededBytes);
    }
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      w.postMessage(
        {
          id,
          geomBuffer: geomF64.buffer,
          metaBuffer: metaF64.buffer,
          outBuffer,
          count,
          nowMs,
        },
        [geomF64.buffer, metaF64.buffer, outBuffer],
      );
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const entry of pending.values()) {
      entry.reject(new Error('Traffic worker client disposed'));
    }
    pending.clear();
    recycledOut = null;
    if (worker) {
      worker.terminate?.();
      worker = null;
    }
  }

  return { interpolate, recycle, dispose };
}
