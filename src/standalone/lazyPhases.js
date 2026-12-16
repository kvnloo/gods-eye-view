/**
 * The standalone start-up phases as chunks of their own. The entry holds only
 * the wiring that decides what to start; each phase's modules load when the
 * application first reaches it, and `startStandalonePhaseLoads` streams them
 * all while the first phase runs.
 */
const loaders = {
  scene: () => import('./scene.js'),
  catalog: () => import('./catalog.js'),
  placeSearch: () => import('./placeSearch.js'),
  controls: () => import('./controls.js'),
  data: () => import('./data.js'),
  tools: () => import('./tools.js'),
};

const loads = new Map();

function load(name) {
  let pending = loads.get(name);
  if (!pending) {
    pending = loaders[name]();
    // A load that failed is tried again by the next call.
    pending.catch(() => {
      if (loads.get(name) === pending) loads.delete(name);
    });
    loads.set(name, pending);
  }
  return pending;
}

/** Start every phase's chunk loading; a failure is reported when its phase asks. */
export function startStandalonePhaseLoads() {
  for (const name of Object.keys(loaders)) load(name).catch(() => {});
  // The catalog's constructors are its largest dependency. Start their
  // download alongside the scene now that the loading globe has painted.
  import('../app/layerModules.js').catch(() => {});
}

export async function createStandaloneScene(options) {
  return (await load('scene')).createStandaloneScene(options);
}

export async function createStandaloneCatalog(options) {
  return (await load('catalog')).createStandaloneCatalog(options);
}

export async function createStandalonePlaceSearch(options) {
  return (await load('placeSearch')).createStandalonePlaceSearch(options);
}

export async function createStandaloneControls(options) {
  return (await load('controls')).createStandaloneControls(options);
}

export async function createStandaloneData(options) {
  return (await load('data')).createStandaloneData(options);
}

export async function createStandaloneTools(options) {
  return (await load('tools')).createStandaloneTools(options);
}

/** Start the tool modules' chunks loading (see preloadApplicationTools). */
export async function preloadStandaloneTools() {
  return (await load('tools')).preloadStandaloneTools();
}
