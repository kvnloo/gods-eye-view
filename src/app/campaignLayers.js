import { createLocalGeoJsonLayer } from '../data/localGeojsonCore.js';
const colors = {
  model: '#c5a6ff',
  network: '#62d6c4',
  project: '#7fb8ff',
  field: '#a7d877',
};
export function campaignFeatures(missions, kind = 'all', current = null) {
  const features = [];
  const rows = missions.filter(
    (m) =>
      Number.isFinite(m.lon) &&
      Number.isFinite(m.lat) &&
      (kind === 'all' || kind === m.kind),
  );
  const seen = new Set();
  for (const m of rows.sort(
    (a, b) => Number(b.id === current) - Number(a.id === current),
  )) {
    const color = colors[m.kind];
    const active = current === m.id;
    const properties = {
      name: m.title,
      __gevDetails: [m.place, m.stage],
      'marker-color': active ? '#ffffff' : color,

      stroke: active ? '#ffffff' : color,
      'stroke-width': active ? 4 : 1.5,
      fill: color,
      'fill-opacity': active ? 0.88 : 0.6,
    };
    const key = JSON.stringify(m.hex);
    if (m.hex && !seen.has(key)) {
      seen.add(key);
      features.push({
        type: 'Feature',
        id: 'hex-' + m.id,
        geometry: { type: 'Polygon', coordinates: [m.hex] },
        properties,
      });
    }
  }
  return features;
}
export function createCampaignLayers({
  services,
  signal,
  search = globalThis.location?.search,
}) {
  const query = new URLSearchParams(search);
  if (query.get('campaign') !== '1') return [];
  const tv = query.has('tv');
  const id = 'campaign';
  let hud,
    bridge,
    data,
    viewer,
    fly,
    watch,
    picked,
    current,
    kind = 'all',
    generation = 0;
  const layer = createLocalGeoJsonLayer(
    {
      id,
      name: 'World Campaign',
      source: 'GitHub · Nexus · Earth systems',
      icon: '✧',
      color: '#72ebe1',
      labels: false,
      surfaceTiles: true,
      featureColor: (properties) => properties['marker-color'],
      async loadFeatures({ signal: abort }) {
        const response = await fetch(
          '/campaign/data.json' + (tv ? '?tv=1' : ''),
          { signal: abort, cache: 'no-store' },
        );
        if (!response.ok) throw new Error(`Campaign HTTP ${response.status}`);
        data = await response.json();
        return campaignFeatures(data.missions, kind, current);
      },
    },
    services,
  );
  function draw() {
    if (viewer)
      void layer
        .replaceFeatures(viewer, campaignFeatures(data.missions, kind, current))
        .catch((err) => console.warn('[campaign]', err));
  }
  function select(key, external = false) {
    const m = data.missions.find((m) => m.id === key);
    if (!m || !viewer) return;
    const first = !current;
    current = key;
    if (external) hud?.show(key);
    document.body.dataset.campaignSelection = key;
    draw();
    if (Number.isFinite(m.lat) && !first) {
      const half = 50;
      const lat = Math.max(-50, Math.min(50, m.lat));
      fly?.({
        west: m.lon - half,
        south: lat - half * 0.72,
        east: m.lon + half,
        north: lat + half * 0.72,
      });
    }
  }
  function detach() {
    generation++;
    clearInterval(watch);
    bridge?.destroy();
    hud?.destroy();
    hud = bridge = viewer = current = null;
    document.body.classList.remove('world-on');
    delete document.body.dataset.campaignSelection;
  }
  return [
    {
      ...layer,
      attachReplayControls(navigate, show) {
        fly = navigate;
        show(id);
      },
      async enable(v) {
        const token = ++generation;
        layer.dropCachedFeatures();
        await layer.enable(v);
        if (layer.getStats().error || token !== generation || signal?.aborted)
          return;
        const { start } = await import('./campaign/start.js');
        if (token !== generation || signal?.aborted) return;
        viewer = v;
        document.body.classList.add('world-on');
        ({ hud, bridge } = start({
          data,
          tv,
          select,
          filter(next) {
            kind = next;
            draw();
          },
          snapshot() {
            return { kind, key: current };
          },
        }));
        watch = setInterval(() => {
          const context = services.getSelectedEntityContext?.();
          const next = context?.layerId === id ? context.id : null;
          if (next === picked) return;
          picked = next;
          if (next) {
            const key = String(next)
              .replace(/^campaign:/, '')
              .replace(/^hex-/, '');
            if (key !== current) select(key, true);
          }
        }, 200);
      },
      disable(v) {
        detach();
        return layer.disable(v);
      },
      destroy(v) {
        detach();
        return layer.destroy(v);
      },
    },
  ];
}
