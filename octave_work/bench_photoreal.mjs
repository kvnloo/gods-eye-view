#!/usr/bin/env node
/**
 * photoreal_8k bench: Google Photorealistic 3D Tiles streaming, Genesis vs a
 * candidate build, against a deterministic synthetic tileset.
 *
 * Each build must be made with GOOGLE_MAPS_API_KEY=bench-key so the app takes
 * its google-direct path (Cesium asks tile.googleapis.com/v1/3dtiles/root.json).
 * The interceptor answers that host with a synthetic quadtree (REPLACE refine,
 * geometricError halving per level, external sub-tilesets every 4 levels, a
 * padded glb box per tile) under a fixed latency model, and records every tile
 * request's start/end so concurrency is measured at the wire.
 *
 * Usage:
 *   node octave_work/bench_photoreal.mjs --label genesis --dist <dir> [--repo-root <dir>]
 *        [--scenario desktop|8k] [--runs N] [--compare-dist <dir>] [--reduced-motion]
 * A comparison uses N cold-context ABBA blocks on one browser/GPU.
 * First tile and settle are timestamps from completed draws; a final quiet
 * period confirms settle without contributing to its timestamp.
 * Prints one JSON object on the last stdout line.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';
import { warmUpGpu } from './gpu_warmup.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------- args ----------
const args = { label: 'run', dist: null, repoRoot: path.resolve(__dirname, '..'), scenario: 'desktop', runs: 1, shots: null, compareDist: null, reducedMotion: false };
for (let i = 2; i < process.argv.length; i += 1) {
  const a = process.argv[i];
  if (a === '--label') args.label = process.argv[++i];
  else if (a === '--dist') args.dist = path.resolve(process.argv[++i]);
  else if (a === '--repo-root') args.repoRoot = path.resolve(process.argv[++i]);
  else if (a === '--reduced-motion') args.reducedMotion = true;
  else if (a === '--compare-dist') args.compareDist = path.resolve(process.argv[++i]);
  else if (a === '--scenario') args.scenario = process.argv[++i];
  else if (a === '--runs') args.runs = Number(process.argv[++i]) || 1;
  else if (a === '--screenshot-dir') args.shots = path.resolve(process.argv[++i]);
}
if (!args.dist) throw new Error('--dist required');

const SCENARIOS = {
  // A 1080p desktop at 1x, Auto quality.
  desktop: { viewport: { width: 1920, height: 1080, deviceScaleFactor: 1 }, preset: null },
  // A 1080p-CSS window on a 4x panel (7680x4320 device pixels), Ultra.
  '8k': { viewport: { width: 1920, height: 1080, deviceScaleFactor: 4 }, preset: 'ultra' },
};
const scenario = SCENARIOS[args.scenario];
if (!scenario) throw new Error(`unknown scenario ${args.scenario}`);

// ---------- synthetic tileset ----------
const TARGET = { lat: 37.7955, lon: -122.3937 }; // waterfront, flat ground
const ALT_M = 250; // close enough that the leaf level (depth 9) is needed
const HALF_DEG = 0.16; // root tile spans 0.32 deg (~35 x 28 km)
const MAX_DEPTH = 9; // leaf ~ 70 x 55 m
const EXT_EVERY = 4; // external tileset json at depths 4 and 8
const ROOT_ERROR = 4096;
const PAD_BYTES = 40 * 1024; // a Google leaf is tens of KB; keep the wire honest
const RTT_MS = 45;
const BYTES_PER_MS = 4000; // ~32 Mbit/s per stream

const rad = (d) => (d * Math.PI) / 180;
function tileRect(z, x, y) {
  const span = (2 * HALF_DEG) / 2 ** z;
  const west = TARGET.lon - HALF_DEG + x * span;
  const south = TARGET.lat - HALF_DEG + y * span;
  return { west, south, east: west + span, north: south + span };
}
function hash(z, x, y) {
  let h = (z * 73856093) ^ (x * 19349663) ^ (y * 83492791);
  h = (h ^ (h >>> 13)) * 1274126177;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}
const heightOf = (z, x, y) => 4 + Math.round(hash(z, x, y) * 36);
function errorOf(z) {
  return z >= MAX_DEPTH ? 0 : ROOT_ERROR / 2 ** z;
}

/** A tile node; at an external boundary the parent lists a json-content stub. */
function tileNode(z, x, y, rootOfExternal = false) {
  const r = tileRect(z, x, y);
  const node = {
    boundingVolume: { region: [rad(r.west), rad(r.south), rad(r.east), rad(r.north), -10, 60] },
    geometricError: errorOf(z),
    refine: 'REPLACE',
  };
  if (z > 0 && z % EXT_EVERY === 0 && !rootOfExternal) {
    node.content = { uri: `ext/${z}/${x}/${y}.json` };
    return node;
  }
  node.content = { uri: `glb/${z}/${x}/${y}.glb` };
  if (z < MAX_DEPTH) {
    node.children = [];
    for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) node.children.push(tileNode(z + 1, 2 * x + dx, 2 * y + dy));
  }
  return node;
}
function tilesetJson(z, x, y) {
  return JSON.stringify({
    asset: { version: '1.0' },
    geometricError: z === 0 ? ROOT_ERROR * 2 : errorOf(z - 1),
    root: tileNode(z, x, y, true),
  });
}

function enuToEcef(lon, lat) {
  const l = rad(lon);
  const p = rad(lat);
  const a = 6378137;
  const e2 = 6.69437999014e-3;
  const N = a / Math.sqrt(1 - e2 * Math.sin(p) ** 2);
  const X = N * Math.cos(p) * Math.cos(l);
  const Y = N * Math.cos(p) * Math.sin(l);
  const Z = N * (1 - e2) * Math.sin(p);
  const east = [-Math.sin(l), Math.cos(l), 0];
  const north = [-Math.sin(p) * Math.cos(l), -Math.sin(p) * Math.sin(l), Math.cos(p)];
  const up = [Math.cos(p) * Math.cos(l), Math.cos(p) * Math.sin(l), Math.sin(p)];
  // glTF is y-up: E maps (x=east, y=up, z=-north) into ECEF. Cesium then
  // applies its Y-up-to-Z-up correction (rotate +90 deg about X) on top, so
  // pre-apply the inverse to every column: (x, y, z) -> (x, z, -y).
  const fix = ([a, b, c]) => [a, c, -b];
  return [...fix(east), 0, ...fix(up), 0, ...fix(north.map((v) => -v)), 0, ...fix([X, Y, Z]), 1];
}

const glbCache = new Map();
function glb(z, x, y) {
  const key = `${z}/${x}/${y}`;
  if (glbCache.has(key)) return glbCache.get(key);
  const r = tileRect(z, x, y);
  const cx = (r.west + r.east) / 2;
  const cy = (r.south + r.north) / 2;
  const w = ((r.east - r.west) * 111320 * Math.cos(rad(cy))) / 2 * 0.92;
  const d = ((r.north - r.south) * 110540) / 2 * 0.92;
  const h = heightOf(z, x, y);
  // 24-vertex box (flat normals), x=east, y=up, z=-north
  const faces = [
    [[1, 0, 0], [[w, 0, -d], [w, h, -d], [w, h, d], [w, 0, d]]],
    [[-1, 0, 0], [[-w, 0, d], [-w, h, d], [-w, h, -d], [-w, 0, -d]]],
    [[0, 1, 0], [[-w, h, -d], [-w, h, d], [w, h, d], [w, h, -d]]],
    [[0, -1, 0], [[-w, 0, d], [-w, 0, -d], [w, 0, -d], [w, 0, d]]],
    [[0, 0, 1], [[w, 0, d], [w, h, d], [-w, h, d], [-w, 0, d]]],
    [[0, 0, -1], [[-w, 0, -d], [-w, h, -d], [w, h, -d], [w, 0, -d]]],
  ];
  const pos = new Float32Array(72);
  const nor = new Float32Array(72);
  const idx = new Uint16Array(36);
  faces.forEach(([n, quad], f) => {
    quad.forEach((v, i) => {
      pos.set(v, (f * 4 + i) * 3);
      nor.set(n, (f * 4 + i) * 3);
    });
    idx.set([f * 4, f * 4 + 1, f * 4 + 2, f * 4, f * 4 + 2, f * 4 + 3], f * 6);
  });
  const posBytes = Buffer.from(pos.buffer);
  const norBytes = Buffer.from(nor.buffer);
  const idxBytes = Buffer.from(idx.buffer);
  const pad = Buffer.alloc(PAD_BYTES, z * 31 + 7);
  const bin = Buffer.concat([posBytes, norBytes, idxBytes, pad]);
  const shade = 0.25 + 0.75 * (z / MAX_DEPTH);
  const gltf = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, matrix: enuToEcef(cx, cy) }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [shade, 0.55 + 0.3 * hash(z, x, y), 1 - shade * 0.7, 1], metallicFactor: 0, roughnessFactor: 1 } }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBytes.length, target: 34962 },
      { buffer: 0, byteOffset: posBytes.length, byteLength: norBytes.length, target: 34962 },
      { buffer: 0, byteOffset: posBytes.length + norBytes.length, byteLength: idxBytes.length, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 24, type: 'VEC3', min: [-w, 0, -d], max: [w, h, d] },
      { bufferView: 1, componentType: 5126, count: 24, type: 'VEC3' },
      { bufferView: 2, componentType: 5123, count: 36, type: 'SCALAR' },
    ],
  };
  let json = Buffer.from(JSON.stringify(gltf));
  if (json.length % 4) json = Buffer.concat([json, Buffer.alloc(4 - (json.length % 4), 0x20)]);
  let binPadded = bin;
  if (bin.length % 4) binPadded = Buffer.concat([bin, Buffer.alloc(4 - (bin.length % 4))]);
  const total = 12 + 8 + json.length + 8 + binPadded.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(total, 8);
  const jh = Buffer.alloc(8);
  jh.writeUInt32LE(json.length, 0);
  jh.writeUInt32LE(0x4e4f534a, 4);
  const bh = Buffer.alloc(8);
  bh.writeUInt32LE(binPadded.length, 0);
  bh.writeUInt32LE(0x004e4942, 4);
  const out = Buffer.concat([header, jh, json, bh, binPadded]);
  glbCache.set(key, out);
  return out;
}

// ---------- helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (xs, p) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const round = (v, d = 1) => (v === null || v === undefined ? null : Number(v.toFixed(d)));
async function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}
function startPreview(repoRoot, dist, port) {
  const viteBin = path.join(repoRoot, 'node_modules', '.bin', 'vite');
  const child = spawn(viteBin, ['preview', '--bypass-lock', '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--outDir', dist], {
    cwd: repoRoot,
    env: { ...process.env, NODE_ENV: 'production' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.pipe(process.stderr, { end: false });
  return {
    async stop() {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      await Promise.race([new Promise((r) => child.once('exit', r)), sleep(3000)]);
      try {
        child.kill('SIGKILL');
      } catch {}
    },
  };
}
async function waitForServer(url, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await sleep(200);
  }
  throw new Error('preview did not start');
}

const PNG_1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

// ---------- one run ----------
async function runOnce(browser, baseUrl) {
  const context = await browser.createBrowserContext();
  try {
    return await measurePage(await context.newPage(), baseUrl);
  } finally {
    if (browser.connected) await context.close().catch(() => {});
  }
}

async function measurePage(page, baseUrl) {
  await page.setViewport(scenario.viewport);
  if (args.reducedMotion)
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  const errors = [];
  const redact = (value) => String(value).replace(/([?&](?:key|token|session)=)[^\s&#]+/gi, '$1[redacted]');
  page.on('pageerror', (error) => errors.push({ type: 'page', message: redact(error.message) }));
  page.on('response', (response) => {
    if (response.status() >= 400)
      errors.push({ type: 'http', message: redact(response.url()), status: response.status() });
  });
  page.on('console', (message) => {
    if (message.type() === 'error')
      errors.push({ type: 'console', message: redact(message.text()) });
  });
  const cdp = await page.createCDPSession();
  const t0 = { wall: 0 };
  const tiles = []; // {kind, depth, start, end, bytes}
  let inflight = 0;
  let peak = 0;
  let firstRootAt = null;
  let interceptionFailures = 0;
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: 'https://*' }, { urlPattern: 'http://*' }] });
  cdp.on('Fetch.requestPaused', async (ev) => {
    const u = new URL(ev.request.url);
    try {
      if (ev.request.method === 'OPTIONS' && u.origin !== baseUrl) {
        const headers = ev.request.headers;
        await cdp.send('Fetch.fulfillRequest', {
          requestId: ev.requestId,
          responseCode: 204,
          responseHeaders: [
            { name: 'Access-Control-Allow-Origin', value: '*' },
            { name: 'Access-Control-Allow-Methods', value: 'GET, HEAD, POST, OPTIONS' },
            {
              name: 'Access-Control-Allow-Headers',
              value: headers['Access-Control-Request-Headers'] ?? headers['access-control-request-headers'] ?? '*',
            },
          ],
        });
        return;
      }
      // Provider settings are dev-only, and weather is external to tile
      // streaming. Empty them without changing the app's offline fallback.
      if (u.origin === baseUrl && ['/api/setup/status', '/api/weather-effects'].includes(u.pathname)) {
        await cdp.send('Fetch.fulfillRequest', { requestId: ev.requestId, responseCode: 204 });
        return;
      }
      if (u.origin === baseUrl && u.pathname === '/favicon.ico') {
        await cdp.send('Fetch.fulfillRequest', {
          requestId: ev.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'image/png' }],
          body: PNG_1x1,
        });
        return;
      }
      if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
        await cdp.send('Fetch.continueRequest', { requestId: ev.requestId });
        return;
      }
      if (u.hostname === 'tile.googleapis.com') {
        const now = performance.now() - t0.wall;
        let body;
        let type;
        let kind;
        let depth = 0;
        let m;
        if (/\/v1\/3dtiles\/root\.json$/.test(u.pathname)) {
          body = Buffer.from(tilesetJson(0, 0, 0));
          type = 'application/json';
          kind = 'root';
          firstRootAt ??= now;
        } else if ((m = u.pathname.match(/\/ext\/(\d+)\/(\d+)\/(\d+)\.json$/))) {
          depth = Number(m[1]);
          body = Buffer.from(tilesetJson(depth, Number(m[2]), Number(m[3])));
          type = 'application/json';
          kind = 'ext';
        } else if ((m = u.pathname.match(/\/glb\/(\d+)\/(\d+)\/(\d+)\.glb$/))) {
          depth = Number(m[1]);
          body = glb(depth, Number(m[2]), Number(m[3]));
          type = 'model/gltf-binary';
          kind = 'glb';
        } else {
          await cdp.send('Fetch.fulfillRequest', { requestId: ev.requestId, responseCode: 404, responseHeaders: [{ name: 'Access-Control-Allow-Origin', value: '*' }], body: '' });
          return;
        }
        inflight += 1;
        peak = Math.max(peak, inflight);
        const rec = { kind, depth, start: now, end: null, bytes: body.length };
        tiles.push(rec);
        await sleep(RTT_MS + body.length / BYTES_PER_MS);
        inflight -= 1;
        rec.end = performance.now() - t0.wall;
        await cdp.send('Fetch.fulfillRequest', {
          requestId: ev.requestId,
          responseCode: 200,
          responseHeaders: [
            { name: 'Content-Type', value: type },
            { name: 'Access-Control-Allow-Origin', value: '*' },
            { name: 'Cache-Control', value: 'private, max-age=3600' },
          ],
          body: body.toString('base64'),
        });
        return;
      }
      // Everything else external: deterministic empties.
      const img = /\.(png|jpe?g|webp)(\?|$)/i.test(u.pathname) || u.hostname.includes('arcgisonline') || u.hostname.includes('openstreetmap');
      await cdp.send('Fetch.fulfillRequest', {
        requestId: ev.requestId,
        responseCode: 200,
        responseHeaders: [
          { name: 'Content-Type', value: img ? 'image/png' : 'application/json' },
          { name: 'Access-Control-Allow-Origin', value: '*' },
        ],
        body: img ? PNG_1x1 : Buffer.from('{}').toString('base64'),
      });
    } catch {
      interceptionFailures += 1;
      try {
        await cdp.send('Fetch.continueRequest', { requestId: ev.requestId });
      } catch {}
    }
  });

  await page.evaluateOnNewDocument(({ preset, leafDepth, destination }) => {
    try {
      if (preset) localStorage.setItem('godsEyeView.qualityPreset', preset);
      else localStorage.removeItem('godsEyeView.qualityPreset');
      // Skip first-run onboarding so nothing covers the scene.
      localStorage.setItem('godsEyeView.welcomeSeen', '1');
    } catch {}
    const probe = { events: [], firstVisible: null, firstLeaf: null, coverHidden: null, settled: null, draws: 0, tileFailures: 0 };
    document.addEventListener('DOMContentLoaded', () => {
      const cover = document.getElementById('loading-screen');
      if (!cover || cover.classList.contains('hidden')) {
        probe.coverHidden = performance.now();
        return;
      }
      const observer = new MutationObserver(() => {
        if (cover.classList.contains('hidden')) {
          probe.coverHidden = performance.now();
          observer.disconnect();
        }
      });
      observer.observe(cover, { attributeFilter: ['class'] });
    }, { once: true });
    window.__pr = probe;
    window.addEventListener('pointerup', () => {
      probe.orbitEndedAt = performance.now();
    }, { capture: true });
    const scenes = new WeakSet();
    let cesium;
    let drawn;
    let selected = [];
    let tileSetCreatedAt = null;
    let lastSize;
    const frameSizes = [];
    Object.defineProperty(window, '__CESIUM__', {
      configurable: true,
      get: () => cesium,
      set(value) {
        cesium = value;
        const { fromUrl } = value.Cesium3DTileset;
        value.Cesium3DTileset.fromUrl = async function (...args) {
          const tileset = await fromUrl.apply(this, args);
          const url = args[0]?.url ?? args[0];
          if (!String(url).includes('tile.googleapis.com')) return tileset;
          tileSetCreatedAt = performance.now();
          tileset.tileFailed.addEventListener(() => { probe.tileFailures += 1; });
          tileset.tileVisible.addEventListener((tile) => {
            drawn = tileset;
            selected.push(new URL(tile.content.url).pathname);
          });
          return tileset;
        };
        const { render } = value.Scene.prototype;
        value.Scene.prototype.render = function (...args) {
          if (!scenes.has(this)) {
            scenes.add(this);
            this.postRender.addEventListener(() => {
              probe.draws += 1;
              const canvas = this.canvas;
              const width = canvas.width;
              const height = canvas.height;
              const size = width + 'x' + height;
              const now = performance.now();
              if (probe.orbitEndedAt !== undefined) {
                probe.firstPostOrbitNativeDraw ??= width === 7680 && height === 4320 ? now : null;
              }
              if (lastSize !== size) {
                frameSizes.push({ at: now, size });
                probe.frameSizes = frameSizes;
                lastSize = size;
              }
              if (!selected.length) {
                probe.settled = null;
                return;
              }
              probe.firstVisible ??= now;
              const leaves = selected.filter((url) => url.includes('/glb/' + leafDepth + '/'));
              if (leaves.length) probe.firstLeaf ??= now;
              const atFullResolution = width === canvas.clientWidth * devicePixelRatio &&
                height === canvas.clientHeight * devicePixelRatio;
              const camera = this.camera.positionCartographic;
              const atDestination = Math.abs(camera.longitude - destination.longitude) <= 1e-8 &&
                Math.abs(camera.latitude - destination.latitude) <= 1e-8 &&
                Math.abs(camera.height - destination.height) <= 0.05;
              if (!drawn.tilesLoaded || !atFullResolution || !atDestination ||
                  !leaves.length || probe.tileFailures) {
                probe.settled = null;
                return;
              }
              const coverage = [...selected].sort();
              const previous = probe.settled;
              if (previous?.selected.length === coverage.length &&
                  previous.selected.every((path, index) => path === coverage[index]) &&
                  previous.screenSpaceError === drawn.maximumScreenSpaceError &&
                  previous.effectiveError === drawn.memoryAdjustedScreenSpaceError) return;
              probe.settled = {
                at: now,
                width,
                height,
                selected: coverage,
                leafCount: leaves.length,
                screenSpaceError: drawn.maximumScreenSpaceError,
                effectiveError: drawn.memoryAdjustedScreenSpaceError,
                camera: {
                  ...camera.clone(),
                  heading: this.camera.heading,
                  pitch: this.camera.pitch,
                  roll: this.camera.roll,
                },
                tileSetCreatedAt,
              };
            });
          }
          selected = [];
          return render.apply(this, args);
        };
      },
    });
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) window.__pr.events.push({ name: e.name, duration: e.duration });
      }).observe({ type: 'event', buffered: true, durationThreshold: 16 });
    } catch {}
  }, {
    preset: scenario.preset,
    leafDepth: MAX_DEPTH,
    destination: { longitude: rad(TARGET.lon), latitude: rad(TARGET.lat), height: ALT_M },
  });

  const hash = `#lat=${TARGET.lat}&lon=${TARGET.lon}&alt=${ALT_M}&heading=0&pitch=-35&map=photoreal`;
  t0.wall = performance.now();
  await page.goto(`${baseUrl}/?welcome=0${hash}`, { waitUntil: 'domcontentloaded', timeout: 30000 });

  const canvasSize = () =>
    page.evaluate(() => {
      const c = window.__godsEyeView?.viewer?.canvas ??
        document.querySelector('#cesiumContainer .cesium-widget canvas');
      return c ? { w: c.width, h: c.height, cssW: c.clientWidth, cssH: c.clientHeight } : null;
    });

  // Confirm stability after the rendered frame; the confirmation window
  // is not part of its timestamp. Missing fixture geometry is a failed run.
  const deadline = Date.now() + 25000;
  let state;
  let confirmed = false;
  while (Date.now() < deadline) {
    state = await page.evaluate(() => {
      const { firstVisible, firstLeaf, coverHidden, settled } = window.__pr;
      return { firstVisible, firstLeaf, coverHidden, settled, now: performance.now() };
    });
    if (state.settled && state.coverHidden !== null &&
        state.now - Math.max(state.settled.at, state.coverHidden) >= 750 && inflight === 0) {
      confirmed = true;
      break;
    }
    await sleep(125);
  }
  if (!confirmed) state.settled = null;
  const idleCanvas = await canvasSize();
  const idleStarted = performance.now();
  const idleStartDraws = await page.evaluate(() => window.__pr.draws);
  await sleep(1500);
  const idleEndDraws = await page.evaluate(() => window.__pr.draws);
  const idleGpuFps = (idleEndDraws - idleStartDraws) * 1000 / (performance.now() - idleStarted);
  const heap = (await page.metrics()).JSHeapUsedSize / (1024 * 1024);
  const glRenderer = await page.evaluate(() => {
    try {
      const canvas = document.querySelector('#cesiumContainer .cesium-widget canvas');
      const gl = canvas.getContext('webgl2');
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      return gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
    } catch { return null; }
  });
  const cameraHeight = await page.evaluate(() => {
    const el = [...document.querySelectorAll('*')].filter((n) => /CAMERA HEIGHT/i.test(n.textContent || '') && n.children.length < 6).pop();
    return el ? (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40) : null;
  });
  if (args.shots) {
    fs.mkdirSync(args.shots, { recursive: true });
    await page.screenshot({ path: path.join(args.shots, `${args.label}_${args.scenario}_settled.png`) });
  }
  const bootTiles = tiles.filter((t) => t.end !== null);
  const bootPeak = peak;

  // Orbit: drag across the scene, frame deltas by rAF; canvas size mid-drag.
  peak = 0;
  const motionStartIdx = tiles.length;
  const vp = scenario.viewport;
  const framesP = page.evaluate(
    () =>
      new Promise((resolve) => {
        const ds = [];
        let last = performance.now();
        const end = last + 4000;
        const tick = (now) => {
          ds.push(now - last);
          last = now;
          if (now < end) requestAnimationFrame(tick);
          else resolve(ds.slice(1));
        };
        requestAnimationFrame(tick);
      }),
  );
  await page.mouse.move(vp.width / 2, vp.height / 2);
  await page.mouse.down();
  let motionCanvas = null;
  for (let step = 1; step <= 40; step += 1) {
    await page.mouse.move(vp.width / 2 + step * 9, vp.height / 2 - Math.sin(step * 0.2) * 50, { steps: 1 });
    await sleep(60);
    if (step === 30) motionCanvas = await canvasSize();
  }
  await page.mouse.up();
  const deltas = await framesP;
  const motionTiles = tiles.slice(motionStartIdx);
  const motionPeak = peak;
  // After motion: idle long enough for the adaptive ratio to snap back.
  await sleep(3500);
  const postOrbitIdleStart = await page.evaluate(() => window.__pr.draws);
  const postOrbitIdleAt = performance.now();
  await sleep(1500);
  const afterCanvas = await canvasSize();
  const postOrbit = await page.evaluate(() => {
    const { draws, orbitEndedAt, firstPostOrbitNativeDraw } = window.__pr;
    return { draws, orbitEndedAt, firstPostOrbitNativeDraw };
  });
  const postOrbitIdleGpuFps = (postOrbit.draws - postOrbitIdleStart) * 1000 /
    (performance.now() - postOrbitIdleAt);
  const events = await page.evaluate(() => window.__pr.events);
  const pointer = events.filter((e) => /pointer|mouse/.test(e.name)).map((e) => e.duration);
  const { tileFailures, frameSizes } = await page.evaluate(() => window.__pr);

  const glbs = bootTiles.filter((t) => t.kind === 'glb');
  const leaves = glbs.filter((t) => t.depth === MAX_DEPTH);
  const depths = {};
  for (const t of glbs) depths[t.depth] = (depths[t.depth] || 0) + 1;
  const concurrencyAt = (list) => {
    // peak overlap computed from intervals, independent of interceptor counter
    const evs = [];
    for (const t of list) if (t.end !== null) evs.push([t.start, 1], [t.end, -1]);
    evs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let c = 0;
    let m = 0;
    for (const [, d] of evs) m = Math.max(m, (c += d));
    return m;
  };
  return {
    root_json_ms: round(firstRootAt),
    first_tile_ms: state.firstVisible !== null && state.coverHidden !== null
      ? round(Math.max(state.firstVisible, state.coverHidden))
      : null,
    first_tile_draw_ms: round(state.firstVisible),
    cover_hidden_ms: round(state.coverHidden),
    first_tile_download_ms: round(glbs.length ? Math.min(...glbs.map((t) => t.end)) : null),
    first_leaf_visible_ms: round(state.firstLeaf),
    root_response_ms: round(bootTiles.find((t) => t.kind === 'root')?.end),
    last_tile_download_ms: round(bootTiles.length ? Math.max(...bootTiles.map((t) => t.end)) : null),
    tile_set_created_ms: round(state.settled?.tileSetCreatedAt),
    frame_sizes: frameSizes,
    settled_selection: state.settled,
    idle_gpu_fps: round(idleGpuFps, 2),
    post_orbit_idle_gpu_fps: round(postOrbitIdleGpuFps, 2),
    post_orbit_native_draw_ms: round(postOrbit.firstPostOrbitNativeDraw),
    orbit_ended_ms: round(postOrbit.orbitEndedAt),
    post_orbit_restore_ms: postOrbit.firstPostOrbitNativeDraw !== undefined &&
      postOrbit.firstPostOrbitNativeDraw !== null
      ? round(postOrbit.firstPostOrbitNativeDraw - postOrbit.orbitEndedAt)
      : null,
    js_heap_used_mb: round(heap, 2),
    interception_failures: interceptionFailures,
    tile_failures: tileFailures,
    console_errors: errors.filter((e) => e.type === 'console').length,
    page_errors: errors.filter((e) => e.type === 'page').length,
    errors,
    first_leaf_ms: round(leaves.length ? Math.min(...leaves.map((t) => t.end)) : null),
    root_to_first_tile_ms: round(glbs.length && firstRootAt !== null ? Math.min(...glbs.map((t) => t.end)) - firstRootAt : null),
    root_to_first_leaf_ms: round(leaves.length && firstRootAt !== null ? Math.min(...leaves.map((t) => t.end)) - firstRootAt : null),
    settled_ms: state.settled && state.coverHidden !== null
      ? round(Math.max(state.settled.at, state.coverHidden))
      : null,
    boot_bytes: bootTiles.reduce((sum, tile) => sum + tile.bytes, 0),
    boot_requests: bootTiles.length,
    boot_glb: glbs.length,
    boot_leaf_glb: leaves.length,
    boot_kb: round(bootTiles.reduce((s, t) => s + t.bytes, 0) / 1024, 0),
    glb_by_depth: depths,
    peak_concurrent_boot: Math.max(bootPeak, concurrencyAt(bootTiles)),
    peak_concurrent_motion: Math.max(motionPeak, concurrencyAt(motionTiles)),
    motion_requests: motionTiles.length,
    camera_height_hud: cameraHeight,
    canvas_idle: idleCanvas,
    canvas_motion: motionCanvas,
    canvas_after_idle: afterCanvas,
    orbit_p50_ms: round(pct(deltas, 50)),
    orbit_p95_ms: round(pct(deltas, 95)),
    orbit_frames: deltas.length,
    gl_renderer: glRenderer,
    input_events_over_16ms: pointer.length,
    input_latency_p50_ms: round(pct(pointer, 50)),
    input_latency_p95_ms: round(pct(pointer, 95)),
    input_latency_max_ms: round(pointer.length ? Math.max(...pointer) : 0),
  };
}

// ---------- main ----------
const port = await freePort();
const preview = startPreview(args.repoRoot, args.dist, port);
const baseUrl = `http://127.0.0.1:${port}`;
let comparePreview;
let compareUrl = args.compareDist ? baseUrl : null;
let browser;
try {
  await waitForServer(baseUrl);
  if (args.compareDist && args.compareDist !== args.dist) {
    const comparePort = await freePort();
    comparePreview = startPreview(args.repoRoot, args.compareDist, comparePort);
    compareUrl = `http://127.0.0.1:${comparePort}`;
    await waitForServer(compareUrl);
  }
  const angleBackend = process.env.GEV_BENCH_ANGLE || 'swiftshader';
  const gpuArgs =
    angleBackend !== 'swiftshader'
      ? [
          '--enable-gpu',
          '--ignore-gpu-blocklist',
          ...(angleBackend === 'vulkan' ? ['--enable-features=Vulkan'] : []),
        ]
      : [];
  const extraChromeArgs = (process.env.GEV_BENCH_EXTRA_CHROME_ARGS || '')
    .split(/\s+/)
    .filter(Boolean);
  const chromeArgs = [
    '--use-gl=angle',
    `--use-angle=${angleBackend}`,
    ...gpuArgs,
    ...extraChromeArgs,
    '--disable-dev-shm-usage',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--window-size=1920,1080',
  ];
  if (process.env.GEV_BENCH_NO_SANDBOX === '1') chromeArgs.push('--no-sandbox', '--disable-setuid-sandbox');
  const exe = [process.env.PUPPETEER_EXECUTABLE_PATH, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean).find((p) => fs.existsSync(p));
  browser = await puppeteer.launch({ headless: 'new', executablePath: exe, args: chromeArgs, protocolTimeout: 60000, dumpio: process.env.GEV_BENCH_DUMPIO === '1' });
  process.stderr.write(JSON.stringify({ gpu_warmup: await warmUpGpu(browser) }) + '\n');
  const runs = [];
  for (let i = 0; i < args.runs; i += 1) {
    const order = compareUrl ? ['A', 'B', 'B', 'A'] : ['A'];
    for (const arm of order) {
      const r = { block: i, arm, ...(await runOnce(browser, arm === 'A' ? baseUrl : compareUrl)) };
      process.stderr.write(JSON.stringify({ label: args.label, ...r }) + '\n');
      runs.push(r);
    }
  }
  console.log(JSON.stringify({ label: args.label, scenario: args.scenario, reduced_motion: args.reducedMotion, runs }));
} finally {
  await browser?.close();
  await Promise.all([preview.stop(), comparePreview?.stop()]);
}
