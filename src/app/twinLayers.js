import { createLocalGeoJsonLayer } from '../data/localGeojsonCore.js';
import { featureExtent } from '../library/extent.js';
import { t } from '../i18n/index.js';

const sources = {
  signals: [
    'Naperville · Signals',
    'SmartCity · © OpenStreetMap contributors',
    '#ffd55f',
  ],
  roads: [
    'Naperville · Roads',
    'SmartCity · © OpenStreetMap contributors',
    '#8dbddd',
  ],
  buildings: [
    'Naperville · Buildings',
    'SmartCity · © OpenStreetMap contributors',
    '#80c5e9',
  ],
  junctions: [
    'Naper Blvd · Approaches',
    'TrafficOpsIQ · inferred · © OpenStreetMap contributors',
    '#e998ff',
  ],
  corridors: ['Chicago · Corridors', 'SmartCity · illustrative', '#ff915d'],
  demand: ['Buffalo · Demand', 'URBANopt · simulated', '#ffae62'],
  design: ['Buffalo · Layout', 'URBANopt · design only', '#97d0f5'],
  counties: ['Illinois · Broadband', 'usaciv · US Census estimates', '#6ccfdf'],
  water: ['Reservoir levels', 'WorldMonitor · ICESat-2 archive', '#53c5f7'],
  tasks: ['Kathmandu · Tasks', 'Field-TM · fixture', '#d6b1ff'],
  briefs: ['Country briefs', 'Synergy.ai · drafts · CC BY 4.0', '#ffcd7a'],
};
const optional = {
  traffic: ['Signal performance', 'TrafficOpsIQ · scenario', '#fe9a66'],
  progress: ['Task totals', 'Field-TM · aggregate', '#98e5a0'],
  opendc: ['Data center demand', 'OpenDC · hypothetical', '#ff9b75'],
  bluemira: ['Plant output', 'bluemira · hypothetical', '#79dfcd'],
};
const legend = {
  water: [
    ['#53c5f7', '≥0 m'],
    ['#ff9b58', '<0 m'],
    ['#a4a4a4', 'stale / unknown'],
  ],
  counties: [
    ['#ffad5e', '<80%'],
    ['#42a5f5', '80–<90%'],
    ['#28cebc', '≥90%'],
  ],
};

export function loadFrame(pack, position) {
  const [time, ...kw] = pack.samples[position];
  if (
    kw.length !== pack.features.length ||
    !kw.every((v) => Number.isFinite(v) && v >= 0)
  )
    throw new Error('Invalid facility sample');
  const total = kw.reduce((a, b) => a + b, 0);
  return {
    info: `SIM · ${time} · ${total.toFixed(2)} kW`,
    features: pack.features.map((feature, i) => {
      const p = feature.properties;
      const name = p.name.split(' | ')[1] || feature.id;
      return {
        ...feature,
        properties: {
          ...p,
          name: `${name} · ${kw[i].toFixed(2)} kW · ${time}`,
          facility_kw: kw[i],
          source_model_time: time,
          simulated: true,
          fill: kw[i] >= 0.8 * p.peak_kw ? '#ff8155' : '#ffc15c',
          'fill-opacity': 0.65,
        },
      };
    }),
  };
}

export function createTwinLayers({
  services,
  search = globalThis.location?.search,
  env = import.meta.env,
  fetchImpl = globalThis.fetch,
}) {
  const query = new URLSearchParams(search);
  if (query.get('twinLayers') !== '1') return [];
  const selected = new Set(query.get('twinShow')?.split(','));
  const enabled = { ...sources };
  for (const k of query.get('twinExtras')?.split(',') || [])
    if (Object.hasOwn(optional, k)) enabled[k] = optional[k];
  return Object.entries(enabled).map(([key, [name, source, color]]) => {
    const id = `twin-${key}`;
    let pack, frame, zoom, extent, notify, viewer;
    let position = 0,
      busy = false,
      error = '',
      generation = 0;
    const layer = createLocalGeoJsonLayer(
      {
        id,
        name,
        source,
        color,
        icon: '◈',
        labels: false,
        lineContexts: true,
        async loadFeatures({ signal }) {
          const res = await fetchImpl(
            `${env?.BASE_URL || '/'}twins/${key}.json`,
            { signal },
          );
          if (!res.ok) throw new Error('Local overlay unavailable');
          const data = await res.json();
          signal.throwIfAborted();
          if (!Array.isArray(data.features) || !data.features.length)
            throw new Error('Empty overlay');
          frame = key === 'demand' ? loadFrame(data, position) : data;
          extent = featureExtent(frame.features);
          pack = data;
          return frame.features;
        },
      },
      services,
    );
    async function move(next) {
      if (busy || !viewer || !pack?.samples?.[next]) return;
      const token = generation;
      busy = true;
      error = '';
      notify?.();
      try {
        const incoming = loadFrame(pack, next);
        await layer.replaceFeatures(viewer, incoming.features);
        if (token === generation) {
          frame = incoming;
          position = next;
        }
      } catch {
        error = t('FRAME · UNAVAILABLE');
      } finally {
        busy = false;
        notify?.();
      }
    }
    return {
      ...layer,
      attachReplayControls(navigate, show) {
        zoom = navigate;
        if (selected.has(key)) show(id);
      },
      async enable(v) {
        const token = ++generation;
        if (key === 'demand') layer.dropCachedFeatures();
        await layer.enable(v);
        if (token === generation && !layer.getStats().error) viewer = v;
        notify?.();
      },
      disable(v) {
        generation++;
        viewer = null;
        return layer.disable(v);
      },
      destroy(v) {
        generation++;
        viewer = null;
        notify = null;
        pack = frame = null;
        return layer.destroy(v);
      },
      setRowControlsListener(fn) {
        notify = fn;
      },
      getRowControls() {
        if (!frame) return null;
        const chips = [];
        if (key === 'demand') {
          for (const [id, label, i] of [
            ['earlier', '−24h', position - 24],
            ['prev', '‹', position - 1],
            ['next', '›', position + 1],
            ['later', '+24h', position + 24],
            ['peak', 'Peak', pack.peak],
          ]) {
            chips.push({
              id,
              label,
              title: pack.samples[i]?.[0] || label,
              action: true,
              disabled: busy || !pack.samples[i] || i === position,
              onClick: () => move(i),
            });
          }
        }
        if (zoom)
          chips.push({
            id: 'zoom',
            icon: 'zoom_in_map',
            label: t('Zoom to layer'),
            action: true,
            onClick: () => zoom(extent),
          });
        return {
          chips,
          info: error || frame.info,
          infoTitle: pack.info,
          legend: (legend[key] || []).map(([color, label]) => ({
            color,
            label,
          })),
        };
      },
      getAnalystRecords(maxCount = 2000) {
        if (!viewer || !frame) return [];
        return frame.features.slice(0, Math.max(0, maxCount)).map((f) => {
          let point = f.geometry.coordinates;
          while (Array.isArray(point[0])) point = point[0];
          return {
            ...f.properties,
            id: f.id,
            layerId: id,
            lon: point[0],
            lat: point[1],
          };
        });
      },
    };
  });
}
