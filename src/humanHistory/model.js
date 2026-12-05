/**
 * Human history atlas: the pure time model behind the year slider.
 *
 * Years are historical: negative is BCE, positive is CE, and year 0 does not
 * exist. Every function here is DOM- and Cesium-free so tests can pin it.
 */

/** Border snapshots published by aourednik/historical-basemaps (GPL-3.0). */
export const BASEMAP_REPO = 'aourednik/historical-basemaps';
export const BASEMAP_SHA = '2bc211ee968eef5706857a171e68c199ae47c80f';
export const SNAPSHOT_YEARS = Object.freeze(
  [
    -123000, -10000, -8000, -5000, -4000, -3000, -2000, -1500, -1000, -700,
    -500, -400, -323, -300, -200, -100, -1, 100, 200, 300, 400, 500, 600, 700,
    800, 900, 1000, 1100, 1200, 1279, 1300, 1400, 1492, 1500, 1530, 1600, 1650,
    1700, 1715, 1783, 1800, 1815, 1871, 1872, 1873, 1878, 1879, 1880, 1900,
    1914, 1920, 1930, 1938, 1945, 1960, 1994, 2000, 2010, 2012,
  ].sort((a, b) => a - b),
);
export const MIN_YEAR = SNAPSHOT_YEARS[0];
export const MAX_YEAR = SNAPSHOT_YEARS.at(-1);

/** The snapshot that describes `year`: the latest one at or before it. */
export function snapshotFor(year) {
  let chosen = SNAPSHOT_YEARS[0];
  for (const candidate of SNAPSHOT_YEARS) {
    if (candidate > year) break;
    chosen = candidate;
  }
  return chosen;
}

export function snapshotUrl(snapshotYear) {
  const name = snapshotYear < 0 ? `bc${-snapshotYear}` : String(snapshotYear);
  return `https://cdn.jsdelivr.net/gh/${BASEMAP_REPO}@${BASEMAP_SHA}/geojson/world_${name}.geojson`;
}

export function formatYear(year) {
  const whole = Math.round(year);
  if (whole < 0) return `${(-whole).toLocaleString('en-US')} BCE`;
  return `${Math.max(1, whole)} CE`;
}

/**
 * The slider is piecewise linear in these anchors so 120,000 years of
 * prehistory take a fifth of the track and the last 2,000 years take half.
 */
export const SLIDER_STEPS = 1000;
const ANCHORS = Object.freeze([
  [0, MIN_YEAR],
  [200, -10000],
  [350, -3000],
  [500, -1],
  [750, 1500],
  [SLIDER_STEPS, MAX_YEAR],
]);

export function sliderToYear(position) {
  const p = Math.min(SLIDER_STEPS, Math.max(0, position));
  for (let i = 1; i < ANCHORS.length; i += 1) {
    const [p1, y1] = ANCHORS[i];
    if (p <= p1) {
      const [p0, y0] = ANCHORS[i - 1];
      const year = Math.round(y0 + ((p - p0) / (p1 - p0)) * (y1 - y0));
      return year === 0 ? -1 : year;
    }
  }
  return MAX_YEAR;
}

export function yearToSlider(year) {
  const y = Math.min(MAX_YEAR, Math.max(MIN_YEAR, year));
  for (let i = 1; i < ANCHORS.length; i += 1) {
    const [p1, y1] = ANCHORS[i];
    if (y <= y1) {
      const [p0, y0] = ANCHORS[i - 1];
      return p0 + ((y - y0) / (y1 - y0)) * (p1 - p0);
    }
  }
  return SLIDER_STEPS;
}

/**
 * How far back an event stays lit. Older eras are sparse and coarsely dated,
 * so the window widens with distance from the present.
 */
export function eventWindow(year) {
  if (year < -1000) return 500;
  if (year < 1000) return 100;
  if (year < 1800) return 30;
  return 10;
}

/** Events visible at `year`, with 1 at their start and fading toward 0. */
export function eventsAt(events, year) {
  const span = eventWindow(year);
  const visible = [];
  for (const event of events) {
    const end = event.end ?? event.year;
    if (event.year > year) continue;
    const since = year - end;
    if (since > span) continue;
    visible.push({ event, strength: since <= 0 ? 1 : 1 - since / span });
  }
  return visible;
}

/**
 * A migration route drawn up to `year`: the share of its path travelled,
 * or null when it has not started. Finished routes stay drawn so the map
 * accumulates where people went.
 */
export function routeProgress(route, year) {
  if (year < route.start) return null;
  if (year >= route.end) return 1;
  return (year - route.start) / (route.end - route.start);
}

/** Stable hue for a polity name so one civilization keeps its color across snapshots. */
export function hueFor(name) {
  let hash = 2166136261;
  for (const char of String(name)) {
    hash ^= char.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return ((hash >>> 0) % 360) / 360;
}

/**
 * The polity a basemap feature belongs to. Colonies and vassals carry their
 * ruler in SUBJECTO, so an empire reads as one color.
 */
export function polityOf(properties) {
  const name = String(properties?.NAME ?? '').trim();
  const ruler = String(properties?.SUBJECTO ?? '').trim();
  return ruler || name || null;
}

/** HSL (each 0..1) as the render contract's [r, g, b, a]. */
export function hsla(h, s, l, a) {
  const k = (n) => (n + h * 12) % 12;
  const f = (n) =>
    l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return [f(0), f(8), f(4), a];
}

/**
 * The outer ring of each border shape as a closed line, a shade darker than
 * its fill. Large ground fills fade out up close; the edge keeps the border
 * readable at every zoom.
 */
export function outlinesOf(shapes) {
  return shapes.map((shape) => {
    const [red, green, blue] = shape.fill;
    return {
      id: shape.id,
      path: shape.geometry.rings[0],
      color: [red * 0.7, green * 0.7, blue * 0.7, 0.9],
      meta: shape.meta,
    };
  });
}

/**
 * A basemap FeatureCollection as render-contract shape items: one per
 * polygon, filled by polity, carrying what a click card shows in `meta`.
 */
export function bordersFromGeoJson(collection, snapshotYear) {
  const shapes = [];
  for (const [index, feature] of (collection?.features ?? []).entries()) {
    const polity = polityOf(feature.properties);
    const geometry = feature.geometry;
    if (!polity || !geometry) continue;
    const polygons =
      geometry.type === 'Polygon'
        ? [geometry.coordinates]
        : geometry.type === 'MultiPolygon'
          ? geometry.coordinates
          : [];
    const meta = {
      kind: 'polity',
      polity,
      name: String(feature.properties?.NAME ?? '').trim() || polity,
      snapshotYear,
    };
    const fill = hsla(hueFor(polity), 0.65, 0.55, 0.38);
    polygons.forEach((rings, part) => {
      if (!rings?.[0] || rings[0].length < 4) return;
      shapes.push({
        id: `${snapshotYear}:${index}:${part}`,
        geometry: {
          kind: 'polygon',
          rings: rings.map((ring) => ring.map(([lon, lat]) => ({ lon, lat }))),
        },
        fill,
        height: 'clampGround',
        meta,
      });
    });
  }
  return shapes;
}
