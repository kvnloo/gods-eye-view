/**
 * @module workers/kernels
 * @description Pure compute kernels that run off the main thread. Each takes
 * one payload and returns `{ result, transfer }`: `transfer` lists the
 * ArrayBuffers of `result` to hand over instead of copy. Inputs are typed
 * arrays or ArrayBuffers the caller transfers in, so no kernel needs the DOM.
 */
import { latLngToCell } from 'h3-js';
import {
  orbitPathGeodetic,
  orbitPathOffsets,
  orbitalPeriodSeconds,
} from '../layers/satellites/orbitPath.js';
import { decodeDrivableFlowTile } from '../layers/traffic/flowTileSegments.js';

const HEX_LOW_DIGITS = 8;

/**
 * H3 cell of every point. `coords` is flat `[lat, lon, ...]` degrees; the
 * result is `[hi, lo, ...]` uint32 pairs, one per point, the index's high and
 * low 32 bits (`NaN` points give `0, 0`). `h3KeyAt` turns a pair back into
 * the index string.
 */
function h3Bin({ coords, resolution }) {
  const count = Math.floor(coords.length / 2);
  const cells = new Uint32Array(count * 2);
  for (let i = 0; i < count; i += 1) {
    const lat = coords[i * 2];
    const lon = coords[i * 2 + 1];
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const hex = latLngToCell(lat, lon, resolution);
    cells[i * 2] = parseInt(hex.slice(0, -HEX_LOW_DIGITS) || '0', 16);
    cells[i * 2 + 1] = parseInt(hex.slice(-HEX_LOW_DIGITS), 16);
  }
  return { result: cells, transfer: [cells.buffer] };
}

/** The H3 index string of pair `i` of an `h3Bin` result. */
export function h3KeyAt(cells, i) {
  const lo = cells[i * 2 + 1].toString(16).padStart(HEX_LOW_DIGITS, '0');
  return cells[i * 2].toString(16) + lo;
}

/** The ring of one SGP4 orbit as flat `[lonDeg, latDeg, heightM, ...]`. */
function orbitPath({ satrec, referenceMs, centered }) {
  const offsets = orbitPathOffsets(orbitalPeriodSeconds(satrec), centered);
  const geodetic = orbitPathGeodetic(satrec, referenceMs, offsets);
  return { result: geodetic, transfer: [geodetic.buffer] };
}

/** A TomTom flow tile's drivable segments, clipped to the tile. */
function flowTile({ bytes, z, x, y }) {
  return { result: decodeDrivableFlowTile(new Uint8Array(bytes), z, x, y) };
}

export const kernels = Object.freeze({ h3Bin, orbitPath, flowTile });
