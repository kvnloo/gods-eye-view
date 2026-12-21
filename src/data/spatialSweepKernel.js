/**
 * @module data/spatialSweepKernel
 * @description Zero-allocation typed-array kernels for:
 *  1) Globe-aligned world-cell binning (bit-exact with `worldHierarchy.js`),
 *  2) H3-resolution hexagonal axial-grid cell binning (res 0..12, zero deps),
 *  3) Detection sweep horizon/frustum culling, cell arbitration, and top-K
 *     priority selection for transferable-ArrayBuffer WebWorker offload.
 */
import { worldCellKey } from './worldHierarchy.js';

const EARTH_RADIUS_M = 6_371_008;
const DEG2RAD = Math.PI / 180;
const SQRT3 = Math.sqrt(3);

/** H3 mean hex edge lengths in km for resolutions 0..12. */
export const H3_EDGE_KM = Object.freeze([
  1107.712591, 418.6760055, 158.2446558, 59.81085794, 22.6063794, 8.544408276,
  3.229482772, 1.220629759, 0.461354684, 0.174375668, 0.065907807, 0.024910561,
  0.009415526,
]);

/**
 * Compute flat-top axial hex coordinates `(q, r)` at H3 resolution `0..12`
 * using equirectangular projection around local latitude and exact cube
 * coordinate rounding. Zero allocations; writes `[q, r]` into `out` at `offset`.
 * @param {number} lonDeg
 * @param {number} latDeg
 * @param {number} resolution
 * @param {Int32Array} out
 * @param {number} offset
 */
export function lonLatToHexAxial(lonDeg, latDeg, resolution, out, offset) {
  const res =
    resolution < 0
      ? 0
      : resolution >= H3_EDGE_KM.length
        ? H3_EDGE_KM.length - 1
        : resolution | 0;
  const edgeKm = H3_EDGE_KM[res];
  const latRad = latDeg * DEG2RAD;
  const cosLat = Math.max(0.05, Math.cos(latRad));
  const xKm = lonDeg * 111.32 * cosLat;
  const yKm = latDeg * 110.574;
  const qf = ((2 / 3) * xKm) / edgeKm;
  const rf = ((-1 / 3) * xKm + (SQRT3 / 3) * yKm) / edgeKm;
  const sf = -qf - rf;
  let rq = Math.round(qf);
  let rr = Math.round(rf);
  const rs = Math.round(sf);
  const dq = Math.abs(rq - qf);
  const dr = Math.abs(rr - rf);
  const ds = Math.abs(rs - sf);
  if (dq > dr && dq > ds) rq = -rr - rs;
  else if (dr > ds) rr = -rq - rs;
  out[offset] = rq;
  out[offset + 1] = rr;
}

/**
 * Bin `count` entities `(lon, lat)` into H3-scale hexagonal cells and select
 * the highest-priority winner per cell.
 * @param {Float64Array} lonLatF64 Packed `[lon0, lat0, lon1, lat1, ...]`.
 * @param {Float64Array} prioritiesF64 Higher value wins.
 * @param {number} count
 * @param {number} resolution H3 resolution 0..12.
 * @param {Int32Array} [outAxial] Length `>= count * 2` (`[q, r]` pairs).
 * @param {Uint8Array} [outWinners] Length `>= count` (1 = cell winner, 0 = binned).
 * @returns {{ axial: Int32Array, winners: Uint8Array, cellCount: number }}
 */
export function binHexCellsBatch(
  lonLatF64,
  prioritiesF64,
  count,
  resolution,
  outAxial = new Int32Array(count * 2),
  outWinners = new Uint8Array(count),
) {
  outWinners.fill(0, 0, count);
  const bestByCell = new Map();
  for (let i = 0; i < count; i++) {
    lonLatToHexAxial(
      lonLatF64[i * 2],
      lonLatF64[i * 2 + 1],
      resolution,
      outAxial,
      i * 2,
    );
    const q = outAxial[i * 2];
    const r = outAxial[i * 2 + 1];
    const key = (q + 16_777_216) * 33_554_432 + (r + 16_777_216);
    const prev = bestByCell.get(key);
    if (prev === undefined || prioritiesF64[i] > prioritiesF64[prev]) {
      bestByCell.set(key, i);
    }
  }
  for (const winnerIdx of bestByCell.values()) {
    outWinners[winnerIdx] = 1;
  }
  return { axial: outAxial, winners: outWinners, cellCount: bestByCell.size };
}

/**
 * Bin `count` ECEF entities into globe-aligned cube-sphere world cells
 * (matching `worldHierarchy.js`) and flag per-cell priority winners.
 * @param {Float64Array} xyzF64 Packed `[x0, y0, z0, ...]`.
 * @param {Float64Array} prioritiesF64 Higher value wins.
 * @param {number} count
 * @param {number} level World-hierarchy level 0..14.
 * @param {Uint32Array} [outKeys]
 * @param {Uint8Array} [outWinners]
 * @returns {{ keys: Uint32Array, winners: Uint8Array, cellCount: number }}
 */
export function binWorldCellsBatch(
  xyzF64,
  prioritiesF64,
  count,
  level,
  outKeys = new Uint32Array(count),
  outWinners = new Uint8Array(count),
) {
  outWinners.fill(0, 0, count);
  const bestByCell = new Map();
  for (let i = 0; i < count; i++) {
    const b = i * 3;
    const key = worldCellKey(xyzF64[b], xyzF64[b + 1], xyzF64[b + 2], level);
    outKeys[i] = key;
    const prev = bestByCell.get(key);
    if (prev === undefined || prioritiesF64[i] > prioritiesF64[prev]) {
      bestByCell.set(key, i);
    }
  }
  for (const winnerIdx of bestByCell.values()) {
    outWinners[winnerIdx] = 1;
  }
  return { keys: outKeys, winners: outWinners, cellCount: bestByCell.size };
}

/**
 * Project ECEF entities through a 4x4 column-major view-projection matrix,
 * horizon- and frustum-cull, arbitrate per world cell at `cellLevel`, and
 * select up to `budget` top-priority visible entities into transferable arrays.
 * @param {Float64Array} xyzF64 `[x, y, z]` * count
 * @param {Float64Array} prioritiesF64 `[p]` * count
 * @param {number} count
 * @param {Float64Array} viewProj16 4x4 column-major clip matrix
 * @param {Float64Array} eye3 Camera ECEF `[ex, ey, ez]`
 * @param {Float64Array} viewport2 `[cssWidth, cssHeight]`
 * @param {number} cellLevel World hierarchy level 0..14
 * @param {number} budget Maximum winners to emit
 * @param {Float32Array} [outScreenXY] Length `>= count * 2`
 * @param {Int32Array} [outVisibleIdx] Length `>= budget`
 * @returns {{ screenXY: Float32Array, visibleIdx: Int32Array, visibleCount: number, projectedCount: number }}
 */
export function runDetectionSweepBatch(
  xyzF64,
  prioritiesF64,
  count,
  viewProj16,
  eye3,
  viewport2,
  cellLevel,
  budget,
  outScreenXY = new Float32Array(count * 2),
  outVisibleIdx = new Int32Array(Math.max(0, budget)),
) {
  const vw = viewport2[0];
  const vh = viewport2[1];
  const ex = eye3[0];
  const ey = eye3[1];
  const ez = eye3[2];
  const eyeSq = ex * ex + ey * ey + ez * ez;
  const horizonSq = Math.max(0, eyeSq - EARTH_RADIUS_M * EARTH_RADIUS_M);

  const m0 = viewProj16[0];
  const m1 = viewProj16[1];
  const m2 = viewProj16[2];
  const m3 = viewProj16[3];
  const m4 = viewProj16[4];
  const m5 = viewProj16[5];
  const m6 = viewProj16[6];
  const m7 = viewProj16[7];
  const m8 = viewProj16[8];
  const m9 = viewProj16[9];
  const m10 = viewProj16[10];
  const m11 = viewProj16[11];
  const m12 = viewProj16[12];
  const m13 = viewProj16[13];
  const m14 = viewProj16[14];
  const m15 = viewProj16[15];

  const bestByCell = new Map();
  let projectedCount = 0;

  for (let i = 0; i < count; i++) {
    const b = i * 3;
    const x = xyzF64[b];
    const y = xyzF64[b + 1];
    const z = xyzF64[b + 2];

    const dx = x - ex;
    const dy = y - ey;
    const dz = z - ez;
    const distSq = dx * dx + dy * dy + dz * dz;
    const ptSq = x * x + y * y + z * z;
    if (
      horizonSq > 0 &&
      distSq > horizonSq + Math.max(0, ptSq - EARTH_RADIUS_M * EARTH_RADIUS_M)
    ) {
      continue;
    }

    const cw = m3 * x + m7 * y + m11 * z + m15;
    if (!(cw > 1e-6)) continue;
    const invW = 1 / cw;
    const ndcX = (m0 * x + m4 * y + m8 * z + m12) * invW;
    const ndcY = (m1 * x + m5 * y + m9 * z + m13) * invW;
    const ndcZ = (m2 * x + m6 * y + m10 * z + m14) * invW;
    if (
      ndcX < -1.05 ||
      ndcX > 1.05 ||
      ndcY < -1.05 ||
      ndcY > 1.05 ||
      ndcZ < -1 ||
      ndcZ > 1
    ) {
      continue;
    }

    outScreenXY[i * 2] = (ndcX * 0.5 + 0.5) * vw;
    outScreenXY[i * 2 + 1] = (0.5 - ndcY * 0.5) * vh;
    projectedCount++;

    const key = worldCellKey(x, y, z, cellLevel);
    const prev = bestByCell.get(key);
    if (prev === undefined || prioritiesF64[i] > prioritiesF64[prev]) {
      bestByCell.set(key, i);
    }
  }

  const winners = [...bestByCell.values()];
  winners.sort((a, b) => prioritiesF64[b] - prioritiesF64[a] || a - b);
  const visibleCount = Math.min(winners.length, outVisibleIdx.length);
  for (let i = 0; i < visibleCount; i++) {
    outVisibleIdx[i] = winners[i];
  }
  return {
    screenXY: outScreenXY,
    visibleIdx: outVisibleIdx,
    visibleCount,
    projectedCount,
  };
}
