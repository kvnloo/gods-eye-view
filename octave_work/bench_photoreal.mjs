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
 *        [--scenario desktop|8k] [--runs N]
 * Prints one JSON object on the last stdout line.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------- args ----------
const args = { label: 'run', dist: null, repoRoot: path.resolve(__dirname, '..'), scenario: 'desktop', runs: 1, shots: null, warmup: true, maxAttempts: 3 };
for (let i = 2; i < process.argv.length; i += 1) {
  const a = process.argv[i];
  if (a === '--label') args.label = process.argv[++i];
  else if (a === '--dist') args.dist = path.resolve(process.argv[++i]);
  else if (a === '--repo-root') args.repoRoot = path.resolve(process.argv[++i]);
  else if (a === '--scenario') args.scenario = process.argv[++i];
  else if (a === '--runs') args.runs = Number(process.argv[++i]) || 1;
  else if (a === '--screenshot-dir') args.shots = path.resolve(process.argv[++i]);
  else if (a === '--no-warmup') args.warmup = false;
  else if (a === '--max-attempts') args.maxAttempts = Number(process.argv[++i]) || 3;
}
if (!args.dist) throw new Error('--dist required');

const SCENARIOS = {
  // A 1080p desktop at 1x, Auto quality.
  desktop: { viewport: { width: 1920, height: 1080, deviceScaleFactor: 1 }, preset: null },
  // A 1080p-CSS window on a 4x panel (7680x4320 device pixels), Ultra.
  '8k': { viewport: { width: 1920, height: 1080, deviceScaleFactor: 4 }, preset: 'ultra' },
  // Potato-class laptop (4x CPU throttle) with 500 live flight entities (PERF-07/#110 & HUM-09/#146).
  dense_field_potato: {
    viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
    preset: null,
    cpuThrottle: 4,
    entities: 500,
    altM: 2500,
    pitch: -45,
    layersParam: 'v=2&l=f',
  },
};

function syntheticFlightsPayload(count, centerLat, centerLon) {
  const nowSec = Math.floor(Date.now() / 1000);
  const states = [];
  for (let i = 0; i < count; i += 1) {
    const ring = Math.floor(i / 25) + 1;
    const angle = ((i % 25) / 25) * Math.PI * 2 + ring * 0.27;
    const radiusDeg = 0.015 * ring;
    const lat = centerLat + Math.sin(angle) * radiusDeg;
    const lon = centerLon + (Math.cos(angle) * radiusDeg) / Math.max(0.2, Math.cos((centerLat * Math.PI) / 180));
    const icao = `a${(0x10000 + i).toString(16)}`;
    const callsign = `GEV${String(i + 1).padStart(3, '0')} `;
    const alt = 1500 + ((i * 237) % 10500);
    const vel = 140 + ((i * 19) % 120);
    const track = (i * 37) % 360;
    states.push([icao, callsign, 'Synthetica', nowSec, nowSec, lon, lat, alt, false, vel, track, 0, null, null, null, false, 0]);
  }
  return Buffer.from(JSON.stringify({ time: nowSec, states }));
}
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
  const child = spawn(viteBin, ['preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--outDir', dist], {
    cwd: repoRoot,
    env: { ...process.env, NODE_ENV: 'production' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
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
/** Thrown when a run never streamed a tile: a cold Chromium/Vulkan start, not a measurement. */
class ColdStartError extends Error {}
/** No glb requested this long after root.json = a stalled cold start, ms. */
const COLD_START_LIMIT_MS = 25000;

async function runOnce(browser, baseUrl, { tag = 'run', quick = false } = {}) {
  const page = await browser.newPage();
  await page.setViewport(scenario.viewport);
  const cdp = await page.createCDPSession();
  await cdp.send('Performance.enable');
  if (scenario.cpuThrottle > 1) {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: scenario.cpuThrottle });
  }
  const t0 = { wall: 0 };
  const tiles = []; // {kind, depth, start, end, bytes}
  let inflight = 0;
  let peak = 0;
  let firstRootAt = null;
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: 'https://*' }, { urlPattern: 'http://*' }] });
  cdp.on('Fetch.requestPaused', async (ev) => {
    const u = new URL(ev.request.url);
    try {
      if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
        if (scenario.entities > 0 && u.pathname === '/api/flights') {
          const body = syntheticFlightsPayload(scenario.entities, TARGET.lat, TARGET.lon);
          await cdp.send('Fetch.fulfillRequest', {
            requestId: ev.requestId,
            responseCode: 200,
            responseHeaders: [
              { name: 'Content-Type', value: 'application/json' },
              { name: 'Access-Control-Allow-Origin', value: '*' },
            ],
            body: body.toString('base64'),
          });
          return;
        }
        if (scenario.entities > 0 && (u.pathname === '/api/flights/track' || u.pathname === '/api/military' || u.pathname === '/api/vessels')) {
          const empty = u.pathname === '/api/flights/track' ? '{"path":[]}' : '{"ac":[],"states":[]}';
          await cdp.send('Fetch.fulfillRequest', {
            requestId: ev.requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
            body: Buffer.from(empty).toString('base64'),
          });
          return;
        }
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
      try {
        await cdp.send('Fetch.continueRequest', { requestId: ev.requestId });
      } catch {}
    }
  });

  await page.evaluateOnNewDocument(() => {
    globalThis.__gevAdaptiveTrace = [];
    globalThis.__gevGpu = { drawFrames: 0, lastDrawTs: -1 };
    const bumpGpu = () => {
      const now = performance.now();
      if (now - globalThis.__gevGpu.lastDrawTs > 4) {
        globalThis.__gevGpu.drawFrames += 1;
        globalThis.__gevGpu.lastDrawTs = now;
      }
    };
    for (const Ctor of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
      if (!Ctor?.prototype) continue;
      for (const fn of ['drawElements', 'drawArrays']) {
        const orig = Ctor.prototype[fn];
        if (!orig) continue;
        Ctor.prototype[fn] = function (...a) {
          bumpGpu();
          return orig.apply(this, a);
        };
      }
    }
  });
  // Diagnostic-only: GEV_BENCH_INIT_JS runs arbitrary JS before the page (ablation experiments).
  if (process.env.GEV_BENCH_INIT_JS) await page.evaluateOnNewDocument(process.env.GEV_BENCH_INIT_JS);
  // Diagnostic-only: GEV_BENCH_CANVAS=1 counts 2D-canvas draws and sync GL reads by site.
  if (process.env.GEV_BENCH_CANVAS) {
    await page.evaluateOnNewDocument(() => {
      Error.stackTraceLimit = 40; const stats = (globalThis.__gevCanvasStats = new Map());
      const bump = (kind, el) => {
        const id = `${kind}|${el?.width}x${el?.height}|${el?.id || ''}|${(el?.className || '').toString().slice(0, 40)}|${el?.parentElement?.className?.toString().slice(0, 40) || ''}|${(new Error().stack || '').split('\n').slice(3, kind === 'gl.readPixels' ? 24 : 5).map((s) => s.trim().replace(/^at /, '').slice(-70)).join(' < ')}`;
        stats.set(id, (stats.get(id) || 0) + 1);
      };
      const c2 = window.CanvasRenderingContext2D?.prototype;
      for (const fn of ['drawImage', 'fillRect', 'fillText', 'putImageData', 'stroke', 'fill', 'clearRect', 'strokeText']) {
        const orig = c2?.[fn];
        if (!orig) continue;
        c2[fn] = function (...a) {
          bump(`2d.${fn}`, this.canvas);
          return orig.apply(this, a);
        };
      }
      for (const Ctor of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
        if (!Ctor?.prototype) continue;
        for (const fn of ['readPixels', 'getBufferSubData', 'finish', 'getError', 'getProgramParameter', 'getShaderParameter']) {
          const orig = Ctor.prototype[fn];
          if (!orig) continue;
          Ctor.prototype[fn] = function (...a) {
            bump(`gl.${fn}`, this.canvas);
            return orig.apply(this, a);
          };
        }
      }
    });
  }
  await page.evaluateOnNewDocument((preset) => {
    try {
      if (preset) localStorage.setItem('godsEyeView.qualityPreset', preset);
      else localStorage.removeItem('godsEyeView.qualityPreset');
      // Skip first-run onboarding so nothing covers the scene.
      localStorage.setItem('godsEyeView.welcomeSeen', '1');
    } catch {}
    window.__pr = { events: [] };
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) window.__pr.events.push({ name: e.name, duration: e.duration });
      }).observe({ type: 'event', buffered: true, durationThreshold: 16 });
    } catch {}
  }, scenario.preset);

  const altM = scenario.altM ?? ALT_M;
  const pitch = scenario.pitch ?? -35;
  const layerSuffix = scenario.layersParam ? `&${scenario.layersParam}` : '';
  const hash = `#lat=${TARGET.lat}&lon=${TARGET.lon}&alt=${altM}&heading=0&pitch=${pitch}&map=photoreal${layerSuffix}`;
  t0.wall = performance.now();
  await page.goto(`${baseUrl}/${hash}`, { waitUntil: 'domcontentloaded', timeout: 60000 });

  const canvasSize = () =>
    page.evaluate(() => {
      const all = [...document.querySelectorAll('canvas')];
      const c =
        all.find((el) => el.closest('.cesium-widget')) ||
        all.sort((a, b) => b.width * b.height - a.width * a.height)[0];
      return c ? { w: c.width, h: c.height, cssW: c.clientWidth, cssH: c.clientHeight } : null;
    });

  // Wait until streaming settles: a leaf tile has landed (or 75 s passed
  // since root.json), nothing is in flight, and nothing new for 3 s.
  const deadline = Date.now() + 150000;
  let lastCount = -1;
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    await sleep(250);
    const coldLimit = scenario.cpuThrottle > 1 ? COLD_START_LIMIT_MS * 2 : COLD_START_LIMIT_MS;
    if (firstRootAt !== null && !tiles.some((t) => t.kind === 'glb') && performance.now() - t0.wall - firstRootAt > coldLimit) {
      await page.close().catch(() => {});
      throw new ColdStartError(`no glb requested ${COLD_START_LIMIT_MS} ms after root.json`);
    }
    const warmDepth = scenario.entities > 0 ? 1 : 7;
    if (quick && tiles.some((t) => t.kind === 'glb' && t.depth >= warmDepth && t.end !== null)) break;
    const done = tiles.filter((t) => t.end !== null).length;
    if (done !== lastCount || inflight > 0) {
      lastCount = done;
      quietSince = Date.now();
      continue;
    }
    const leaf = scenario.entities > 0
      ? tiles.some((t) => t.kind === 'glb' && t.end !== null)
      : tiles.some((t) => t.kind === 'glb' && t.depth === MAX_DEPTH && t.end !== null);
    const sinceRoot = firstRootAt === null ? 0 : performance.now() - t0.wall - firstRootAt;
    if ((leaf || sinceRoot > 75000) && Date.now() - quietSince > 3000) break;
  }
  const settledAt = performance.now() - t0.wall;
  const idleCanvas = await canvasSize();
  const glRenderer = await page.evaluate(() => {
    try {
      const gl = document.createElement('canvas').getContext('webgl2');
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      return gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
    } catch { return null; }
  });
  const cameraHeight = await page.evaluate(() => {
    const el = [...document.querySelectorAll('*')].filter((n) => /CAMERA HEIGHT/i.test(n.textContent || '') && n.children.length < 6).pop();
    return el ? (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40) : null;
  });
  if (quick) {
    await page.close();
    return { warmup: true, settled_ms: round(settledAt), glb: tiles.filter((t) => t.kind === 'glb').length };
  }
  if (args.shots) {
    fs.mkdirSync(args.shots, { recursive: true });
    await page.screenshot({ path: path.join(args.shots, `${args.label}_${args.scenario}_${tag}_settled.png`) });
  }
  // Diagnostic-only (never part of a certified arm): isolate what the 8K
  // page spends outside the Cesium draw. GEV_BENCH_DIAG=hide-ui|no-backdrop|no-anim
  const diag = process.env.GEV_BENCH_DIAG || '';
  const DIAG_CSS = {
    'hide-ui': 'body *{visibility:hidden!important} canvas{visibility:visible!important}',
    'no-backdrop': '*{backdrop-filter:none!important;-webkit-backdrop-filter:none!important;filter:none!important;mix-blend-mode:normal!important;box-shadow:none!important;text-shadow:none!important}',
    'no-anim': '*{animation:none!important;transition:none!important}',
  };
  if (diag && DIAG_CSS[diag]) await page.addStyleTag({ content: DIAG_CSS[diag] });
  const bootTiles = tiles.filter((t) => t.end !== null);
  const bootPeak = peak;

  // Orbit: drag across the scene, frame deltas by rAF; canvas size mid-drag.
  peak = 0;
  const motionStartIdx = tiles.length;
  const traceStart = await page.evaluate(() => (globalThis.__gevAdaptiveTrace || []).length);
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
  // Diagnostic-only: GEV_BENCH_PROFILE=<dir> captures a CDP CPU profile of the orbit window.
  const profileDir = process.env.GEV_BENCH_PROFILE || '';
  const traceMode = ['1', 'cpu'].includes(process.env.GEV_BENCH_TRACE);
  if (profileDir && traceMode) {
    fs.mkdirSync(profileDir, { recursive: true });
    await page.tracing.start({
      path: path.join(profileDir, `${args.label}_${args.scenario}.trace.json`),
      categories: ['-*', 'toplevel', 'devtools.timeline', 'disabled-by-default-devtools.timeline', 'v8', 'blink', 'gpu', 'viz', ...(process.env.GEV_BENCH_TRACE === 'cpu' ? ['disabled-by-default-v8.cpu_profiler'] : [])],
    });
  } else if (profileDir) {
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.setSamplingInterval', { interval: 250 });
    await cdp.send('Profiler.start');
  }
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
  if (profileDir && traceMode) {
    await page.tracing.stop();
  } else if (profileDir) {
    const { profile } = await cdp.send('Profiler.stop');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, `${args.label}_${args.scenario}.cpuprofile`), JSON.stringify(profile));
  }
  const motionTiles = tiles.slice(motionStartIdx);
  const motionPeak = peak;
  // After motion: idle long enough for the adaptive ratio to snap back.
  await sleep(5000);
  const afterCanvas = await canvasSize();
  // Measure parked idle GPU draw rate over 1.5s and JS heap via CDP Performance.getMetrics.
  const gpuBefore = await page.evaluate(() => globalThis.__gevGpu?.drawFrames ?? 0);
  await sleep(1500);
  const gpuAfter = await page.evaluate(() => globalThis.__gevGpu?.drawFrames ?? 0);
  const idleGpuFps = round((gpuAfter - gpuBefore) / 1.5, 2);
  const perfMetrics = await cdp.send('Performance.getMetrics');
  const perfMap = Object.fromEntries((perfMetrics.metrics || []).map((m) => [m.name, m.value]));
  const jsHeapUsedMb = round((perfMap.JSHeapUsedSize || 0) / (1024 * 1024), 2);
  if (args.shots) await page.screenshot({ path: path.join(args.shots, `${args.label}_${args.scenario}_${tag}_parked.png`) });
  const canvasStats = process.env.GEV_BENCH_CANVAS ? await page.evaluate(() => [...(globalThis.__gevCanvasStats || [])].sort((a, b) => b[1] - a[1]).slice(0, 25)) : undefined;
  const events = await page.evaluate(() => window.__pr.events);
  const parkedTrace = await page.evaluate(() => (globalThis.__gevAdaptiveTrace || []).slice(-4));
  const adaptiveTrace = await page.evaluate((start) => (globalThis.__gevAdaptiveTrace || []).slice(start, start + 70), traceStart);
  const pointer = events.filter((e) => /pointer|mouse/.test(e.name)).map((e) => e.duration);
  await page.close();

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
    first_tile_ms: round(glbs.length ? Math.min(...glbs.map((t) => t.end)) : null),
    first_leaf_ms: round(leaves.length ? Math.min(...leaves.map((t) => t.end)) : null),
    root_to_first_tile_ms: round(glbs.length && firstRootAt !== null ? Math.min(...glbs.map((t) => t.end)) - firstRootAt : null),
    root_to_first_leaf_ms: round(leaves.length && firstRootAt !== null ? Math.min(...leaves.map((t) => t.end)) - firstRootAt : null),
    settled_ms: round(settledAt),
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
    adaptive_trace_tail: adaptiveTrace,
    parked_trace: parkedTrace,
    diag,
    canvas_after_idle: afterCanvas,
    orbit_p50_ms: round(pct(deltas, 50)),
    orbit_p95_ms: round(pct(deltas, 95)),
    orbit_frames: deltas.length,
    gl_renderer: glRenderer,
    input_events_over_16ms: pointer.length,
    input_latency_p50_ms: round(pct(pointer, 50)),
    input_latency_p95_ms: round(pct(pointer, 95)),
    input_latency_max_ms: round(pointer.length ? Math.max(...pointer) : 0),
    js_heap_used_mb: jsHeapUsedMb,
    idle_gpu_fps: idleGpuFps,
    ...(canvasStats ? { canvas_stats: canvasStats } : {}),
    ...(scenario.entities ? { entity_count: scenario.entities, cpu_throttle: scenario.cpuThrottle || 1 } : {}),
  };
}

// ---------- main ----------
const port = await freePort();
const preview = startPreview(args.repoRoot, args.dist, port);
const baseUrl = `http://127.0.0.1:${port}`;
let browser;
try {
  await waitForServer(baseUrl);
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
  browser = await puppeteer.launch({ headless: 'new', executablePath: exe, args: chromeArgs, protocolTimeout: 240000 });
  const runs = [];
  // Cold-start determinism: the first page in a fresh Chromium on a GPU box
  // can stall before requesting any tile (cold shader/pipeline compile). One
  // discarded warmup page absorbs it; a measured run that still never streams
  // is retried on a fresh page rather than recorded as a 77 s "settle".
  if (args.warmup) {
    for (let a = 0; a < args.maxAttempts; a += 1) {
      try {
        const w = await runOnce(browser, baseUrl, { tag: 'warmup', quick: true });
        process.stderr.write(`[${args.label}/${args.scenario} warmup] ${JSON.stringify(w)}\n`);
        break;
      } catch (err) {
        if (!(err instanceof ColdStartError)) throw err;
        process.stderr.write(`[${args.label}/${args.scenario} warmup] cold start (${err.message}), retry ${a + 1}\n`);
      }
    }
  }
  let coldRetries = 0;
  for (let i = 0; i < args.runs; i += 1) {
    let r = null;
    for (let a = 0; a < args.maxAttempts && !r; a += 1) {
      try {
        r = await runOnce(browser, baseUrl, { tag: `r${i}` });
      } catch (err) {
        if (!(err instanceof ColdStartError)) throw err;
        coldRetries += 1;
        process.stderr.write(`[${args.label}/${args.scenario} #${i}] cold start (${err.message}), attempt ${a + 1}\n`);
      }
    }
    if (!r) throw new Error(`run #${i}: no tile streamed in ${args.maxAttempts} attempts`);
    process.stderr.write(`[${args.label}/${args.scenario} #${i}] ${JSON.stringify(r)}\n`);
    runs.push(r);
  }
  console.log(JSON.stringify({ label: args.label, scenario: args.scenario, cold_retries: coldRetries, runs }));
} finally {
  await browser?.close();
  await preview.stop();
}
