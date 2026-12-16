import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {
  SW_DISABLED_STORAGE_KEY,
  collectWarmCacheUrls,
  registerAppServiceWorker,
  shouldRegisterServiceWorker,
  unregisterAppServiceWorker,
} from './serviceWorker.js';
import {
  cacheControlFor,
  writeServiceWorkerManifest,
} from '../../build/delivery.js';

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function createFakeCaches(seed = {}) {
  const buckets = new Map();
  for (const [name, entries] of Object.entries(seed)) {
    buckets.set(name, new Map(Object.entries(entries)));
  }
  const open = async (name) => {
    if (!buckets.has(name)) buckets.set(name, new Map());
    const store = buckets.get(name);
    return {
      match: async (key) => {
        const k = typeof key === 'string' ? key : key.url;
        const found = store.get(k);
        return found ? found.clone() : undefined;
      },
      put: async (key, value) => {
        const k = typeof key === 'string' ? key : key.url;
        store.set(k, value.clone());
      },
      keys: async () =>
        [...store.keys()].map(
          (url) => new Request(new URL(url, 'https://gev.example').href),
        ),
      delete: async (key) => {
        const k = typeof key === 'string' ? key : new URL(key.url).pathname;
        return store.delete(k) || store.delete(key.url);
      },
    };
  };
  return {
    buckets,
    open,
    keys: async () => [...buckets.keys()],
    delete: async (name) => buckets.delete(name),
  };
}

function loadSwSandbox({
  origin = 'https://gev.example',
  fetchImpl,
  seedCaches = {},
} = {}) {
  const swPath = new URL('../../public/sw.js', import.meta.url);
  const code = readFileSync(swPath, 'utf8');
  const listeners = new Map();
  const fakeCaches = createFakeCaches(seedCaches);
  let skipWaitingCalled = 0;
  let claimCalled = 0;
  const selfObj = {
    location: new URL(`${origin}/sw.js`),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    skipWaiting: async () => {
      skipWaitingCalled += 1;
    },
    clients: {
      claim: async () => {
        claimCalled += 1;
      },
    },
  };
  const sandbox = {
    self: selfObj,
    caches: fakeCaches,
    fetch: fetchImpl,
    Response,
    Request,
    URL,
    Headers,
    Promise,
    Set,
    Map,
  };
  vm.runInNewContext(code, sandbox, { filename: 'public/sw.js' });

  async function dispatchLifecycle(type) {
    const waits = [];
    for (const fn of listeners.get(type) ?? []) {
      fn({ waitUntil: (p) => waits.push(Promise.resolve(p)) });
    }
    await Promise.all(waits);
  }

  async function dispatchFetch(request) {
    let responded = null;
    const waits = [];
    for (const fn of listeners.get('fetch') ?? []) {
      fn({
        request,
        respondWith: (p) => {
          responded = Promise.resolve(p);
        },
        waitUntil: (p) => waits.push(Promise.resolve(p)),
      });
    }
    const response = responded ? await responded : null;
    return {
      intercepted: responded !== null,
      response,
      waitForBackground: () => Promise.all(waits),
    };
  }

  async function dispatchMessage(data) {
    const waits = [];
    for (const fn of listeners.get('message') ?? []) {
      fn({ data, waitUntil: (p) => waits.push(Promise.resolve(p)) });
    }
    await Promise.all(waits);
  }

  return {
    fakeCaches,
    dispatchLifecycle,
    dispatchFetch,
    dispatchMessage,
    stats: () => ({ skipWaitingCalled, claimCalled }),
  };
}

test('shouldRegisterServiceWorker enforces production defaults and dev/debug opt-out', () => {
  const nav = { serviceWorker: { register: async () => ({}) } };
  const prod = { DEV: false, BASE_URL: '/' };
  const dev = { DEV: true, BASE_URL: '/' };

  assert.equal(
    shouldRegisterServiceWorker({
      env: prod,
      location: new URL('https://gev.example/'),
      storage: makeStorage(),
      navigator: nav,
    }).enabled,
    true,
  );
  assert.equal(
    shouldRegisterServiceWorker({
      env: prod,
      location: new URL('http://127.0.0.1:4173/'),
      storage: makeStorage(),
      navigator: nav,
    }).enabled,
    true,
  );
  // Dev mode disabled by default, opt-in via ?sw=1
  const devOff = shouldRegisterServiceWorker({
    env: dev,
    location: new URL('http://localhost:5173/'),
    storage: makeStorage(),
    navigator: nav,
  });
  assert.equal(devOff.enabled, false);
  assert.equal(devOff.reason, 'dev-mode');
  assert.equal(
    shouldRegisterServiceWorker({
      env: dev,
      location: new URL('http://localhost:5173/?sw=1'),
      storage: makeStorage(),
      navigator: nav,
    }).enabled,
    true,
  );
  // Query opt-out sets unregister=true
  for (const q of ['?sw=0', '?nosw=1', '?sw=false']) {
    const decision = shouldRegisterServiceWorker({
      env: prod,
      location: new URL(`https://gev.example/${q}`),
      storage: makeStorage(),
      navigator: nav,
    });
    assert.equal(decision.enabled, false);
    assert.equal(decision.unregister, true);
  }
  // Storage opt-out sets unregister=true
  const storageOff = shouldRegisterServiceWorker({
    env: prod,
    location: new URL('https://gev.example/'),
    storage: makeStorage({ [SW_DISABLED_STORAGE_KEY]: '1' }),
    navigator: nav,
  });
  assert.equal(storageOff.enabled, false);
  assert.equal(storageOff.unregister, true);
  // Panel build & insecure HTTP origin disabled
  assert.equal(
    shouldRegisterServiceWorker({
      env: { DEV: false, BASE_URL: '/panel/' },
      location: new URL('https://gev.example/panel/'),
      storage: makeStorage(),
      navigator: nav,
    }).enabled,
    false,
  );
  assert.equal(
    shouldRegisterServiceWorker({
      env: prod,
      location: new URL('http://192.168.1.50:4173/'),
      storage: makeStorage(),
      navigator: nav,
    }).enabled,
    false,
  );
});

test('collectWarmCacheUrls includes static app/relief/engine assets and excludes API and foreign origins', () => {
  const perf = {
    getEntriesByType: () => [
      { name: 'https://gev.example/assets/index-abc.js' },
      { name: 'https://gev.example/hum-relief/field-lite-manifest.json' },
      {
        name: 'https://gev.example/cesium/Assets/Textures/NaturalEarthII/0/0/0.jpg',
      },
      { name: 'https://gev.example/style.critical.css' },
      { name: 'https://gev.example/api/flights' },
      { name: 'https://gev.example/sw.js' },
      { name: 'https://third-party.example/assets/x.js' },
    ],
  };
  const urls = collectWarmCacheUrls(perf, 'https://gev.example');
  assert.deepEqual(urls, [
    'https://gev.example/assets/index-abc.js',
    'https://gev.example/hum-relief/field-lite-manifest.json',
    'https://gev.example/cesium/Assets/Textures/NaturalEarthII/0/0/0.jpg',
    'https://gev.example/style.critical.css',
  ]);
});

test('registerAppServiceWorker registers, posts WARM_CACHE, and cleans up on opt-out', async () => {
  const posted = [];
  let unregistered = 0;
  const registration = {
    active: { postMessage: (msg) => posted.push(msg) },
    unregister: async () => {
      unregistered += 1;
      return true;
    },
  };
  let registerArgs = null;
  const nav = {
    serviceWorker: {
      controller: null,
      ready: Promise.resolve(registration),
      register: async (url, opts) => {
        registerArgs = { url, opts };
        return registration;
      },
      getRegistrations: async () => [registration],
    },
  };
  const perf = {
    getEntriesByType: () => [{ name: 'https://gev.example/assets/app-1.js' }],
  };
  const res = await registerAppServiceWorker({
    env: { DEV: false, BASE_URL: '/' },
    location: new URL('https://gev.example/'),
    storage: makeStorage(),
    navigator: nav,
    performance: perf,
  });
  assert.equal(res.registered, true);
  assert.deepEqual(registerArgs, {
    url: '/sw.js',
    opts: { scope: '/', updateViaCache: 'none' },
  });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].type, 'WARM_CACHE');
  assert.deepEqual(posted[0].urls, ['https://gev.example/assets/app-1.js']);

  // Opt-out unregisters and purges gev-* caches only
  const fakeCaches = createFakeCaches({
    'gev-shell-v1': {},
    'gev-assets-v1': {},
    'other-app-v1': {},
  });
  const optOut = await registerAppServiceWorker({
    env: { DEV: false, BASE_URL: '/' },
    location: new URL('https://gev.example/?sw=0'),
    storage: makeStorage(),
    navigator: nav,
    caches: fakeCaches,
  });
  assert.equal(optOut.registered, false);
  assert.equal(unregistered, 1);
  assert.deepEqual(await fakeCaches.keys(), ['other-app-v1']);

  const manual = await unregisterAppServiceWorker({
    navigator: nav,
    caches: fakeCaches,
    purgeCaches: true,
  });
  assert.equal(manual.unregistered, 1);
  assert.equal(manual.purged, 0);
});

test('public/sw.js precaches versioned buckets, evicts old versions, obeys cache strategies, and boots offline', async () => {
  const networkCalls = [];
  let offline = false;
  let cesiumBody = 'cesium-v1';
  const manifest = {
    version: 'gev-sw-v2',
    shell: ['/', '/style.critical.css'],
    assets: ['/assets/app-hash123.js'],
    cesium: ['/cesium/Widgets/widgets.css'],
    humRelief: ['/hum-relief/field-lite-manifest.json'],
  };

  const fetchImpl = async (reqOrUrl) => {
    const urlStr = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url;
    const u = new URL(urlStr, 'https://gev.example');
    networkCalls.push(u.pathname);
    if (offline) throw new TypeError('Network offline');
    if (u.pathname === '/sw-manifest.json') {
      return new Response(JSON.stringify(manifest), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.pathname === '/') {
      return new Response('<!DOCTYPE html><title>GEV</title>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    }
    if (u.pathname === '/cesium/Widgets/widgets.css') {
      return new Response(cesiumBody, {
        status: 200,
        headers: { 'Content-Type': 'text/css' },
      });
    }
    return new Response(`body:${u.pathname}`, { status: 200 });
  };

  const sw = loadSwSandbox({
    fetchImpl,
    seedCaches: {
      'gev-shell-gev-sw-v1': { '/': new Response('old-shell') },
      'gev-assets-gev-sw-v1': {},
      'unrelated-cache': { '/x': new Response('keep-me') },
    },
  });

  // 1. Install + activate evicts old gev-* caches without touching foreign caches
  await sw.dispatchLifecycle('install');
  await sw.dispatchLifecycle('activate');
  assert.equal(sw.stats().skipWaitingCalled, 1);
  assert.equal(sw.stats().claimCalled, 1);
  const keys = await sw.fakeCaches.keys();
  assert.ok(keys.includes('gev-shell-gev-sw-v2'));
  assert.ok(keys.includes('gev-assets-gev-sw-v2'));
  assert.ok(keys.includes('gev-cesium-gev-sw-v2'));
  assert.ok(keys.includes('gev-hum-relief-gev-sw-v2'));
  assert.ok(keys.includes('unrelated-cache'));
  assert.ok(!keys.includes('gev-shell-gev-sw-v1'));
  assert.ok(!keys.includes('gev-assets-gev-sw-v1'));

  // 2. Cache-First for content-hashed /assets/* (zero network calls)
  networkCalls.length = 0;
  const assetHit = await sw.dispatchFetch(
    new Request('https://gev.example/assets/app-hash123.js'),
  );
  assert.equal(assetHit.intercepted, true);
  assert.equal(await assetHit.response.text(), 'body:/assets/app-hash123.js');
  assert.deepEqual(networkCalls, []);

  // 3. Stale-While-Revalidate for /cesium/* (returns cached immediately, updates in background)
  cesiumBody = 'cesium-v2';
  const swrFirst = await sw.dispatchFetch(
    new Request('https://gev.example/cesium/Widgets/widgets.css'),
  );
  assert.equal(await swrFirst.response.text(), 'cesium-v1');
  await swrFirst.waitForBackground();
  const swrSecond = await sw.dispatchFetch(
    new Request('https://gev.example/cesium/Widgets/widgets.css'),
  );
  assert.equal(await swrSecond.response.text(), 'cesium-v2');

  // 4. Strict bypass for /api/*, POST, SSE, /sw.js, and cross-origin requests
  for (const req of [
    new Request('https://gev.example/api/flights'),
    new Request('https://gev.example/sw.js'),
    new Request('https://gev.example/assets/app-hash123.js', {
      method: 'POST',
    }),
    new Request('https://gev.example/stream', {
      headers: { Accept: 'text/event-stream' },
    }),
    new Request('https://external.example/tile/0/0/0.png'),
  ]) {
    const res = await sw.dispatchFetch(req);
    assert.equal(
      res.intercepted,
      false,
      `Expected bypass for ${req.url} (${req.method})`,
    );
  }

  // 5. Offline navigation fallback (query-stripped) + cached & uncached /hum-relief/*
  offline = true;
  const navOffline = await sw.dispatchFetch(
    new Request('https://gev.example/?fieldLite=1&seed=77'),
  );
  assert.equal(navOffline.response.status, 200);
  assert.match(await navOffline.response.text(), /<title>GEV<\/title>/);

  const reliefHit = await sw.dispatchFetch(
    new Request('https://gev.example/hum-relief/field-lite-manifest.json'),
  );
  assert.equal(reliefHit.response.status, 200);

  const reliefMiss = await sw.dispatchFetch(
    new Request('https://gev.example/hum-relief/missing-pack.json'),
  );
  assert.equal(reliefMiss.response.status, 503);
  const missJson = await reliefMiss.response.json();
  assert.equal(missJson.offline, true);
});

test('build/delivery.js cacheControlFor and writeServiceWorkerManifest handle SW and relief paths', async () => {
  assert.equal(cacheControlFor('/sw.js'), 'no-cache');
  assert.equal(cacheControlFor('/sw-manifest.json'), 'no-cache');
  assert.match(
    cacheControlFor('/hum-relief/field-lite-manifest.json'),
    /max-age=/,
  );

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'gev-sw-manifest-'));
  try {
    await mkdir(path.join(tmp, 'assets'), { recursive: true });
    await mkdir(path.join(tmp, 'hum-relief'), { recursive: true });
    await writeFile(
      path.join(tmp, 'index.html'),
      '<link rel="modulepreload" href="/assets/boot-1.js"><script type="module" src="/assets/index-1.js"></script>',
    );
    await writeFile(path.join(tmp, 'style.critical.css'), 'body{}');
    await writeFile(
      path.join(tmp, 'hum-relief', 'field-lite-manifest.json'),
      '{"id":"HUM-09"}',
    );
    const manifest = await writeServiceWorkerManifest(tmp);
    assert.match(manifest.version, /^gev-sw-[0-9a-f]{12}$/);
    assert.deepEqual(manifest.assets, [
      '/assets/boot-1.js',
      '/assets/index-1.js',
    ]);
    assert.deepEqual(manifest.humRelief, [
      '/hum-relief/field-lite-manifest.json',
    ]);
    assert.ok(manifest.shell.includes('/'));
    assert.ok(manifest.shell.includes('/style.critical.css'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
