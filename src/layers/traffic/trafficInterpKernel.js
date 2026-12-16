/**
 * @module layers/traffic/trafficInterpKernel
 * @description Flat Float64Array batch interpolation kernel for OSRM/OSM
 * road-segment vehicles with lateral lane offset. Designed for zero-copy
 * Transferable ArrayBuffer WebWorker offload or main-thread fallback.
 */

/** Per-vehicle geometry floats: [ax, ay, az, bx, by, bz, rax, ray, raz, rbx, rby, rbz]. */
export const TRAFFIC_GEOM_STRIDE = 12;
/** Per-vehicle timing/lane floats: [segStartMs, segDurationMs, segStartT, segEndT, lateralOffset]. */
export const TRAFFIC_META_STRIDE = 5;
/** Per-vehicle output floats: [x, y, z, t]. */
export const TRAFFIC_OUT_STRIDE = 4;

/**
 * Interpolate `count` traffic vehicles at `nowMs` into `outF64`.
 * Matches `syncDotPosition` + `offsetSegmentPoint` in `animation.js`.
 * @param {Float64Array} geomF64
 * @param {Float64Array} metaF64
 * @param {number} count
 * @param {number} nowMs
 * @param {Float64Array} [outF64]
 * @returns {Float64Array}
 */
export function interpolateTrafficBatch(
  geomF64,
  metaF64,
  count,
  nowMs,
  outF64 = new Float64Array(count * TRAFFIC_OUT_STRIDE),
) {
  for (let i = 0; i < count; i++) {
    const m = i * TRAFFIC_META_STRIDE;
    const g = i * TRAFFIC_GEOM_STRIDE;
    const o = i * TRAFFIC_OUT_STRIDE;
    const startMs = metaF64[m];
    const durMs = metaF64[m + 1];
    const startT = metaF64[m + 2];
    const endT = metaF64[m + 3];
    const off = metaF64[m + 4];

    let frac = 0;
    if (durMs > 0) {
      frac = (nowMs - startMs) / durMs;
      if (frac < 0) frac = 0;
      else if (frac > 1) frac = 1;
    }
    const t = startT + (endT - startT) * frac;

    let ax = geomF64[g];
    let ay = geomF64[g + 1];
    let az = geomF64[g + 2];
    let bx = geomF64[g + 3];
    let by = geomF64[g + 4];
    let bz = geomF64[g + 5];
    if (off !== 0) {
      ax += geomF64[g + 6] * off;
      ay += geomF64[g + 7] * off;
      az += geomF64[g + 8] * off;
      bx += geomF64[g + 9] * off;
      by += geomF64[g + 10] * off;
      bz += geomF64[g + 11] * off;
    }
    outF64[o] = ax + (bx - ax) * t;
    outF64[o + 1] = ay + (by - ay) * t;
    outF64[o + 2] = az + (bz - az) * t;
    outF64[o + 3] = t;
  }
  return outF64;
}
