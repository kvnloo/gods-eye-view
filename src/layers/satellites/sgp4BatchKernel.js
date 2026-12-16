/**
 * @module layers/satellites/sgp4BatchKernel
 * @description Flat Float64Array SGP4 orbital propagation kernel suitable for
 * zero-copy Transferable ArrayBuffer WebWorker execution or main-thread
 * fallback. Produces bit-exact `sampleOrbit` records (motion.js).
 */
import { sampleOrbit } from './motion.js';

/** Floats per satellite in the packed output buffer: [valid, atMs, rx..rz, vx..vz, ax..az, jx..jz]. */
export const ORBIT_SAMPLE_STRIDE = 14;

const _scratch = new Float64Array(13);

/**
 * Propagate an array of SGP4 `satrec` objects at `atMs` into a flat
 * transferable `Float64Array` of length `>= satrecs.length * ORBIT_SAMPLE_STRIDE`.
 * @param {Array<object>} satrecs
 * @param {number} atMs
 * @param {Float64Array} [out]
 * @returns {{ out: Float64Array, validCount: number }}
 */
export function propagateSgp4Batch(
  satrecs,
  atMs,
  out = new Float64Array(satrecs.length * ORBIT_SAMPLE_STRIDE),
) {
  const count = satrecs.length;
  let validCount = 0;
  for (let i = 0; i < count; i++) {
    const base = i * ORBIT_SAMPLE_STRIDE;
    const sample = satrecs[i] ? sampleOrbit(satrecs[i], atMs, _scratch) : null;
    if (!sample) {
      out[base] = 0;
      continue;
    }
    out[base] = 1;
    out[base + 1] = sample[0];
    out[base + 2] = sample[1];
    out[base + 3] = sample[2];
    out[base + 4] = sample[3];
    out[base + 5] = sample[4];
    out[base + 6] = sample[5];
    out[base + 7] = sample[6];
    out[base + 8] = sample[7];
    out[base + 9] = sample[8];
    out[base + 10] = sample[9];
    out[base + 11] = sample[10];
    out[base + 12] = sample[11];
    out[base + 13] = sample[12];
    validCount++;
  }
  return { out, validCount };
}

/**
 * Unpack one satellite sample from a packed `propagateSgp4Batch` buffer into a
 * 13-float `sampleOrbit` Float64Array without allocating.
 * @param {Float64Array} packed
 * @param {number} index
 * @param {Float64Array} [target]
 * @returns {Float64Array|null}
 */
export function unpackOrbitSample(
  packed,
  index,
  target = new Float64Array(13),
) {
  const base = index * ORBIT_SAMPLE_STRIDE;
  if (base + ORBIT_SAMPLE_STRIDE > packed.length || packed[base] !== 1) {
    return null;
  }
  for (let j = 0; j < 13; j++) {
    target[j] = packed[base + 1 + j];
  }
  return target;
}
