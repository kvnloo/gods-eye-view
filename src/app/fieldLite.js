/**
 * @module app/fieldLite
 * @description Humanitarian Field Lite / Low-RAM Mobile profile (`HUM-09`).
 *
 * Activated explicitly via `?fieldLite=1` (or `localStorage["gev:field-lite"]="1"`),
 * or automatically under constrained field conditions:
 * - `navigator.connection.saveData === true`
 * - `navigator.connection.effectiveType` in `["slow-2g", "2g", "3g"]`
 * - `navigator.deviceMemory <= 4`
 * - Touch-only constrained mobile viewport (`(pointer: coarse)` without a fine pointer)
 *
 * Explicitly opt-outable with `?fieldLite=0` (or `localStorage["gev:field-lite"]="0"`).
 * Desktop sessions without those signals stay completely unaffected (`active: false`).
 */

export const FIELD_LITE_STORAGE_KEY = 'gev:field-lite';
const MIB = 1024 * 1024;
const SLOW_NETWORK_TYPES = new Set(['slow-2g', '2g', '3g']);

/** Renderer-agnostic memory, rendering, and bandwidth budgets for Field Lite. */
export const FIELD_LITE_BUDGET = Object.freeze({
  tileCacheSize: 20,
  tiles3dCacheBytes: 48 * MIB,
  tiles3dOverflowBytes: 16 * MIB,
  maximumScreenSpaceError: 4,
  preloadAncestors: false,
  preloadSiblings: false,
  pixelRatioCap: 1,
  msaaSamples: 1,
  maxGeometryWorkers: 1,
  deferHeavyVisualPasses: true,
  pollIntervalMultiplier: 3,
  minPollIntervalMs: 30_000,
  deferBackgroundPreloads: true,
  peakHeapTargetMiB: 55,
});

export const MOBILE_LITE_BUDGET = Object.freeze({
  ...FIELD_LITE_BUDGET,
  tileCacheSize: 24,
  tiles3dCacheBytes: 64 * MIB,
  tiles3dOverflowBytes: 16 * MIB,
  pollIntervalMultiplier: 2,
  minPollIntervalMs: 20_000,
});

function readStorage(storage, key) {
  try {
    return storage?.getItem?.(key) ?? null;
  } catch {
    return null;
  }
}

function parseBoolParam(raw) {
  if (raw == null) return null;
  const v = String(raw).trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'on' || v === 'yes') return true;
  if (v === '0' || v === 'false' || v === 'off' || v === 'no') return false;
  return null;
}

/**
 * Resolve whether Field Lite / Low-RAM Mobile mode is active for the current
 * environment. Pure and deterministic when inputs are passed explicitly.
 */
export function detectFieldLite({
  search = globalThis.location?.search ?? '',
  navigator: nav = globalThis.navigator,
  matchMedia = globalThis.matchMedia,
  storage = globalThis.localStorage,
} = {}) {
  const params = new URLSearchParams(search);
  const queryToggle = parseBoolParam(
    params.get('fieldLite') ?? params.get('fieldlite'),
  );
  if (queryToggle === false) {
    return Object.freeze({
      active: false,
      tier: 'off',
      reason: 'query-off',
      budget: null,
    });
  }
  if (queryToggle === true) {
    return Object.freeze({
      active: true,
      tier: 'field-lite',
      reason: 'query',
      budget: FIELD_LITE_BUDGET,
    });
  }

  const storedToggle = parseBoolParam(
    readStorage(storage, FIELD_LITE_STORAGE_KEY),
  );
  if (storedToggle === false) {
    return Object.freeze({
      active: false,
      tier: 'off',
      reason: 'storage-off',
      budget: null,
    });
  }
  if (storedToggle === true) {
    return Object.freeze({
      active: true,
      tier: 'field-lite',
      reason: 'storage',
      budget: FIELD_LITE_BUDGET,
    });
  }

  const conn = nav?.connection;
  if (conn?.saveData === true) {
    return Object.freeze({
      active: true,
      tier: 'field-lite',
      reason: 'save-data',
      budget: FIELD_LITE_BUDGET,
    });
  }
  if (
    typeof conn?.effectiveType === 'string' &&
    SLOW_NETWORK_TYPES.has(conn.effectiveType.toLowerCase())
  ) {
    return Object.freeze({
      active: true,
      tier: 'field-lite',
      reason: 'slow-network',
      budget: FIELD_LITE_BUDGET,
    });
  }

  const deviceMemory = nav?.deviceMemory;
  if (Number.isFinite(deviceMemory) && deviceMemory <= 4) {
    return Object.freeze({
      active: true,
      tier: 'field-lite',
      reason: 'low-memory',
      budget: FIELD_LITE_BUDGET,
    });
  }

  const media = (q) =>
    typeof matchMedia === 'function' && matchMedia(q)?.matches === true;
  const touchOnly = media('(pointer: coarse)') && !media('(any-pointer: fine)');
  if (touchOnly) {
    return Object.freeze({
      active: true,
      tier: 'mobile-lite',
      reason: 'constrained-mobile',
      budget: MOBILE_LITE_BUDGET,
    });
  }

  return Object.freeze({
    active: false,
    tier: 'off',
    reason: 'default',
    budget: null,
  });
}

/**
 * Scale a periodic layer polling interval according to the active Field Lite
 * budget. Returns `intervalMs` untouched when inactive or non-positive.
 */
export function scaleFieldLitePollInterval(
  intervalMs,
  state = detectFieldLite(),
) {
  const numeric = Number(intervalMs);
  if (!Number.isFinite(numeric) || numeric <= 0) return intervalMs;
  if (!state?.active || !state.budget) return numeric;
  const scaled = Math.round(numeric * state.budget.pollIntervalMultiplier);
  return Math.max(state.budget.minPollIntervalMs, scaled);
}

/**
 * Apply Field Lite surface, display, and visual-effect ceilings to a
 * renderer-agnostic target descriptor and return an idempotent `restore()`
 * teardown function.
 *
 * @param {{
 *   surface?: {tileCacheSize?: number, maximumScreenSpaceError?: number, preloadAncestors?: boolean, preloadSiblings?: boolean},
 *   display?: {msaaSamples?: number, resolutionScale?: number, useBrowserRecommendedResolution?: boolean},
 *   effects?: {fog?: {enabled?: boolean}, skyAtmosphere?: {show?: boolean}, skyBox?: {show?: boolean}, sun?: {show?: boolean}, moon?: {show?: boolean}, fxaa?: {enabled?: boolean}, shadowMap?: {enabled?: boolean}},
 *   requestFrame?: () => void,
 * }} target
 * @param {ReturnType<typeof detectFieldLite>} [state]
 * @param {{devicePixelRatio?: number}} [options]
 * @returns {() => void}
 */
export function applyFieldLiteBudget(
  target,
  state = detectFieldLite(),
  { devicePixelRatio = globalThis.devicePixelRatio || 1 } = {},
) {
  if (!target || !state?.active || !state.budget) return () => {};
  const { budget } = state;
  const { surface, display, effects, requestFrame } = target;
  const restores = [];
  const patch = (obj, prop, value) => {
    if (!obj || !(prop in obj)) return;
    const prev = obj[prop];
    obj[prop] = value;
    restores.push(() => {
      obj[prop] = prev;
    });
  };

  if (surface) {
    patch(surface, 'tileCacheSize', budget.tileCacheSize);
    patch(surface, 'maximumScreenSpaceError', budget.maximumScreenSpaceError);
    patch(surface, 'preloadAncestors', budget.preloadAncestors);
    patch(surface, 'preloadSiblings', budget.preloadSiblings);
  }
  if (display) {
    patch(display, 'msaaSamples', budget.msaaSamples);
    const dpr = Math.max(1, Number(devicePixelRatio) || 1);
    if (budget.pixelRatioCap > 0) {
      const cappedScale = Math.min(1, budget.pixelRatioCap / dpr);
      patch(display, 'useBrowserRecommendedResolution', false);
      patch(display, 'resolutionScale', cappedScale);
    }
  }
  if (effects && budget.deferHeavyVisualPasses) {
    if (effects.fog) patch(effects.fog, 'enabled', false);
    if (effects.skyAtmosphere) patch(effects.skyAtmosphere, 'show', false);
    if (effects.skyBox) patch(effects.skyBox, 'show', false);
    if (effects.sun) patch(effects.sun, 'show', false);
    if (effects.moon) patch(effects.moon, 'show', false);
    if (effects.fxaa) patch(effects.fxaa, 'enabled', false);
    if (effects.shadowMap) patch(effects.shadowMap, 'enabled', false);
  }
  requestFrame?.();

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    while (restores.length) {
      try {
        restores.pop()();
      } catch {
        // Ignore teardown errors on already-disposed surfaces.
      }
    }
    try {
      requestFrame?.();
    } catch {
      // Ignore disposed surface.
    }
  };
}

/**
 * Activate Field Lite DOM markers, optional render budget target, and lifecycle
 * events. Returns an idempotent teardown callback that restores prior state.
 */
export function activateFieldLite({
  document: doc = globalThis.document,
  window: win = globalThis.window,
  target = null,
  state = detectFieldLite({
    search: win?.location?.search ?? globalThis.location?.search ?? '',
    navigator: win?.navigator ?? globalThis.navigator,
    matchMedia: win?.matchMedia ?? globalThis.matchMedia,
    storage: win?.localStorage ?? globalThis.localStorage,
  }),
} = {}) {
  if (!state?.active) {
    return Object.freeze({
      state,
      deactivate() {},
    });
  }

  const root = doc?.documentElement;
  const prevLite = root?.dataset?.fieldLite;
  const prevTier = root?.dataset?.fieldLiteTier;
  if (root?.dataset) {
    root.dataset.fieldLite = '1';
    root.dataset.fieldLiteTier = state.tier;
  }

  const restoreTarget = applyFieldLiteBudget(target, state, {
    devicePixelRatio: win?.devicePixelRatio ?? globalThis.devicePixelRatio ?? 1,
  });

  if (
    typeof win?.dispatchEvent === 'function' &&
    typeof CustomEvent === 'function'
  ) {
    win.dispatchEvent(
      new CustomEvent('gev:field-lite-changed', {
        detail: { active: true, tier: state.tier, reason: state.reason },
      }),
    );
  }

  let deactivated = false;
  const deactivate = () => {
    if (deactivated) return;
    deactivated = true;
    restoreTarget();
    if (root?.dataset) {
      if (prevLite === undefined) delete root.dataset.fieldLite;
      else root.dataset.fieldLite = prevLite;
      if (prevTier === undefined) delete root.dataset.fieldLiteTier;
      else root.dataset.fieldLiteTier = prevTier;
    }
    if (
      typeof win?.dispatchEvent === 'function' &&
      typeof CustomEvent === 'function'
    ) {
      win.dispatchEvent(
        new CustomEvent('gev:field-lite-changed', {
          detail: { active: false, tier: 'off', reason: 'deactivated' },
        }),
      );
    }
  };

  return Object.freeze({ state, deactivate });
}
