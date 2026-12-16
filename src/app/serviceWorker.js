/**
 * @module app/serviceWorker
 * @description CSP-safe registration, opt-out, and cache-warming bridge for
 * the standalone offline-first Service Worker (`/sw.js`).
 *
 * Opt-out paths (for dev, debugging, or restricted deployments):
 * - Automatic in Vite dev mode (`import.meta.env.DEV`) unless `?sw=1` is set.
 * - Query parameters: `?sw=0`, `?sw=false`, or `?nosw=1`.
 * - Persistent storage flag: `localStorage.setItem("gev:sw:disabled", "1")`.
 * - Embedded panel build (`BASE_URL === "/panel/"`).
 */

export const SW_DISABLED_STORAGE_KEY = 'gev:sw:disabled';
export const DEFAULT_SW_URL = '/sw.js';
export const DEFAULT_SW_SCOPE = '/';

function readStorageFlag(storage, key) {
  try {
    return storage?.getItem?.(key) ?? null;
  } catch {
    return null;
  }
}

function isSecureOrigin(loc) {
  if (!loc) return false;
  if (loc.protocol === 'https:') return true;
  return (
    loc.protocol === 'http:' &&
    (loc.hostname === 'localhost' ||
      loc.hostname === '127.0.0.1' ||
      loc.hostname === '[::1]')
  );
}

/**
 * Decide whether the offline-first Service Worker should register in this
 * runtime context.
 * @param {object} [options]
 * @returns {{enabled: boolean, reason: string, unregister: boolean}}
 */
export function shouldRegisterServiceWorker({
  env = import.meta.env ?? {},
  location: loc = globalThis.location,
  storage = globalThis.localStorage,
  navigator: nav = globalThis.navigator,
} = {}) {
  if (!nav || !('serviceWorker' in nav) || !nav.serviceWorker) {
    return Object.freeze({
      enabled: false,
      reason: 'unsupported',
      unregister: false,
    });
  }
  if (env.BASE_URL === '/panel/') {
    return Object.freeze({
      enabled: false,
      reason: 'panel-build',
      unregister: false,
    });
  }
  const params = new URLSearchParams(loc?.search ?? '');
  const swParam = (params.get('sw') ?? '').trim().toLowerCase();
  const noswParam = (params.get('nosw') ?? '').trim().toLowerCase();
  if (
    swParam === '0' ||
    swParam === 'false' ||
    swParam === 'off' ||
    noswParam === '1' ||
    noswParam === 'true'
  ) {
    return Object.freeze({
      enabled: false,
      reason: 'query-opt-out',
      unregister: true,
    });
  }
  if (readStorageFlag(storage, SW_DISABLED_STORAGE_KEY) === '1') {
    return Object.freeze({
      enabled: false,
      reason: 'storage-opt-out',
      unregister: true,
    });
  }
  const forceEnable = swParam === '1' || swParam === 'true';
  if (env.DEV && !forceEnable) {
    return Object.freeze({
      enabled: false,
      reason: 'dev-mode',
      unregister: false,
    });
  }
  if (!isSecureOrigin(loc)) {
    return Object.freeze({
      enabled: false,
      reason: 'insecure-origin',
      unregister: false,
    });
  }
  return Object.freeze({
    enabled: true,
    reason: forceEnable ? 'query-opt-in' : 'production',
    unregister: false,
  });
}

/**
 * Collect already-loaded same-origin static URLs from the Performance timeline
 * so an active Service Worker can warm its offline buckets without guessing
 * runtime-split chunk paths.
 * @param {Performance} [perf]
 * @param {string} [origin]
 * @returns {string[]}
 */
export function collectWarmCacheUrls(
  perf = globalThis.performance,
  origin = globalThis.location?.origin ?? '',
) {
  if (!origin || typeof perf?.getEntriesByType !== 'function') return [];
  const entries = perf.getEntriesByType('resource') ?? [];
  const urls = new Set();
  for (const entry of entries) {
    const raw = entry?.name;
    if (typeof raw !== 'string') continue;
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      continue;
    }
    if (parsed.origin !== origin) continue;
    const p = parsed.pathname;
    if (
      p === '/sw.js' ||
      p === '/sw-manifest.json' ||
      p === '/api' ||
      p.startsWith('/api/') ||
      p.startsWith('/panel/')
    ) {
      continue;
    }
    if (
      p.startsWith('/assets/') ||
      p.startsWith('/hum-relief/') ||
      p.startsWith('/icons/') ||
      p.startsWith('/sprites/') ||
      p === '/style.critical.css' ||
      p === '/style.deferred.css' ||
      p === '/logo.svg' ||
      p === '/manifest.webmanifest' ||
      /^\/[^/]+\/(?:Workers|Assets|Widgets)\//.test(p)
    ) {
      urls.add(parsed.href);
    }
  }
  return [...urls];
}

/**
 * Unregister any active Service Workers on this origin and optionally purge
 * `gev-*` CacheStorage buckets.
 */
export async function unregisterAppServiceWorker({
  navigator: nav = globalThis.navigator,
  caches: cacheStorage = globalThis.caches,
  purgeCaches = false,
} = {}) {
  let unregistered = 0;
  try {
    const registrations = await nav?.serviceWorker?.getRegistrations?.();
    if (Array.isArray(registrations)) {
      for (const reg of registrations) {
        if (await reg.unregister()) unregistered += 1;
      }
    }
  } catch {
    // Best-effort teardown.
  }
  let purged = 0;
  if (purgeCaches && typeof cacheStorage?.keys === 'function') {
    try {
      const keys = await cacheStorage.keys();
      for (const key of keys) {
        if (key.startsWith('gev-')) {
          await cacheStorage.delete(key);
          purged += 1;
        }
      }
    } catch {
      // Ignore storage access errors.
    }
  }
  return Object.freeze({ unregistered, purged });
}

/**
 * Register the standalone offline-first Service Worker when enabled, or clean
 * up existing registrations when explicitly opted out. Never throws on browser
 * environments that block Service Workers.
 */
export async function registerAppServiceWorker({
  env = import.meta.env ?? {},
  location: loc = globalThis.location,
  storage = globalThis.localStorage,
  navigator: nav = globalThis.navigator,
  performance: perf = globalThis.performance,
  caches: cacheStorage = globalThis.caches,
  swUrl = DEFAULT_SW_URL,
  scope = DEFAULT_SW_SCOPE,
} = {}) {
  const decision = shouldRegisterServiceWorker({
    env,
    location: loc,
    storage,
    navigator: nav,
  });
  if (!decision.enabled) {
    if (decision.unregister) {
      await unregisterAppServiceWorker({
        navigator: nav,
        caches: cacheStorage,
        purgeCaches: true,
      });
    }
    return Object.freeze({
      registered: false,
      reason: decision.reason,
      registration: null,
    });
  }

  try {
    const registration = await nav.serviceWorker.register(swUrl, {
      scope,
      updateViaCache: 'none',
    });
    const postWarm = () => {
      const worker =
        nav.serviceWorker.controller ||
        registration.active ||
        registration.waiting ||
        registration.installing;
      if (!worker || typeof worker.postMessage !== 'function') return;
      const urls = collectWarmCacheUrls(perf, loc?.origin);
      if (urls.length) {
        worker.postMessage({ type: 'WARM_CACHE', urls });
      }
    };
    if (registration.active || nav.serviceWorker.controller) {
      postWarm();
    } else if (nav.serviceWorker.ready) {
      void Promise.resolve(nav.serviceWorker.ready)
        .then(postWarm)
        .catch(() => {});
    }
    return Object.freeze({
      registered: true,
      reason: decision.reason,
      registration,
    });
  } catch {
    return Object.freeze({
      registered: false,
      reason: 'registration-failed',
      registration: null,
    });
  }
}
