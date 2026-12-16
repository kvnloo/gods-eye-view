/**
 * @module layers/traffic/trafficInterp.worker
 * @description Transferable-ArrayBuffer WebWorker for batch OSRM/traffic interpolation.
 */
import {
  TRAFFIC_GEOM_STRIDE,
  TRAFFIC_META_STRIDE,
  TRAFFIC_OUT_STRIDE,
  interpolateTrafficBatch,
} from './trafficInterpKernel.js';

self.onmessage = (event) => {
  const msg = event?.data;
  if (!msg || typeof msg !== 'object') return;
  const { id, geomBuffer, metaBuffer, outBuffer, count, nowMs } = msg;
  try {
    const geom = new Float64Array(geomBuffer, 0, count * TRAFFIC_GEOM_STRIDE);
    const meta = new Float64Array(metaBuffer, 0, count * TRAFFIC_META_STRIDE);
    const needed = count * TRAFFIC_OUT_STRIDE;
    const out =
      outBuffer instanceof ArrayBuffer &&
      outBuffer.byteLength >= needed * Float64Array.BYTES_PER_ELEMENT
        ? new Float64Array(outBuffer, 0, needed)
        : new Float64Array(needed);
    interpolateTrafficBatch(geom, meta, count, nowMs, out);
    self.postMessage(
      {
        id,
        ok: true,
        count,
        nowMs,
        outBuffer: out.buffer,
        geomBuffer: geom.buffer,
        metaBuffer: meta.buffer,
      },
      [out.buffer, geom.buffer, meta.buffer],
    );
  } catch (error) {
    self.postMessage({
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
