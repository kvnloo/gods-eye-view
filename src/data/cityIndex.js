/**
 * The world cities pack's rows (`[name, lat, lon, population, country,
 * wikidata]`, largest first) indexed for lookups near a point, and the
 * lookups themselves: everything about the cities that needs no pack file.
 * `wikidataCities.js` loads the pack and answers with these.
 */

import { EARTH_RADIUS_KM, greatCircleKm } from '../geoDistance.js';

const CELL_DEG = 1;

// Letters that are not a base letter plus an accent, so NFD leaves them.
const PLAIN_LETTERS = {
  ł: 'l',
  ø: 'o',
  đ: 'd',
  ð: 'd',
  ı: 'i',
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
  þ: 'th',
};

/**
 * A name as the lookups compare it: lower case, without accents, so
 * "sao paulo" finds São Paulo, "zurich" Zürich, "lodz" Łódź and "tromso"
 * Tromsø.
 */
export const foldName = (name) =>
  String(name || '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLocaleLowerCase('en')
    .replace(/[łøđðıßæœþ]/g, (letter) => PLAIN_LETTERS[letter])
    .trim();
const rad = (deg) => (deg * Math.PI) / 180;

const cellKey = (lat, lon) =>
  `${Math.floor(lat / CELL_DEG)},${Math.floor(((((lon % 360) + 540) % 360) - 180) / CELL_DEG)}`;

/** Group rows by one-degree cell so a lookup reads only the cells near it. */
export function indexCities(rows) {
  const cells = new Map();
  for (const row of rows) {
    const key = cellKey(row[1], row[2]);
    const cell = cells.get(key);
    if (cell) cell.push(row);
    else cells.set(key, [row]);
  }
  return cells;
}

/** Rows visited between looks at the clock while a build is sliced. */
const SLICE_CHECK_EVERY = 128;
/** Longest a sliced build holds the page before it yields, in ms. */
export const INDEX_SLICE_MS = 4;

/** Hand the page back for a task (input, a frame) before the build goes on. */
export const yieldToPage = () =>
  new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Visit every item, yielding to the page whenever a slice has held it for
 * `sliceMs`: a pack of ~100k rows indexed in one go is a ~400 ms long task
 * that lands wherever the lazy pack read does, such as in the middle of a
 * drag. The visit order is the items' own, so a sliced build equals the
 * one-shot build.
 */
export async function eachSliced(
  items,
  visit,
  {
    sliceMs = INDEX_SLICE_MS,
    now = () => globalThis.performance.now(),
    yieldImpl = yieldToPage,
  } = {},
) {
  let sliceStart = now();
  for (let at = 0; at < items.length; at++) {
    visit(items[at]);
    if (
      at % SLICE_CHECK_EVERY === SLICE_CHECK_EVERY - 1 &&
      now() - sliceStart >= sliceMs
    ) {
      await yieldImpl();
      sliceStart = now();
    }
  }
}

/** `indexCities` in slices that yield to the page; the same cells. */
export async function indexCitiesSliced(rows, options) {
  const cells = new Map();
  await eachSliced(
    rows,
    (row) => {
      const key = cellKey(row[1], row[2]);
      const cell = cells.get(key);
      if (cell) cell.push(row);
      else cells.set(key, [row]);
    },
    options,
  );
  return cells;
}

export function toCity(row, km) {
  return {
    name: row[0],
    latitude: row[1],
    longitude: row[2],
    population: row[3],
    country: row[4] || null,
    wikidata: row[5],
    distanceKm: km,
  };
}

/**
 * Half the longitude a circle spans, in degrees: 180 when it reaches a pole,
 * where every meridian passes through it.
 */
export function lonHalfSpan(latitude, radiusKm) {
  const angle = radiusKm / EARTH_RADIUS_KM;
  const fromPole = Math.PI / 2 - Math.abs(rad(latitude));
  if (angle >= fromPole) return 180;
  return (Math.asin(Math.sin(angle) / Math.cos(rad(latitude))) * 180) / Math.PI;
}
export const latHalfSpan = (radiusKm) =>
  ((radiusKm / EARTH_RADIUS_KM) * 180) / Math.PI;

/** Rows within `radiusKm` of a point, each with its distance. */
export function citiesWithin(cells, latitude, longitude, radiusKm) {
  const latSpan = Math.ceil(latHalfSpan(radiusKm) / CELL_DEG);
  const lonSpan = Math.ceil(lonHalfSpan(latitude, radiusKm) / CELL_DEG);
  const found = [];
  const seen = new Set();
  for (let dLat = -latSpan; dLat <= latSpan; dLat++) {
    const lat = latitude + dLat * CELL_DEG;
    if (lat < -90 - CELL_DEG || lat > 90 + CELL_DEG) continue;
    for (
      let dLon = -Math.min(lonSpan, 180);
      dLon <= Math.min(lonSpan, 180);
      dLon++
    ) {
      const key = cellKey(lat, longitude + dLon * CELL_DEG);
      if (seen.has(key)) continue;
      seen.add(key);
      for (const row of cells.get(key) || []) {
        const km = greatCircleKm(
          { lat: latitude, lon: longitude },
          { lat: row[1], lon: row[2] },
        );
        if (km <= radiusKm) found.push(toCity(row, km));
      }
    }
  }
  return found;
}

/**
 * The city a point is in or nearest to, using an already loaded index.
 * The largest within `nearKm` wins, otherwise the nearest within `radiusKm`.
 */
export function nearestCityIn(
  cells,
  latitude,
  longitude,
  { radiusKm = 60, nearKm = 12, country = null } = {},
) {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  let nearest = null;
  let largestNear = null;
  for (const city of citiesWithin(cells, latitude, longitude, radiusKm)) {
    if (country && city.country !== country) continue;
    if (!nearest || city.distanceKm < nearest.distanceKm) nearest = city;
    if (
      city.distanceKm <= nearKm &&
      (!largestNear || city.population > largestNear.population)
    )
      largestNear = city;
  }
  return largestNear ?? nearest;
}

/**
 * A country's name in the page language, from its ISO code; `fallback` when
 * Intl has no name for it.
 */
export function countryName(
  code,
  language = globalThis.document?.documentElement?.lang || 'en',
  fallback = code,
) {
  if (!code) return null;
  try {
    const name = new Intl.DisplayNames([language], { type: 'region' }).of(code);
    return name && name !== code ? name : fallback;
  } catch {
    return fallback;
  }
}
