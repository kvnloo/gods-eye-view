/**
 * @module data/spatialSweep.worker
 * @description Transferable-ArrayBuffer WebWorker for H3/world-cell spatial
 * binning and detection sweep projection + culling.
 */
import {
  binHexCellsBatch,
  binWorldCellsBatch,
  runDetectionSweepBatch,
} from './spatialSweepKernel.js';

self.onmessage = (event) => {
  const msg = event?.data;
  if (!msg || typeof msg !== 'object') return;
  const { id, op } = msg;
  try {
    if (op === 'hex-bin') {
      const lonLat = new Float64Array(msg.lonLatBuffer, 0, msg.count * 2);
      const priorities = new Float64Array(msg.prioritiesBuffer, 0, msg.count);
      const { axial, winners, cellCount } = binHexCellsBatch(
        lonLat,
        priorities,
        msg.count,
        msg.resolution,
      );
      self.postMessage(
        {
          id,
          ok: true,
          op,
          count: msg.count,
          cellCount,
          axialBuffer: axial.buffer,
          winnersBuffer: winners.buffer,
          lonLatBuffer: lonLat.buffer,
          prioritiesBuffer: priorities.buffer,
        },
        [axial.buffer, winners.buffer, lonLat.buffer, priorities.buffer],
      );
      return;
    }
    if (op === 'world-bin') {
      const xyz = new Float64Array(msg.xyzBuffer, 0, msg.count * 3);
      const priorities = new Float64Array(msg.prioritiesBuffer, 0, msg.count);
      const { keys, winners, cellCount } = binWorldCellsBatch(
        xyz,
        priorities,
        msg.count,
        msg.level,
      );
      self.postMessage(
        {
          id,
          ok: true,
          op,
          count: msg.count,
          cellCount,
          keysBuffer: keys.buffer,
          winnersBuffer: winners.buffer,
          xyzBuffer: xyz.buffer,
          prioritiesBuffer: priorities.buffer,
        },
        [keys.buffer, winners.buffer, xyz.buffer, priorities.buffer],
      );
      return;
    }
    if (op === 'detection-sweep') {
      const xyz = new Float64Array(msg.xyzBuffer, 0, msg.count * 3);
      const priorities = new Float64Array(msg.prioritiesBuffer, 0, msg.count);
      const viewProj = new Float64Array(msg.viewProjBuffer, 0, 16);
      const eye = new Float64Array(msg.eyeBuffer, 0, 3);
      const viewport = new Float64Array(msg.viewportBuffer, 0, 2);
      const { screenXY, visibleIdx, visibleCount, projectedCount } =
        runDetectionSweepBatch(
          xyz,
          priorities,
          msg.count,
          viewProj,
          eye,
          viewport,
          msg.cellLevel,
          msg.budget,
        );
      self.postMessage(
        {
          id,
          ok: true,
          op,
          count: msg.count,
          visibleCount,
          projectedCount,
          screenXYBuffer: screenXY.buffer,
          visibleIdxBuffer: visibleIdx.buffer,
          xyzBuffer: xyz.buffer,
          prioritiesBuffer: priorities.buffer,
        },
        [screenXY.buffer, visibleIdx.buffer, xyz.buffer, priorities.buffer],
      );
    }
  } catch (error) {
    self.postMessage({
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
