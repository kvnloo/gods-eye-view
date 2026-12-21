// The exporter aligns every series by PyPSA component ID, never by location.
export const loadingLegend = [
  { color: '#40d9bb', label: '<80%' },
  { color: '#ffc253', label: '80–<95%' },
  { color: '#ff5964', label: '≥95%' },
];

function check(ok, field) {
  if (!ok) throw new Error(`Invalid PyPSA ${field}`);
}

export function validateIndex(index, kinds) {
  const { buses, lines, cases, snapshots } = index;
  check(
    index.schema === 1 && Array.isArray(snapshots) && snapshots.length,
    'index',
  );
  check(
    Array.isArray(cases) &&
      cases.length &&
      cases.every((c) => typeof c === 'string' && c),
    'cases',
  );
  for (const [time, path] of snapshots) {
    check(
      typeof time === 'string' && time && /^[a-f0-9]{64}\.json$/.test(path),
      'snapshot',
    );
  }
  for (const kind of kinds) {
    const rows = index[kind];
    check(Array.isArray(rows) && rows.length, kind);
    const ids = new Set();
    for (const [id] of rows) {
      check(typeof id === 'string' && id && !ids.has(id), `${kind} ID`);
      ids.add(id);
    }
  }
  const bus = (i) => Number.isInteger(i) && i >= 0 && i < buses.length;
  for (const [, x, y] of buses) {
    check(
      Number.isFinite(x) &&
        Math.abs(x) <= 180 &&
        Number.isFinite(y) &&
        Math.abs(y) <= 90,
      'coordinates',
    );
  }
  for (const [, a, b, rating] of lines) {
    check(bus(a) && bus(b) && Number.isFinite(rating) && rating > 0, 'line');
  }
  for (const key of ['generators', 'loads', 'storage']) {
    for (const [, i] of index[key] ?? []) check(bus(i), `${key} bus`);
  }
  return index;
}

const point = (id, [, x, y], properties) => ({
  type: 'Feature',
  id,
  geometry: { type: 'Point', coordinates: [x, y] },
  properties,
});

export function replayFeatures(index, frame, position, scenario) {
  const { buses, lines } = index;
  check(index.snapshots[position]?.[0] === frame.time, 'timestamp');
  check(
    index.cases.includes(scenario) && Object.hasOwn(frame.cases, scenario),
    'scenario',
  );
  const data = frame.cases[scenario];
  function series(key, count) {
    const values = data[key];
    check(
      Array.isArray(values) &&
        values.length === count &&
        values.every(Number.isFinite),
      key,
    );
  }
  series('flowMW', lines.length);
  series('limitMW', lines.length);
  if (data.addedMVA) series('addedMVA', lines.length);
  const stamp = { snapshot: frame.time, scenario, simulated: true };
  const nodes = buses.map(([id], i) =>
    point(id, buses[i], {
      name: `Bus ${id}`,
      ...stamp,
      lineCount: 0,
      maxLoadingPct: null,
    }),
  );
  const edges = lines.map(([id, a, b, nominalMVA], i) => {
    const flowMW = data.flowMW[i];
    const limitMW = data.limitMW[i];
    check(limitMW > 0, 'limit');
    const loadingPct = (Math.abs(flowMW) / limitMW) * 100;
    const band = loadingPct >= 95 ? 2 : loadingPct >= 80 ? 1 : 0;
    for (const node of [nodes[a], nodes[b]]) {
      const p = node.properties;
      p.lineCount++;
      p.maxLoadingPct = Math.max(p.maxLoadingPct ?? 0, loadingPct);
    }
    return {
      type: 'Feature',
      id,
      geometry: {
        type: 'LineString',
        coordinates: [
          nodes[a].geometry.coordinates,
          nodes[b].geometry.coordinates,
        ],
      },
      properties: {
        name: `Line ${id} · ${flowMW.toFixed(1)} MW · ${loadingPct.toFixed(1)}%`,
        ...stamp,
        bus0: buses[a][0],
        bus1: buses[b][0],
        flowMW,
        limitMW,
        loadingPct,
        nominalMVA,
        ...(data.addedMVA && { addedMVA: data.addedMVA[i] }),
        stroke: loadingLegend[band].color,
        'stroke-width': 2 + band,
      },
    };
  });
  const features = { lines: edges, buses: nodes };
  for (const key of ['generators', 'loads', 'storage']) {
    if (!index[key]) continue;
    series(key, index[key].length);
    if (key === 'storage') series('socMWh', index[key].length);
    features[key] = index[key].map(([id, bus, carrier], i) =>
      point(id, buses[bus], {
        name: `${id} · ${data[key][i].toFixed(1)} MW`,
        ...stamp,
        bus: buses[bus][0],
        ...(carrier && { carrier }),
        powerMW: data[key][i],
        ...(key === 'storage' && { socMWh: data.socMWh[i] }),
      }),
    );
  }
  return features;
}
