import { createLocalGeoJsonLayer } from '../data/localGeojsonCore.js';
import {
  loadingLegend,
  replayFeatures,
  validateIndex,
} from '../data/pypsaReplay.js';
import { t } from '../i18n/index.js';
import { featureExtent } from '../library/extent.js';

const definitions = {
  lines: ['Lines', '#40d9bb'],
  buses: ['Buses', '#92bfff'],
  generators: ['Generators', '#64e698'],
  loads: ['Loads', '#ffa25e'],
  storage: ['Storage', '#c3a3ff'],
};
const grids = { eur: 'PyPSA-Eur', de: 'SciGRID-DE', custom: 'PyPSA NetCDF' };

/** One app-scoped snapshot for all visible layers. No fetch before first enable. */
export function createPypsaLayers({
  services,
  signal,
  search = globalThis.location?.search,
  env = import.meta.env,
  fetchImpl = globalThis.fetch,
}) {
  const query = new URLSearchParams(search);
  if (query.get('pypsaLayers') !== '1' && env?.VITE_GEV_PYPSA_LAYERS !== '1')
    return [];
  const grid = query.get('pypsaGrid') ?? 'eur';
  if (!Object.hasOwn(grids, grid)) return [];
  const kinds = grid === 'de' ? Object.keys(definitions) : ['lines', 'buses'];
  const root = `${env?.BASE_URL || '/'}pypsa/${grid}/`;
  const visible = new Map();
  const listeners = new Map();
  let index, current, extent, zoomTo;
  let busy = false;
  let error = '';
  let pending = Promise.resolve();
  const notify = () => listeners.forEach((fn) => fn());
  // An enable in the middle of a swap must draw the same frame as its peers.
  function enqueue(run) {
    const operation = pending.then(run);
    pending = operation.catch(() => {});
    return operation;
  }
  async function read(file) {
    const response = await fetchImpl(root + file, { signal });
    if (
      !response.ok ||
      response.headers.get('content-type')?.includes('text/html')
    ) {
      throw new Error(`Missing ${grids[grid]} replay`);
    }
    return response.json();
  }
  async function load(position, scenario) {
    if (!Number.isInteger(position) || !index.snapshots[position])
      throw new Error('Invalid PyPSA snapshot');
    const frame =
      current?.position === position
        ? current.frame
        : await read(index.snapshots[position][1]);
    const features = replayFeatures(index, frame, position, scenario);
    return { position, scenario, frame, features };
  }
  async function initialFeatures(kind) {
    if (!index) index = validateIndex(await read('index.json'), kinds);
    if (!current) {
      current = await load(
        Number(query.get('pypsaFrame') ?? 0),
        query.get('pypsaCase') ?? index.cases[0],
      );
      extent = featureExtent(current.features.buses);
    }
    return current.features[kind];
  }
  function change(position, scenario) {
    if (busy) return;
    busy = true;
    error = '';
    notify();
    return enqueue(async () => {
      const changed = [];
      try {
        const next = await load(position, scenario);
        for (const [kind, entry] of visible) {
          await entry.layer.replaceFeatures(entry.viewer, next.features[kind]);
          changed.push([kind, entry]);
        }
        current = next;
      } catch (failure) {
        error = failure.message;
        // A rejected frame never advances the labels or leaves mixed scenarios.
        for (const [kind, entry] of changed) {
          if (visible.get(kind) === entry)
            await entry.layer.replaceFeatures(
              entry.viewer,
              current.features[kind],
            );
        }
      } finally {
        busy = false;
        notify();
      }
    });
  }
  function controls(kind) {
    if (!current) return null;
    const { position, scenario, frame } = current;
    const step = (id, delta, label) => {
      const target = index.snapshots[position + delta];
      const direction = delta < 0 ? t('PREVIOUS') : t('NEXT');
      return {
        id,
        label,
        title: target
          ? `${direction} · ${target[0].replace('T', ' ')}`
          : direction,
        action: true,
        disabled: busy || !target,
        onClick: () => change(position + delta, scenario),
      };
    };
    const chips = [step('prev', -1, '‹'), step('next', 1, '›')];
    if (grid === 'eur') {
      // The seasonal pack holds twelve test snapshots per sampled day.
      chips.unshift(step('earlier', -12, '«'));
      chips.push(step('later', 12, '»'));
    }
    if (index.cases.length > 1) {
      const next =
        index.cases[(index.cases.indexOf(scenario) + 1) % index.cases.length];
      chips.push({
        id: 'case',
        label: scenario,
        title: `${scenario} → ${next}`,
        action: true,
        disabled: busy,
        onClick: () => change(position, next),
      });
    }
    if (zoomTo)
      chips.push({
        id: 'zoom',
        icon: 'zoom_in_map',
        label: t('Zoom to layer'),
        action: true,
        onClick: () => zoomTo(extent),
      });
    return {
      chips,
      info: `SIM · ${frame.time.replace('T', ' ')} · ${scenario}${busy ? ' …' : ''}${error ? ` · ${error}` : ''}`,
      infoTitle: `${grids[grid]} · SIM · ${position + 1}/${index.snapshots.length} · ${scenario}`,
      legend: kind === 'lines' ? loadingLegend : [],
    };
  }
  return kinds.map((kind) => {
    const [label, color] = definitions[kind];
    const id = `pypsa-${kind}`;
    const layer = createLocalGeoJsonLayer(
      {
        id,
        name: `PyPSA · ${label}`,
        source: `${grids[grid]} · SIMULATED`,
        color,
        icon: 'ϟ',
        labels: false,
        lineContexts: kind === 'lines',
        loadFeatures: () => initialFeatures(kind),
      },
      services,
    );
    return {
      ...layer,
      attachReplayControls(navigate, show) {
        zoomTo = navigate;
        if (kind === 'lines' && query.get('pypsaShow') === '1') show(id);
      },
      enable(viewer) {
        return enqueue(async () => {
          layer.dropCachedFeatures();
          await layer.enable(viewer);
          if (!layer.getStats().error && !signal?.aborted)
            visible.set(kind, { layer, viewer });
          notify();
        });
      },
      disable(viewer) {
        visible.delete(kind);
        return layer.disable(viewer);
      },
      destroy(viewer) {
        visible.delete(kind);
        listeners.delete(kind);
        return layer.destroy(viewer);
      },
      getRowControls: () => controls(kind),
      setRowControlsListener(fn) {
        if (fn) listeners.set(kind, fn);
        else listeners.delete(kind);
      },
      getAnalystRecords(maxCount = 2000) {
        if (!visible.has(kind)) return [];
        return current.features[kind]
          .slice(0, Math.max(0, maxCount))
          .map(({ id: component, geometry, properties }) => {
            const [lon, lat] =
              kind === 'lines' ? geometry.coordinates[0] : geometry.coordinates;
            return { id: component, layerId: id, lon, lat, ...properties };
          });
      },
    };
  });
}
