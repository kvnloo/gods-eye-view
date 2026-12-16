import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FIELD_LITE_BUDGET,
  FIELD_LITE_STORAGE_KEY,
  MOBILE_LITE_BUDGET,
  activateFieldLite,
  applyFieldLiteBudget,
  detectFieldLite,
  scaleFieldLitePollInterval,
} from './fieldLite.js';
import { LayerLifecycle } from '../data/lifecycle.js';

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
  };
}

const desktopMedia = () => ({ matches: false });
const touchOnlyMedia = (q) => ({ matches: q === '(pointer: coarse)' });

test('detectFieldLite stays inactive on desktop so cold-boot has zero regression', () => {
  const state = detectFieldLite({
    search: '',
    navigator: {
      deviceMemory: 16,
      connection: { saveData: false, effectiveType: '4g' },
    },
    matchMedia: desktopMedia,
    storage: makeStorage(),
  });
  assert.equal(state.active, false);
  assert.equal(state.tier, 'off');
  assert.equal(state.reason, 'default');
  assert.equal(state.budget, null);
});

test('detectFieldLite activates on ?fieldLite=1, saveData, slow network, low deviceMemory, or constrained mobile', () => {
  const query = detectFieldLite({
    search: '?fieldLite=1',
    navigator: {
      deviceMemory: 16,
      connection: { saveData: false, effectiveType: '4g' },
    },
    matchMedia: desktopMedia,
    storage: makeStorage(),
  });
  assert.equal(query.active, true);
  assert.equal(query.tier, 'field-lite');
  assert.equal(query.reason, 'query');
  assert.equal(query.budget, FIELD_LITE_BUDGET);

  const saveData = detectFieldLite({
    search: '',
    navigator: {
      deviceMemory: 8,
      connection: { saveData: true, effectiveType: '4g' },
    },
    matchMedia: desktopMedia,
    storage: makeStorage(),
  });
  assert.equal(saveData.active, true);
  assert.equal(saveData.reason, 'save-data');

  const slowNet = detectFieldLite({
    search: '',
    navigator: {
      deviceMemory: 8,
      connection: { saveData: false, effectiveType: '3g' },
    },
    matchMedia: desktopMedia,
    storage: makeStorage(),
  });
  assert.equal(slowNet.active, true);
  assert.equal(slowNet.reason, 'slow-network');

  const lowMem = detectFieldLite({
    search: '',
    navigator: {
      deviceMemory: 4,
      connection: { saveData: false, effectiveType: '4g' },
    },
    matchMedia: desktopMedia,
    storage: makeStorage(),
  });
  assert.equal(lowMem.active, true);
  assert.equal(lowMem.reason, 'low-memory');

  const mobile = detectFieldLite({
    search: '',
    navigator: {
      deviceMemory: 8,
      connection: { saveData: false, effectiveType: '4g' },
    },
    matchMedia: touchOnlyMedia,
    storage: makeStorage(),
  });
  assert.equal(mobile.active, true);
  assert.equal(mobile.tier, 'mobile-lite');
  assert.equal(mobile.reason, 'constrained-mobile');
  assert.equal(mobile.budget, MOBILE_LITE_BUDGET);

  // Explicit opt-out ?fieldLite=0 overrides saveData, low memory, and storage
  const optOut = detectFieldLite({
    search: '?fieldLite=0',
    navigator: {
      deviceMemory: 2,
      connection: { saveData: true, effectiveType: '2g' },
    },
    matchMedia: touchOnlyMedia,
    storage: makeStorage({ [FIELD_LITE_STORAGE_KEY]: '1' }),
  });
  assert.equal(optOut.active, false);
  assert.equal(optOut.reason, 'query-off');
});

test('scaleFieldLitePollInterval slows polling when active and leaves inactive untouched', () => {
  const inactive = detectFieldLite({
    search: '',
    navigator: { deviceMemory: 16 },
    matchMedia: desktopMedia,
    storage: makeStorage(),
  });
  const active = detectFieldLite({
    search: '?fieldLite=1',
    navigator: { deviceMemory: 16 },
    matchMedia: desktopMedia,
    storage: makeStorage(),
  });
  assert.equal(scaleFieldLitePollInterval(5000, inactive), 5000);
  assert.equal(scaleFieldLitePollInterval(5000, active), 30_000);
  assert.equal(scaleFieldLitePollInterval(15_000, active), 45_000);
  assert.equal(scaleFieldLitePollInterval(0, active), 0);
});

test('activateFieldLite and applyFieldLiteBudget tighten render budgets and restore cleanly on teardown', () => {
  let renderRequests = 0;
  const target = {
    surface: {
      tileCacheSize: 200,
      maximumScreenSpaceError: 2,
      preloadAncestors: true,
      preloadSiblings: true,
    },
    display: {
      msaaSamples: 4,
      resolutionScale: 1,
      useBrowserRecommendedResolution: false,
    },
    effects: {
      fog: { enabled: true },
      skyAtmosphere: { show: true },
      skyBox: { show: true },
      sun: { show: true },
      moon: { show: true },
      shadowMap: { enabled: true },
      fxaa: { enabled: true },
    },
    requestFrame: () => {
      renderRequests += 1;
    },
  };

  // Inactive: zero mutations
  const inactiveState = detectFieldLite({
    search: '',
    navigator: { deviceMemory: 16 },
    matchMedia: desktopMedia,
    storage: makeStorage(),
  });
  const noop = applyFieldLiteBudget(target, inactiveState, {
    devicePixelRatio: 2,
  });
  assert.equal(target.surface.tileCacheSize, 200);
  assert.equal(target.display.msaaSamples, 4);
  assert.equal(renderRequests, 0);
  noop();

  // Active: tightens budgets and emits event, teardown restores every field idempotently
  const events = [];
  const doc = { documentElement: { dataset: {} } };
  const win = {
    devicePixelRatio: 2,
    dispatchEvent: (ev) => events.push(ev.detail),
  };
  const activeState = detectFieldLite({
    search: '?fieldLite=1',
    navigator: { deviceMemory: 16 },
    matchMedia: desktopMedia,
    storage: makeStorage(),
  });
  const handle = activateFieldLite({
    document: doc,
    window: win,
    target,
    state: activeState,
  });
  assert.equal(doc.documentElement.dataset.fieldLite, '1');
  assert.equal(doc.documentElement.dataset.fieldLiteTier, 'field-lite');
  assert.equal(target.surface.tileCacheSize, 20);
  assert.equal(target.surface.maximumScreenSpaceError, 4);
  assert.equal(target.surface.preloadAncestors, false);
  assert.equal(target.surface.preloadSiblings, false);
  assert.equal(target.display.msaaSamples, 1);
  assert.equal(target.display.resolutionScale, 0.5);
  assert.equal(target.effects.fog.enabled, false);
  assert.equal(target.effects.skyAtmosphere.show, false);
  assert.equal(target.effects.skyBox.show, false);
  assert.equal(target.effects.sun.show, false);
  assert.equal(target.effects.moon.show, false);
  assert.equal(target.effects.shadowMap.enabled, false);
  assert.equal(target.effects.fxaa.enabled, false);
  assert.equal(events.length, 1);
  assert.equal(events[0].active, true);

  // Teardown restores everything and is idempotent
  handle.deactivate();
  handle.deactivate();
  assert.equal(doc.documentElement.dataset.fieldLite, undefined);
  assert.equal(doc.documentElement.dataset.fieldLiteTier, undefined);
  assert.equal(target.surface.tileCacheSize, 200);
  assert.equal(target.surface.maximumScreenSpaceError, 2);
  assert.equal(target.surface.preloadAncestors, true);
  assert.equal(target.surface.preloadSiblings, true);
  assert.equal(target.display.msaaSamples, 4);
  assert.equal(target.display.resolutionScale, 1);
  assert.equal(target.effects.fog.enabled, true);
  assert.equal(target.effects.skyAtmosphere.show, true);
  assert.equal(target.effects.skyBox.show, true);
  assert.equal(target.effects.sun.show, true);
  assert.equal(target.effects.moon.show, true);
  assert.equal(target.effects.shadowMap.enabled, true);
  assert.equal(target.effects.fxaa.enabled, true);
  assert.equal(events.length, 2);
  assert.equal(events[1].active, false);
});

test('LayerLifecycle uses resolvePollInterval to reduce polling frequency in Field Lite mode', async () => {
  const scheduled = [];
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  globalThis.setInterval = (fn, ms) => {
    scheduled.push(ms);
    return { fn, ms };
  };
  globalThis.clearInterval = () => {};
  try {
    const activeState = detectFieldLite({
      search: '?fieldLite=1',
      navigator: {},
      matchMedia: desktopMedia,
      storage: makeStorage(),
    });
    const manager = new LayerLifecycle(
      {},
      {
        resolvePollInterval: (ms) =>
          scaleFieldLitePollInterval(ms, activeState),
      },
    );
    manager.register({
      id: 'test-layer',
      updateInterval: 5000,
      init: async () => {},
      update: async () => {},
      enable: async () => {},
      disable: () => {},
      setVisible: () => {},
      destroy: () => {},
    });
    manager.finalizeRegistrations([
      { id: 'test-layer', disposition: 'local-only' },
    ]);
    await manager.setEnabled('test-layer', true);
    assert.deepEqual(scheduled, [30_000]);
    await manager.destroyAll();
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
  }
});
