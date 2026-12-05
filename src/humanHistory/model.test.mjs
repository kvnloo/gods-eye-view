import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MAX_YEAR,
  MIN_YEAR,
  SLIDER_STEPS,
  SNAPSHOT_YEARS,
  bordersFromGeoJson,
  outlinesOf,
  eventsAt,
  formatYear,
  hueFor,
  polityOf,
  routeProgress,
  sliderToYear,
  snapshotFor,
  snapshotUrl,
  yearToSlider,
} from './model.js';
import {
  EPIDEMIC_ORIGINS,
  medianPoint,
  parsePoint,
  parseYear,
} from '../../scripts/build-human-history-events.mjs';

const readJson = (name) =>
  JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));
const { events } = readJson('./events.json');
const { routes } = readJson('./routes.json');

test('a year shows the latest border snapshot at or before it', () => {
  assert.equal(snapshotFor(MIN_YEAR - 5000), MIN_YEAR);
  assert.equal(snapshotFor(-44), -100);
  assert.equal(snapshotFor(1491), 1400);
  assert.equal(snapshotFor(1492), 1492);
  assert.equal(snapshotFor(1943), 1938);
  assert.equal(snapshotFor(2026), MAX_YEAR);
});

test('snapshot URLs name the basemap files, BCE with a bc prefix', () => {
  assert.match(snapshotUrl(-1), /\/geojson\/world_bc1\.geojson$/);
  assert.match(snapshotUrl(-123000), /world_bc123000\.geojson$/);
  assert.match(snapshotUrl(1492), /world_1492\.geojson$/);
  assert.match(snapshotUrl(1492), /@[0-9a-f]{40}\//, 'pinned to a commit');
});

test('years read as BCE or CE with no year zero', () => {
  assert.equal(formatYear(-490), '490 BCE');
  assert.equal(formatYear(-123000), '123,000 BCE');
  assert.equal(formatYear(1066), '1066 CE');
  assert.equal(formatYear(0), '1 CE');
});

test('the slider spans prehistory to today and round-trips', () => {
  assert.equal(sliderToYear(0), MIN_YEAR);
  assert.equal(sliderToYear(SLIDER_STEPS), MAX_YEAR);
  for (let p = 0; p <= SLIDER_STEPS; p += 1) {
    const year = sliderToYear(p);
    assert.notEqual(year, 0, `position ${p} landed on year 0`);
    assert.ok(Math.abs(yearToSlider(year) - p) < 1, `position ${p}`);
    if (p > 0) assert.ok(year >= sliderToYear(p - 1), 'monotonic');
  }
  // Recorded history gets most of the track.
  assert.ok(yearToSlider(-3000) <= SLIDER_STEPS * 0.4);
});

test('an event is lit from its start, through its end, then fades', () => {
  const war = { id: 'w', year: 1914, end: 1918 };
  assert.deepEqual(eventsAt([war], 1913), []);
  assert.equal(eventsAt([war], 1914)[0].strength, 1);
  assert.equal(eventsAt([war], 1918)[0].strength, 1);
  const fading = eventsAt([war], 1923)[0].strength;
  assert.ok(fading > 0 && fading < 1);
  assert.deepEqual(eventsAt([war], 1950), []);
});

test('ancient events stay lit longer than modern ones', () => {
  const marathon = { id: 'm', year: -490 };
  const somme = { id: 's', year: 1916 };
  assert.equal(eventsAt([marathon], -430).length, 1);
  assert.equal(eventsAt([somme], 1956).length, 0);
});

test('a route draws only once started and accumulates', () => {
  const route = { start: -3000, end: 500 };
  assert.equal(routeProgress(route, -3001), null);
  assert.equal(routeProgress(route, -1250), 0.5);
  assert.equal(routeProgress(route, 1900), 1);
});

test('a basemap snapshot becomes one shape per polygon, colored by polity', () => {
  const square = [
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 0],
    ],
  ];
  const shapes = bordersFromGeoJson(
    {
      features: [
        {
          properties: {
            NAME: 'Ceylon',
            SUBJECTO: 'United Kingdom',
            BORDERPRECISION: 2,
          },
          geometry: { type: 'MultiPolygon', coordinates: [square, square] },
        },
        {
          properties: { NAME: 'United Kingdom', SUBJECTO: '' },
          geometry: { type: 'Polygon', coordinates: square },
        },
        {
          properties: { NAME: null },
          geometry: { type: 'Polygon', coordinates: square },
        },
        { properties: { NAME: 'Nowhere' }, geometry: null },
      ],
    },
    1900,
  );
  assert.equal(shapes.length, 3);
  assert.equal(new Set(shapes.map((shape) => shape.id)).size, 3);
  assert.deepEqual(shapes[0].geometry.rings[0][1], { lon: 1, lat: 0 });
  assert.deepEqual(shapes[0].meta, {
    kind: 'polity',
    polity: 'United Kingdom',
    name: 'Ceylon',
    snapshotYear: 1900,
  });
  assert.deepEqual(shapes[0].fill, shapes[2].fill, 'colony wears its ruler');
  for (const channel of shapes[0].fill) assert.ok(channel >= 0 && channel <= 1);

  const outlines = outlinesOf(shapes);
  assert.equal(outlines.length, shapes.length);
  assert.deepEqual(outlines[0].path, shapes[0].geometry.rings[0]);
  assert.deepEqual(
    outlines[0].meta,
    shapes[0].meta,
    'an edge picks as its polity',
  );
  assert.ok(outlines[0].color[0] < shapes[0].fill[0], 'edge darker than fill');
  assert.ok(
    outlines[0].color[3] > shapes[0].fill[3],
    'edge more opaque than fill',
  );
});

test('an empire colors its colonies by the ruling polity', () => {
  assert.equal(
    polityOf({ NAME: 'Ceylon', SUBJECTO: 'United Kingdom' }),
    'United Kingdom',
  );
  assert.equal(polityOf({ NAME: 'Japan', SUBJECTO: '' }), 'Japan');
  assert.equal(polityOf({ NAME: null, SUBJECTO: null }), null);
  assert.equal(hueFor('Rome'), hueFor('Rome'));
  assert.ok(hueFor('Rome') >= 0 && hueFor('Rome') < 1);
});

test('the builder converts astronomical years and points', () => {
  assert.equal(parseYear('-0489-09-12T00:00:00Z'), -490);
  assert.equal(parseYear('0000-01-01T00:00:00Z'), -1);
  assert.equal(parseYear('1066-10-14T00:00:00Z'), 1066);
  assert.equal(parseYear('garbage'), null);
  assert.deepEqual(parsePoint('Point(23.978 38.118)'), [23.978, 38.118]);
  assert.equal(parsePoint('Point(200 10)'), null);
  assert.deepEqual(
    medianPoint([
      [0, 0],
      [2, 2],
      [100, 50],
    ]),
    [2, 2],
  );
});

test('every shipped event is dated, placed and known to Wikidata', () => {
  assert.ok(events.length >= 150, `only ${events.length} events`);
  const ids = new Set();
  for (const event of events) {
    assert.match(event.id, /^Q\d+$/);
    assert.ok(!ids.has(event.id), `duplicate ${event.id}`);
    ids.add(event.id);
    assert.ok(['battle', 'siege', 'war', 'epidemic'].includes(event.kind));
    assert.ok(Number.isInteger(event.year) && event.year !== 0, event.name);
    assert.ok(event.year <= new Date().getUTCFullYear(), event.name);
    if (event.end !== undefined) assert.ok(event.end > event.year, event.name);
    assert.ok(Math.abs(event.lat) <= 90 && Math.abs(event.lon) <= 180);
  }
  for (const kind of ['battle', 'war', 'epidemic'])
    assert.ok(
      events.some((event) => event.kind === kind),
      `no ${kind}`,
    );
});

test('well-known events sit where and when history puts them', () => {
  const byName = new Map(events.map((event) => [event.name, event]));
  const near = (name, year, lat, lon) => {
    const event = byName.get(name);
    assert.ok(event, `${name} missing`);
    assert.equal(event.year, year, name);
    assert.ok(Math.abs(event.lat - lat) < 1.5, `${name} lat ${event.lat}`);
    assert.ok(Math.abs(event.lon - lon) < 1.5, `${name} lon ${event.lon}`);
  };
  near('Battle of Marathon', -490, 38.1, 24);
  near('Battle of Hastings', 1066, 50.9, 0.5);
  near('Battle of Waterloo', 1815, 50.7, 4.4);
  near('Black Death', 1346, 45, 35.4);
  near('Plague of Justinian', 541, 31, 32.6);
  assert.equal(byName.get('World War I')?.year, 1914);
});

test('every curated epidemic origin is in the bundle and says what its point is', () => {
  const bundled = new Map(events.map((event) => [event.wp, event]));
  assert.equal(
    new Set(EPIDEMIC_ORIGINS.map((origin) => origin.wp)).size,
    EPIDEMIC_ORIGINS.length,
  );
  for (const origin of EPIDEMIC_ORIGINS) {
    const event = bundled.get(origin.wp);
    assert.ok(event, `${origin.wp} missing from events.json`);
    assert.equal(event.kind, 'epidemic');
    assert.equal(event.at, origin.at);
    assert.ok(origin.at.length > 3);
    assert.ok(origin.end === undefined || origin.end > origin.year);
  }
});

test('every route is sourced, dated and drawable', () => {
  const ids = new Set();
  for (const route of routes) {
    assert.ok(!ids.has(route.id), route.id);
    ids.add(route.id);
    assert.ok(['people', 'religion'].includes(route.kind), route.id);
    assert.ok(route.start < route.end, route.id);
    assert.ok(route.start >= MIN_YEAR && route.end <= MAX_YEAR, route.id);
    assert.match(route.source, /^https:\/\//);
    assert.ok(route.path.length >= 2, route.id);
    for (const [lon, lat] of route.path) {
      assert.ok(Math.abs(lat) <= 90, route.id);
      assert.ok(lon >= -180 && lon <= 360, route.id);
    }
    // Consecutive vertices never jump the antimeridian the short way round.
    for (let i = 1; i < route.path.length; i += 1)
      assert.ok(
        Math.abs(route.path[i][0] - route.path[i - 1][0]) < 180,
        route.id,
      );
  }
});

test('snapshot years are sorted and unique', () => {
  assert.deepEqual(
    [...SNAPSHOT_YEARS].sort((a, b) => a - b),
    [...SNAPSHOT_YEARS],
  );
  assert.equal(new Set(SNAPSHOT_YEARS).size, SNAPSHOT_YEARS.length);
  assert.ok(!SNAPSHOT_YEARS.includes(0));
});
