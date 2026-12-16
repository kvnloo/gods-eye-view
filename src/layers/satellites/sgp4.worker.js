/**
 * @module layers/satellites/sgp4.worker
 * @description Transferable-ArrayBuffer WebWorker for batch SGP4 propagation.
 */
import { ORBIT_SAMPLE_STRIDE, propagateSgp4Batch } from './sgp4BatchKernel.js';

let _cachedSatrecs = [];

self.onmessage = (event) => {
  const msg = event?.data;
  if (!msg || typeof msg !== 'object') return;
  const { id, type } = msg;
  try {
    if (type === 'set-catalog') {
      _cachedSatrecs = Array.isArray(msg.satrecs) ? msg.satrecs : [];
      self.postMessage({ id, ok: true, count: _cachedSatrecs.length });
      return;
    }
    if (type === 'propagate') {
      const satrecs = Array.isArray(msg.satrecs) ? msg.satrecs : _cachedSatrecs;
      const needed = satrecs.length * ORBIT_SAMPLE_STRIDE;
      const out =
        msg.buffer instanceof ArrayBuffer &&
        msg.buffer.byteLength >= needed * Float64Array.BYTES_PER_ELEMENT
          ? new Float64Array(msg.buffer, 0, needed)
          : new Float64Array(needed);
      const { validCount } = propagateSgp4Batch(satrecs, msg.atMs, out);
      self.postMessage(
        {
          id,
          ok: true,
          atMs: msg.atMs,
          count: satrecs.length,
          validCount,
          buffer: out.buffer,
        },
        [out.buffer],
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
