/* global self, caches, fetch, Response, Request, URL */
/**
 * God's Eye View — Production Offline-First Service Worker.
 *
 * Strictly same-origin so live external telemetry, embeds, and API streams
 * are never intercepted or altered.
 *
 * Cache strategies:
 * - Navigation / App Shell (`/`, `/index.html`, `/style.*.css`, `/logo.svg`,
 *   `/manifest.webmanifest`, `/icons/*`): Stale-While-Revalidate with
 *   query-stripped shell matching (`/` serves `/?seed=...`, `/?fieldLite=1`)
 *   and offline fallback.
 * - Content-hashed immutable bundles (`/assets/*`): Cache-First.
 * - Engine runtime assets (`/cesium/*`: JS, Workers, Assets, Textures,
 *   Widgets): Stale-While-Revalidate.
 * - Offline humanitarian packets (`/hum-relief/*`): Cache-First with
 *   background refresh and structured offline JSON fallback.
 * - Other same-origin static files (`/sprites/*`, `/models/*`, `/events/*`):
 *   Stale-While-Revalidate with bounded LRU eviction.
 *
 * Strict bypass (never intercepted):
 * - Non-GET requests, Range requests, `/api/*`, `/sw.js`, `/sw-manifest.json`,
 *   `/panel/*`, Server-Sent Events (`text/event-stream`), non-HTTP(S) schemes,
 *   and all cross-origin requests.
 */

const CACHE_PREFIX = 'gev-';
const DEFAULT_VERSION = 'v1';
const MANIFEST_URL = '/sw-manifest.json';
const MAX_RUNTIME_ENTRIES = 160;
const FALLBACK_SHELL_URLS = [
  '/',
  '/style.critical.css',
  '/style.deferred.css',
  '/logo.svg',
  '/manifest.webmanifest',
  '/cesium/Assets/Textures/NaturalEarthII/0/0/0.jpg',
  '/cesium/Assets/Textures/NaturalEarthII/0/1/0.jpg',
];

let activeVersion = DEFAULT_VERSION;

function cacheNamesFor(version) {
  const v = String(version || DEFAULT_VERSION);
  return {
    shell: `${CACHE_PREFIX}shell-${v}`,
    assets: `${CACHE_PREFIX}assets-${v}`,
    cesium: `${CACHE_PREFIX}cesium-${v}`,
    humRelief: `${CACHE_PREFIX}hum-relief-${v}`,
    runtime: `${CACHE_PREFIX}runtime-${v}`,
  };
}

function isBypassRequest(request, origin) {
  if (!request || request.method !== 'GET') return true;
  if (request.headers?.has?.('range')) return true;
  const accept = request.headers?.get?.('accept') || '';
  if (accept.includes('text/event-stream')) return true;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return true;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true;
  if (url.origin !== origin) return true;

  const p = url.pathname;
  if (
    p === '/sw.js' ||
    p === MANIFEST_URL ||
    p === '/api' ||
    p.startsWith('/api/') ||
    p.startsWith('/api.') ||
    p.startsWith('/panel/')
  ) {
    return true;
  }
  return false;
}

function classifyRequest(request) {
  const url = new URL(request.url);
  const p = url.pathname;
  if (request.mode === 'navigate' || p === '/' || p === '/index.html') {
    return { bucket: 'shell', strategy: 'swr-nav', cacheKey: '/' };
  }
  if (p.startsWith('/assets/')) {
    return {
      bucket: 'assets',
      strategy: 'cache-first',
      cacheKey: url.pathname,
    };
  }
  if (p.startsWith('/cesium/')) {
    return { bucket: 'cesium', strategy: 'swr', cacheKey: url.pathname };
  }
  if (p.startsWith('/hum-relief/')) {
    return {
      bucket: 'humRelief',
      strategy: 'cache-first-swr',
      cacheKey: url.pathname + url.search,
    };
  }
  if (
    p === '/style.critical.css' ||
    p === '/style.deferred.css' ||
    p === '/logo.svg' ||
    p === '/manifest.webmanifest' ||
    p.startsWith('/icons/')
  ) {
    return { bucket: 'shell', strategy: 'swr', cacheKey: url.pathname };
  }
  return {
    bucket: 'runtime',
    strategy: 'swr',
    cacheKey: url.pathname + url.search,
  };
}

function isCacheableResponse(response) {
  if (!response || !response.ok) return false;
  if (response.status === 206) return false;
  return true;
}

async function trimCache(cache, maxEntries) {
  try {
    const keys = await cache.keys();
    if (keys.length <= maxEntries) return;
    const excess = keys.length - maxEntries;
    await Promise.all(keys.slice(0, excess).map((key) => cache.delete(key)));
  } catch {
    // Best-effort LRU trim.
  }
}

async function loadManifest() {
  try {
    const res = await fetch(MANIFEST_URL, { cache: 'no-cache' });
    if (!res.ok) return null;
    const data = await res.json();
    if (data && typeof data === 'object') {
      if (typeof data.version === 'string' && data.version) {
        activeVersion = data.version;
      }
      return data;
    }
  } catch {
    // Offline or no build manifest.
  }
  return null;
}

async function resolveActiveVersion() {
  if (activeVersion !== DEFAULT_VERSION) return activeVersion;
  try {
    const existing = await caches.keys();
    const shell = existing.find((name) =>
      name.startsWith(`${CACHE_PREFIX}shell-`),
    );
    if (shell) {
      activeVersion =
        shell.slice(`${CACHE_PREFIX}shell-`.length) || DEFAULT_VERSION;
    }
  } catch {
    // Ignore storage enumeration failure.
  }
  return activeVersion;
}

async function precacheBucket(cacheName, urls) {
  if (!Array.isArray(urls) || !urls.length) return;
  const cache = await caches.open(cacheName);
  const unique = [
    ...new Set(urls.filter((u) => typeof u === 'string' && u.startsWith('/'))),
  ];
  await Promise.allSettled(
    unique.map(async (url) => {
      try {
        const hit = await cache.match(url);
        if (hit) return;
        const fullUrl = new URL(url, self.location.origin).href;
        const response = await fetch(
          new Request(fullUrl, { cache: 'default' }),
        );
        if (isCacheableResponse(response)) {
          await cache.put(url, response.clone());
        }
      } catch {
        // Individual asset miss must never abort SW install.
      }
    }),
  );
}

async function evictOldCaches(version) {
  const keep = new Set(Object.values(cacheNamesFor(version)));
  const names = await caches.keys();
  const removed = [];
  await Promise.all(
    names.map(async (name) => {
      if (name.startsWith(CACHE_PREFIX) && !keep.has(name)) {
        await caches.delete(name);
        removed.push(name);
      }
    }),
  );
  return removed;
}

async function purgeAllCaches() {
  const names = await caches.keys();
  await Promise.all(
    names
      .filter((name) => name.startsWith(CACHE_PREFIX))
      .map((name) => caches.delete(name)),
  );
}

async function warmUrls(urls, origin) {
  if (!Array.isArray(urls) || !urls.length) return;
  const version = await resolveActiveVersion();
  const names = cacheNamesFor(version);
  const groups = new Map();
  for (const raw of urls) {
    if (typeof raw !== 'string') continue;
    let req;
    try {
      req = new Request(raw);
    } catch {
      continue;
    }
    if (isBypassRequest(req, origin)) continue;
    const { bucket, cacheKey } = classifyRequest(req);
    const cacheName = names[bucket];
    if (!groups.has(cacheName)) groups.set(cacheName, []);
    groups.get(cacheName).push({ url: req.url, cacheKey });
  }
  await Promise.allSettled(
    [...groups.entries()].map(async ([cacheName, entries]) => {
      const cache = await caches.open(cacheName);
      await Promise.allSettled(
        entries.map(async ({ url, cacheKey }) => {
          const hit = await cache.match(cacheKey);
          if (hit) return;
          const res = await fetch(new Request(url, { cache: 'default' }));
          if (isCacheableResponse(res)) {
            await cache.put(cacheKey, res.clone());
          }
        }),
      );
      if (cacheName === names.runtime) {
        await trimCache(cache, MAX_RUNTIME_ENTRIES);
      }
    }),
  );
}

async function handleFetch(event) {
  const { request } = event;
  const version = await resolveActiveVersion();
  const names = cacheNamesFor(version);
  const { bucket, strategy, cacheKey } = classifyRequest(request);
  const cacheName = names[bucket];
  const cache = await caches.open(cacheName);

  const revalidate = async () => {
    try {
      const fetchTarget =
        strategy === 'swr-nav'
          ? new URL('/', self.location.origin).href
          : request;
      const networkResponse = await fetch(fetchTarget);
      if (isCacheableResponse(networkResponse)) {
        await cache.put(cacheKey, networkResponse.clone());
        if (bucket === 'runtime') {
          await trimCache(cache, MAX_RUNTIME_ENTRIES);
        }
      }
      return networkResponse;
    } catch {
      return null;
    }
  };

  if (strategy === 'cache-first') {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
    const fresh = await revalidate();
    if (fresh) return fresh;
    return new Response('Offline asset unavailable', {
      status: 503,
      statusText: 'Service Unavailable',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  if (strategy === 'cache-first-swr') {
    const cached = await cache.match(cacheKey);
    if (cached) {
      event.waitUntil(revalidate());
      return cached;
    }
    const fresh = await revalidate();
    if (fresh) return fresh;
    return new Response(
      JSON.stringify({
        offline: true,
        error: 'Humanitarian relief packet not cached locally',
        path: cacheKey,
      }),
      {
        status: 503,
        statusText: 'Service Unavailable',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      },
    );
  }

  // swr / swr-nav
  const cached = await cache.match(cacheKey);
  if (cached) {
    event.waitUntil(revalidate());
    return cached;
  }

  const fresh = await revalidate();
  if (fresh) return fresh;

  if (strategy === 'swr-nav') {
    const shellFallback =
      (await cache.match('/')) || (await cache.match('/index.html'));
    if (shellFallback) return shellFallback;
    return new Response(
      '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Gods Eye View — Offline</title></head><body style="background:#0a0a0f;color:#e2e8f0;font-family:sans-serif;padding:2rem"><h1>Offline</h1><p>Cached globe assets are not yet available on this device.</p></body></html>',
      {
        status: 503,
        statusText: 'Service Unavailable',
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      },
    );
  }

  return new Response('', {
    status: 503,
    statusText: 'Offline',
  });
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const manifest = await loadManifest();
      const names = cacheNamesFor(activeVersion);
      if (manifest) {
        await Promise.all([
          precacheBucket(names.shell, manifest.shell || FALLBACK_SHELL_URLS),
          precacheBucket(names.assets, manifest.assets || []),
          precacheBucket(names.cesium, manifest.cesium || []),
          precacheBucket(names.humRelief, manifest.humRelief || []),
        ]);
      } else {
        await precacheBucket(names.shell, FALLBACK_SHELL_URLS);
      }
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const version = await resolveActiveVersion();
      await evictOldCaches(version);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  if (isBypassRequest(event.request, self.location.origin)) return;
  event.respondWith(handleFetch(event));
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }
  if (data.type === 'WARM_CACHE' && Array.isArray(data.urls)) {
    event.waitUntil(warmUrls(data.urls, self.location.origin));
    return;
  }
  if (data.type === 'PURGE_CACHES') {
    event.waitUntil(purgeAllCaches());
  }
});
