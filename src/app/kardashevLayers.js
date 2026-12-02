import { createLocalGeoJsonLayer } from '../data/localGeojsonCore.js';

const extents = {
  grid: { west: 2, south: 2, east: 24, north: 16 },
  world: { west: -145, south: -60, east: 185, north: 80 },
};
const rounded = (value) => Number(value.toFixed(3));
const feature = (id, type, coordinates, properties) => ({
  type: 'Feature',
  id,
  geometry: { type, coordinates },
  properties,
});

// Schematic connections only. Separate parallel circuits at the midpoint,
// preserving the model endpoints even for opposite reference directions.
function circuits({ bus, xy, lines, from_bus, to_bus }) {
  const locations = new Map(bus.map((id, i) => [id, xy[i]]));
  const groups = new Map();
  const branches = lines.map((id, i) => {
    const from = from_bus[i],
      to = to_bus[i];
    const key = JSON.stringify([from, to].sort());
    if (!groups.has(key)) groups.set(key, []);
    const group = groups.get(key);
    const order = group.push(id) - 1;
    return { id, from, to, group, order };
  });
  return branches.map(({ id, from, to, group, order }) => {
    const a = locations.get(from),
      b = locations.get(to);
    const coordinates = [a, b];
    const dx = b[0] - a[0],
      dy = b[1] - a[1];
    const length = Math.hypot(dx, dy);
    const separation = (order - (group.length - 1) / 2) * (from < to ? 1 : -1);
    if (separation && length) {
      const k = (Math.min(0.08, length / 4) * separation) / length;
      coordinates.splice(1, 0, [
        (a[0] + b[0]) / 2 - k * dy,
        (a[1] + b[1]) / 2 + k * dx,
      ]);
    }
    return { id, from, to, coordinates };
  });
}

export function createEngineFrames({ grid, plans, world }, palette) {
  const branches = circuits(grid);
  return ({ view, plan, frame }) => {
    if (view === 'world') {
      const { countries, label } = world[frame];
      return countries.map((c) =>
        feature(`region-${c.code}`, 'Point', [c.lon, c.lat], {
          name: c.name,
          year: label,
          gain_pp: rounded(c.gainPP),
          local_served_pct: rounded(c.localPct),
          common_served_pct: rounded(c.commonPct),
          local_solar_pct: c.localSolar,
          common_solar_pct: c.commonSolar,
          higher_peak_backup: c.peakWorse ? 'yes' : 'no',
          'marker-color':
            c.gainPP > 0
              ? palette.win
              : c.gainPP < 0
                ? palette.loss
                : palette.tie,
          'marker-size': 'small',
        }),
      );
    }
    const { name, frames, limit, additions } = plans[plan];
    const f = frames[frame];
    const sample = { plan: name, utc: f.time, grid_ac_screen: f.ac };
    const lines = branches.map(({ id, from, to, coordinates }, i) => {
      const load = Math.abs(f.flow[i]) / limit[i];
      return feature(`branch-${id}`, 'LineString', coordinates, {
        name: `Line ${id} · ${from} → ${to}`,
        ...sample,
        signed_flow_MW: rounded(f.flow[i]),
        dc_limit_MW: rounded(limit[i]),
        loading_pct: rounded(100 * load),
        stroke:
          load >= 0.98 ? palette.high : load >= 0.5 ? palette.mid : palette.low,
        'stroke-width': load >= 0.98 ? 4 : load >= 0.5 ? 3 : 2,
      });
    });
    const buses = grid.bus.map((id, i) => {
      const generation = f.pv[i] + f.wind[i];
      const repair = f.repair?.bus === id;
      return feature(`bus-${id}`, 'Point', grid.xy[i], {
        name: `Bus ${id}`,
        ...sample,
        solar_MW: rounded(f.pv[i]),
        wind_MW: rounded(f.wind[i]),
        demand_MW: rounded(f.load[i]),
        battery_MWh: rounded(f.soc[i]),
        discharge_MW: rounded(f.dis[i]),
        charge_MW: rounded(f.charge[i]),
        unserved_MW: rounded(f.ens[i]),
        added_solar_MW: rounded(additions[0][i]),
        added_wind_MW: rounded(additions[1][i]),
        added_battery_MW: rounded(additions[2][i]),
        'marker-color': repair ? palette.repair : palette.bus,
        ...(repair
          ? { separate_trial_solar_cut_MW: rounded(f.repair.cutMW) }
          : {}),
        ...(generation >= 100 ? { 'marker-size': 'small' } : {}),
      });
    });
    return [...lines, ...buses];
  };
}

export function engineState(data, { view, plan, frame }) {
  const safeView = view === 'world' ? 'world' : 'grid';
  const safePlan = plan === 1 ? 1 : 0;
  const samples =
    safeView === 'grid' ? data.plans[safePlan].frames : data.world;
  return {
    view: safeView,
    plan: safePlan,
    frame: Number.isInteger(frame) && samples[frame] ? frame : 0,
  };
}

async function loadEngine(signal) {
  const [instrument, response] = await Promise.all([
    import('./kardashevInstrument.js'),
    fetch('/kardashev/replay.json', { signal, cache: 'no-store' }),
  ]);
  if (!response.ok) throw new Error(`Replay HTTP ${response.status}`);
  const data = await response.json();
  if (
    data.version !== 1 ||
    data.plans?.length !== 2 ||
    data.plans.some((p) => p.frames?.length !== 48) ||
    data.world?.length !== 15 ||
    data.control?.hours?.length !== 48
  )
    throw new Error('Incomplete engine replay');
  return { data, instrument };
}

export function createKardashevLayers({
  services,
  signal,
  search = globalThis.location?.search,
}) {
  const query = new URLSearchParams(search);
  if (query.get('kardashev') !== '1') return [];
  const id = 'kardashev';
  let replay, state, render, hud, zoomTo, activeViewer;
  let generation = 0;
  const layer = createLocalGeoJsonLayer(
    {
      id,
      name: 'Kardashev Engine',
      source: 'PyPSA-Earth · Tong et al. · SIMULATED',
      color: '#7dd3fc',
      icon: 'ϟ',
      labels: false,
      lineContexts: true,
      async loadFeatures({ signal: loadSignal }) {
        replay ??= await loadEngine(loadSignal);
        const { data, instrument } = replay;
        render ??= createEngineFrames(data, instrument.palette);
        state ??= engineState(data, {
          view: query.get('view'),
          plan: Number(query.get('plan')),
          frame: Number(query.get('frame')),
        });
        return render(state);
      },
    },
    services,
  );

  // The native layer swaps features atomically and retains a pick by feature ID.
  // Commit the readout only after the same replacement wins on the globe.
  let requested;
  const positions = {};
  async function select(patch) {
    if (!activeViewer || signal?.aborted) return;
    const next = { ...(requested ?? state), ...patch };
    if (patch.view && patch.view !== state.view)
      next.frame = positions[patch.view] ?? 0;
    const target = engineState(replay.data, next);
    requested = target;
    const token = ++generation;
    try {
      await layer.replaceFeatures(activeViewer, render(target));
      if (token !== generation || signal?.aborted) return;
      positions[state.view] = state.frame;
      const moved = target.view !== state.view;
      state = target;
      hud?.update(state);
      if (moved) zoomTo?.(extents[state.view]);
    } catch (error) {
      if (token !== generation) return;
      hud?.update(state);
      console.warn('[Kardashev] Retained previous sample:', error);
    } finally {
      if (token === generation) requested = null;
    }
  }
  function detach() {
    generation++;
    requested = activeViewer = null;
    hud?.destroy();
    hud = null;
  }
  return [
    {
      ...layer,
      attachReplayControls(navigate, show) {
        zoomTo = navigate;
        show(id);
      },
      async enable(viewer) {
        const token = ++generation;
        layer.dropCachedFeatures();
        await layer.enable(viewer);
        if (token !== generation || signal?.aborted || layer.getStats().error)
          return;
        activeViewer = viewer;
        hud ??= replay.instrument.mountKardashev({
          data: replay.data,
          state,
          select,
        });
        if (!globalThis.location?.hash?.includes('lat='))
          zoomTo?.(extents[state.view]);
      },
      disable(viewer) {
        detach();
        return layer.disable(viewer);
      },
      destroy(viewer) {
        detach();
        return layer.destroy(viewer);
      },
    },
  ];
}
