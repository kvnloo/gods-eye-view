/**
 * @module data/spatialSweepWorkerClient
 * @description Client for transferable-ArrayBuffer H3/world-cell binning and
 * detection sweep WebWorker offload with automatic synchronous fallback.
 */
import {
  binHexCellsBatch,
  binWorldCellsBatch,
  runDetectionSweepBatch,
} from './spatialSweepKernel.js';

function defaultCreateWorker() {
  if (typeof Worker !== 'function') return null;
  try {
    return new Worker(new URL('./spatialSweep.worker.js', import.meta.url), {
      type: 'module',
    });
  } catch {
    return null;
  }
}

export function createSpatialSweepWorkerClient({
  createWorker = defaultCreateWorker,
} = {}) {
  let worker = null;
  let workerAttempted = false;
  let disposed = false;
  let nextId = 1;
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
          entry.reject(new Error(msg.error || 'Spatial sweep worker failed'));
          return;
        }
        entry.resolve(msg);
      };
      worker.onerror = (err) => {
        const error = new Error(err?.message || 'Spatial sweep worker error');
        for (const entry of pending.values()) entry.reject(error);
        pending.clear();
      };
    }
    return worker;
  }

  function binHexCells(lonLatF64, prioritiesF64, count, resolution) {
    if (disposed)
      return Promise.reject(new Error('Spatial sweep worker disposed'));
    const w = ensureWorker();
    if (!w) {
      const res = binHexCellsBatch(lonLatF64, prioritiesF64, count, resolution);
      return Promise.resolve({ ...res, transferred: false });
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, {
        resolve: (msg) =>
          resolve({
            axial: new Int32Array(msg.axialBuffer, 0, count * 2),
            winners: new Uint8Array(msg.winnersBuffer, 0, count),
            cellCount: msg.cellCount,
            lonLat: new Float64Array(msg.lonLatBuffer, 0, count * 2),
            priorities: new Float64Array(msg.prioritiesBuffer, 0, count),
            transferred: true,
          }),
        reject,
      });
      w.postMessage(
        {
          id,
          op: 'hex-bin',
          count,
          resolution,
          lonLatBuffer: lonLatF64.buffer,
          prioritiesBuffer: prioritiesF64.buffer,
        },
        [lonLatF64.buffer, prioritiesF64.buffer],
      );
    });
  }

  function binWorldCells(xyzF64, prioritiesF64, count, level) {
    if (disposed)
      return Promise.reject(new Error('Spatial sweep worker disposed'));
    const w = ensureWorker();
    if (!w) {
      const res = binWorldCellsBatch(xyzF64, prioritiesF64, count, level);
      return Promise.resolve({ ...res, transferred: false });
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, {
        resolve: (msg) =>
          resolve({
            keys: new Uint32Array(msg.keysBuffer, 0, count),
            winners: new Uint8Array(msg.winnersBuffer, 0, count),
            cellCount: msg.cellCount,
            xyz: new Float64Array(msg.xyzBuffer, 0, count * 3),
            priorities: new Float64Array(msg.prioritiesBuffer, 0, count),
            transferred: true,
          }),
        reject,
      });
      w.postMessage(
        {
          id,
          op: 'world-bin',
          count,
          level,
          xyzBuffer: xyzF64.buffer,
          prioritiesBuffer: prioritiesF64.buffer,
        },
        [xyzF64.buffer, prioritiesF64.buffer],
      );
    });
  }

  function detectionSweep(
    xyzF64,
    prioritiesF64,
    count,
    viewProj16,
    eye3,
    viewport2,
    cellLevel,
    budget,
  ) {
    if (disposed)
      return Promise.reject(new Error('Spatial sweep worker disposed'));
    const w = ensureWorker();
    if (!w) {
      const res = runDetectionSweepBatch(
        xyzF64,
        prioritiesF64,
        count,
        viewProj16,
        eye3,
        viewport2,
        cellLevel,
        budget,
      );
      return Promise.resolve({ ...res, transferred: false });
    }
    const id = nextId++;
    const vpCopy = new Float64Array(viewProj16);
    const eyeCopy = new Float64Array(eye3);
    const viewCopy = new Float64Array(viewport2);
    return new Promise((resolve, reject) => {
      pending.set(id, {
        resolve: (msg) =>
          resolve({
            screenXY: new Float32Array(msg.screenXYBuffer, 0, count * 2),
            visibleIdx: new Int32Array(
              msg.visibleIdxBuffer,
              0,
              msg.visibleCount,
            ),
            visibleCount: msg.visibleCount,
            projectedCount: msg.projectedCount,
            xyz: new Float64Array(msg.xyzBuffer, 0, count * 3),
            priorities: new Float64Array(msg.prioritiesBuffer, 0, count),
            transferred: true,
          }),
        reject,
      });
      w.postMessage(
        {
          id,
          op: 'detection-sweep',
          count,
          cellLevel,
          budget,
          xyzBuffer: xyzF64.buffer,
          prioritiesBuffer: prioritiesF64.buffer,
          viewProjBuffer: vpCopy.buffer,
          eyeBuffer: eyeCopy.buffer,
          viewportBuffer: viewCopy.buffer,
        },
        [
          xyzF64.buffer,
          prioritiesF64.buffer,
          vpCopy.buffer,
          eyeCopy.buffer,
          viewCopy.buffer,
        ],
      );
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const entry of pending.values()) {
      entry.reject(new Error('Spatial sweep worker disposed'));
    }
    pending.clear();
    if (worker) {
      worker.terminate?.();
      worker = null;
    }
  }

  return { binHexCells, binWorldCells, detectionSweep, dispose };
}
