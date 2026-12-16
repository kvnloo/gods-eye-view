import {
  gstime,
  propagate,
  eciToGeodetic,
  degreesLong,
  degreesLat,
} from 'satellite.js';
import { ORBIT_PATH_STEPS } from './policy.js';
import { fromDegrees } from '../../geo/ellipsoid.js';

/** Seconds for one orbit of a satellite record. */
export function orbitalPeriodSeconds(satrec) {
  const meanMotion = satrec.no * (1440 / (2 * Math.PI));
  return 86400 / Math.max(meanMotion, 0.1);
}

/**
 * Sample times of the orbit ring, in seconds from the reference time.
 * Local chord refinement uses `<= 0.25 s` steps over `±20 s` nested inside
 * `<= 2.5 s` steps over `±220 s`, so close-up rings stay dead-center through
 * the satellite. `centered` samples `[-period/2, +period/2]`; otherwise
 * `[0, period]`.
 * @param {number} periodSec
 * @param {boolean} centered
 * @returns {Float64Array}
 */
export function orbitPathOffsets(periodSec, centered) {
  const halfPeriodSec = periodSec / 2;
  const stepSec = periodSec / ORBIT_PATH_STEPS;
  const nearWindowSec = Math.min(220, halfPeriodSec * 0.4);
  const fineStepSec = Math.min(stepSec, 2.5);
  const ultraFineWindowSec = Math.min(20, nearWindowSec * 0.5);
  const ultraFineStepSec = Math.min(fineStepSec, 0.25);
  const offsets = [];
  if (centered) {
    for (let s = -halfPeriodSec; s < -nearWindowSec; s += stepSec)
      offsets.push(s);
    for (let s = -nearWindowSec; s < -ultraFineWindowSec; s += fineStepSec)
      offsets.push(s);
    for (
      let s = -ultraFineWindowSec;
      s < ultraFineWindowSec;
      s += ultraFineStepSec
    )
      offsets.push(s);
    for (let s = ultraFineWindowSec; s < nearWindowSec; s += fineStepSec)
      offsets.push(s);
    for (let s = nearWindowSec; s < halfPeriodSec; s += stepSec)
      offsets.push(s);
    offsets.push(halfPeriodSec);
  } else {
    for (let s = 0; s < nearWindowSec; s += fineStepSec) offsets.push(s);
    const midEnd = periodSec - nearWindowSec;
    for (let s = nearWindowSec; s < midEnd; s += stepSec) offsets.push(s);
    for (let s = midEnd; s < periodSec; s += fineStepSec) offsets.push(s);
    offsets.push(periodSec);
  }
  return Float64Array.from(offsets);
}

/**
 * SGP4 at each offset, as flat `[lonDeg, latDeg, heightM, ...]`. GMST is fixed
 * at the reference time so the ring closes (Earth rotation over one orbit
 * would otherwise shift the end point west of the start). Times SGP4 cannot
 * propagate are left out.
 * @param {object} satrec
 * @param {number} referenceMs
 * @param {Float64Array} offsets seconds from `referenceMs`
 * @returns {Float64Array}
 */
export function orbitPathGeodetic(satrec, referenceMs, offsets) {
  const out = new Float64Array(offsets.length * 3);
  const fixedGmst = gstime(new Date(referenceMs));
  let n = 0;
  for (const offsetSec of offsets) {
    try {
      const posVel = propagate(
        satrec,
        new Date(referenceMs + offsetSec * 1000),
      );
      if (!posVel.position || typeof posVel.position === 'boolean') continue;
      const geo = eciToGeodetic(posVel.position, fixedGmst);
      out[n++] = degreesLong(geo.longitude);
      out[n++] = degreesLat(geo.latitude);
      out[n++] = geo.height * 1000;
    } catch {
      continue;
    }
  }
  return out.slice(0, n);
}

/**
 * ECEF `{x, y, z}` positions, metres, of flat `[lonDeg, latDeg, heightM, ...]`.
 * @param {Float64Array} geodetic
 */
export function orbitPathPositions(geodetic) {
  const positions = [];
  for (let i = 0; i + 2 < geodetic.length; i += 3)
    positions.push(fromDegrees(geodetic[i], geodetic[i + 1], geodetic[i + 2]));
  return positions;
}
