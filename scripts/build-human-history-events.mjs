#!/usr/bin/env node
/**
 * Regenerates src/humanHistory/events.json from Wikidata (CC0).
 *
 *   node scripts/build-human-history-events.mjs
 *
 * Significance is the number of Wikipedia language editions with an article
 * (sitelinks), so the bundle keeps events many readers already know.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ENDPOINT = 'https://query.wikidata.org/sparql';
const OUT = fileURLToPath(
  new URL('../src/humanHistory/events.json', import.meta.url),
);

/**
 * kind -> class QID, minimum sitelinks, row cap, and where its point comes
 * from: 'own' (P625), 'place' (P625, else its P276 location's P625) or
 * 'parts' (median of its parts' P625, for a war whose P276 is whole countries).
 */
const KINDS = {
  battle: { cls: 'Q178561', min: 40, cap: 220, point: 'place' },
  siege: { cls: 'Q188055', min: 35, cap: 60, point: 'place' },
  war: { cls: 'Q198', min: 45, cap: 120, point: 'parts' },
  // An epidemic's P276 is a list of countries, so only its own point counts.
  epidemic: { cls: 'Q44512', min: 15, cap: 60, point: 'own' },
  pandemic: { cls: 'Q12184', min: 15, cap: 30, point: 'own' },
};

/**
 * Where the major epidemics were first recorded, by English Wikipedia title.
 * Wikidata has no such property, so these points are curated from each
 * article; `at` says what the point is. Each entry replaces any Wikidata row
 * for the same item and fills the gap when the class query misses it.
 */
export const EPIDEMIC_ORIGINS = [
  {
    wp: 'Plague of Athens',
    year: -430,
    end: -426,
    lon: 23.727,
    lat: 37.984,
    at: 'Athens, besieged',
  },
  {
    wp: 'Antonine Plague',
    year: 165,
    end: 180,
    lon: 44.52,
    lat: 33.094,
    at: 'Roman army at Seleucia on the Tigris',
  },
  {
    wp: 'Plague of Cyprian',
    year: 249,
    end: 262,
    lon: 10.323,
    lat: 36.853,
    at: 'Carthage, where Cyprian described it',
  },
  {
    wp: 'Plague of Justinian',
    year: 541,
    end: 549,
    lon: 32.55,
    lat: 31.042,
    at: 'Pelusium, Egypt, first recorded',
  },
  {
    wp: 'Black Death',
    year: 1346,
    end: 1353,
    lon: 35.383,
    lat: 45.031,
    at: 'Siege of Caffa, Crimea, where it reached Europe',
  },
  {
    wp: 'Cocoliztli epidemics',
    year: 1545,
    end: 1548,
    lon: -99.133,
    lat: 19.433,
    at: 'Valley of Mexico',
  },
  {
    wp: 'Great Plague of London',
    year: 1665,
    end: 1666,
    lon: -0.128,
    lat: 51.507,
    at: 'London',
  },
  {
    wp: '1817–1824 cholera pandemic',
    year: 1817,
    end: 1824,
    lon: 89.213,
    lat: 23.167,
    at: 'Jessore, Bengal',
  },
  {
    wp: 'Third plague pandemic',
    year: 1855,
    end: 1960,
    lon: 102.71,
    lat: 25.045,
    at: 'Yunnan, China',
  },
  {
    wp: 'Spanish flu',
    year: 1918,
    end: 1920,
    lon: -96.8,
    lat: 39.06,
    at: 'Camp Funston, Kansas, first well documented; origin disputed',
  },
  {
    wp: 'HIV/AIDS',
    year: 1981,
    lon: 15.307,
    lat: -4.322,
    at: 'Kinshasa, where the pandemic strain spread from',
  },
  {
    wp: 'COVID-19 pandemic',
    year: 2019,
    end: 2023,
    lon: 114.298,
    lat: 30.595,
    at: 'Wuhan, first identified',
  },
];

function originsQuery(titles) {
  const values = titles
    .map((title) => `"${title.replaceAll('"', '\\"')}"@en`)
    .join(' ');
  return `SELECT ?title ?e ?eLabel ?links WHERE {
  VALUES ?title { ${values} }
  ?a schema:about ?e; schema:isPartOf <https://en.wikipedia.org/>; schema:name ?title.
  ?e wikibase:sitelinks ?links.
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
}`;
}

async function sparql(text) {
  const url = `${ENDPOINT}?format=json&query=${encodeURIComponent(text)}`;
  const response = await fetch(url, {
    headers: { 'user-agent': 'gods-eye-view human-history builder (kvnloo)' },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()).results.bindings;
}
// Regional slices of one pandemic repeat their parent as a point.
const REGIONAL_SLICE = /\b(pandemic|epidemic|outbreak) in\b/i;

function query({ cls, min, cap, point }) {
  const where =
    point === 'parts'
      ? 'OPTIONAL { ?part wdt:P361 ?e; wdt:P625 ?partPoint }'
      : 'OPTIONAL { ?e wdt:P625 ?own } OPTIONAL { ?e wdt:P276/wdt:P625 ?at }';
  return `SELECT ?e ?eLabel ?links (MIN(?when) AS ?time) (MAX(?until) AS ?endTime)
  (SAMPLE(?own) AS ?point) (SAMPLE(?at) AS ?placePoint)
  (GROUP_CONCAT(DISTINCT STR(?partPoint); separator="|") AS ?partPoints)
  (SAMPLE(?wpTitle) AS ?wp) WHERE {
  ?e wdt:P31/wdt:P279* wd:${cls}; wikibase:sitelinks ?links.
  FILTER(?links >= ${min})
  { ?e wdt:P585 ?when } UNION { ?e wdt:P580 ?when }
  OPTIONAL { ?e wdt:P582 ?until }
  ${where}
  OPTIONAL { ?a schema:about ?e; schema:isPartOf <https://en.wikipedia.org/>; schema:name ?wpTitle }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
} GROUP BY ?e ?eLabel ?links ORDER BY DESC(?links) LIMIT ${cap}`;
}

/**
 * The query service writes XSD 1.1 astronomical years (0000 is 1 BCE,
 * -0489 is 490 BCE). Events store historical years: negative is BCE, no 0.
 */
export function parseYear(iso) {
  const match = /^(-?)(\d+)-/.exec(String(iso ?? ''));
  if (!match) return null;
  const astronomical = Number(match[2]) * (match[1] ? -1 : 1);
  if (!Number.isSafeInteger(astronomical)) return null;
  return astronomical > 0 ? astronomical : astronomical - 1;
}

export function parsePoint(wkt) {
  const match = /^Point\(([-\d.eE]+) ([-\d.eE]+)\)$/.exec(String(wkt ?? ''));
  if (!match) return null;
  const lon = Number(match[1]);
  const lat = Number(match[2]);
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? [lon, lat] : null;
}

/** Component-wise median, robust to one stray battle on another continent. */
export function medianPoint(points) {
  if (!points.length) return null;
  const mid = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const half = sorted.length >> 1;
    return sorted.length % 2
      ? sorted[half]
      : (sorted[half - 1] + sorted[half]) / 2;
  };
  return [mid(points.map((p) => p[0])), mid(points.map((p) => p[1]))];
}

function pointFor(row, mode) {
  if (mode === 'parts') {
    const parts = String(row.partPoints?.value ?? '')
      .split('|')
      .map(parsePoint)
      .filter(Boolean);
    return parts.length >= 2 ? medianPoint(parts) : null;
  }
  return (
    parsePoint(row.point?.value) ??
    (mode === 'place' ? parsePoint(row.placePoint?.value) : null)
  );
}

async function run() {
  const events = [];
  const seen = new Set();
  const thisYear = new Date().getUTCFullYear();
  const origins = await sparql(
    originsQuery(EPIDEMIC_ORIGINS.map((origin) => origin.wp)),
  );
  const originRow = new Map(origins.map((row) => [row.title.value, row]));
  for (const origin of EPIDEMIC_ORIGINS) {
    const row = originRow.get(origin.wp);
    if (!row) throw new Error(`no Wikidata item for "${origin.wp}"`);
    const id = row.e.value.split('/').pop();
    seen.add(id);
    events.push({
      id,
      kind: 'epidemic',
      name: row.eLabel.value,
      year: origin.year,
      ...(origin.end ? { end: origin.end } : {}),
      lon: origin.lon,
      lat: origin.lat,
      at: origin.at,
      links: Number(row.links.value),
      wp: origin.wp,
    });
  }
  console.log(`curated epidemic origins: ${EPIDEMIC_ORIGINS.length}`);
  for (const [kind, spec] of Object.entries(KINDS)) {
    const bindings = await sparql(query(spec));
    let kept = 0;
    for (const row of bindings) {
      const id = row.e.value.split('/').pop();
      const year = parseYear(row.time?.value);
      const end = parseYear(row.endTime?.value);
      const point = pointFor(row, spec.point);
      const name = row.eLabel?.value;
      if (seen.has(id) || year === null || !point || !name || name === id)
        continue;
      if (REGIONAL_SLICE.test(name) || year > thisYear) continue;
      seen.add(id);
      kept += 1;
      events.push({
        id,
        kind: kind === 'pandemic' ? 'epidemic' : kind,
        name,
        year,
        ...(end !== null && end > year && end <= thisYear ? { end } : {}),
        lon: Math.round(point[0] * 1e3) / 1e3,
        lat: Math.round(point[1] * 1e3) / 1e3,
        links: Number(row.links.value),
        ...(row.wp ? { wp: row.wp.value } : {}),
      });
    }
    console.log(`${kind}: ${bindings.length} rows, ${kept} kept`);
  }
  // Wikidata labels generic items in lower case ("third plague pandemic").
  for (const event of events)
    event.name = event.name[0].toUpperCase() + event.name.slice(1);
  events.sort((a, b) => a.year - b.year || b.links - a.links);
  const generated = new Date().toISOString().slice(0, 10);
  writeFileSync(
    OUT,
    `${JSON.stringify({ source: 'Wikidata (CC0)', generated, events })}\n`,
  );
  console.log(`wrote ${events.length} events to ${OUT}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await run();
