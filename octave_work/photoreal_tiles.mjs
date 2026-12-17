/**
 * The synthetic Google Photorealistic 3D Tiles world of bench_photoreal.mjs,
 * shared by the trace capture (trace_capture.mjs) and the LOD certification
 * panel (lod_cert.mjs), plus a network model with a per-request RTT, a
 * per-stream rate, an optional shared link and a deterministic jitter.
 *
 * The tileset is the same quadtree as bench_photoreal.mjs (root 0.32 deg
 * around the waterfront, leaves at depth 9, external tileset json at depths 4
 * and 8, a 40 KB pad per glb). bench_photoreal.mjs keeps its own copy so its
 * historical numbers do not move.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer';

export const TARGET = { lat: 37.7955, lon: -122.3937 }; // waterfront, flat ground
export const ALT_M = 250; // close enough that the leaf level (depth 9) is needed
export const HALF_DEG = 0.16; // root tile spans 0.32 deg (~35 x 28 km)
export const MAX_DEPTH = 9; // leaf ~ 70 x 55 m
export const EXT_EVERY = 4; // external tileset json at depths 4 and 8
const ROOT_ERROR = 4096;
const PAD_BYTES = 40 * 1024; // a Google leaf is tens of KB; keep the wire honest
export const RTT_MS = 45;
export const BYTES_PER_MS = 4000; // ~32 Mbit/s per stream

const rad = (d) => (d * Math.PI) / 180;
export function tileRect(z, x, y) {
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
    boundingVolume: {
      region: [rad(r.west), rad(r.south), rad(r.east), rad(r.north), -10, 60],
    },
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
    for (const [dx, dy] of [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ])
      node.children.push(tileNode(z + 1, 2 * x + dx, 2 * y + dy));
  }
  return node;
}
export function tilesetJson(z, x, y) {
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
  const north = [
    -Math.sin(p) * Math.cos(l),
    -Math.sin(p) * Math.sin(l),
    Math.cos(p),
  ];
  const up = [
    Math.cos(p) * Math.cos(l),
    Math.cos(p) * Math.sin(l),
    Math.sin(p),
  ];
  // glTF is y-up: E maps (x=east, y=up, z=-north) into ECEF. Cesium then
  // applies its Y-up-to-Z-up correction (rotate +90 deg about X) on top, so
  // pre-apply the inverse to every column: (x, y, z) -> (x, z, -y).
  const fix = ([a, b, c]) => [a, c, -b];
  return [
    ...fix(east),
    0,
    ...fix(up),
    0,
    ...fix(north.map((v) => -v)),
    0,
    ...fix([X, Y, Z]),
    1,
  ];
}

const glbCache = new Map();
export function glb(z, x, y) {
  const key = `${z}/${x}/${y}`;
  if (glbCache.has(key)) return glbCache.get(key);
  const r = tileRect(z, x, y);
  const cx = (r.west + r.east) / 2;
  const cy = (r.south + r.north) / 2;
  const w = (((r.east - r.west) * 111320 * Math.cos(rad(cy))) / 2) * 0.92;
  const d = (((r.north - r.south) * 110540) / 2) * 0.92;
  const h = heightOf(z, x, y);
  // 24-vertex box (flat normals), x=east, y=up, z=-north
  const faces = [
    [
      [1, 0, 0],
      [
        [w, 0, -d],
        [w, h, -d],
        [w, h, d],
        [w, 0, d],
      ],
    ],
    [
      [-1, 0, 0],
      [
        [-w, 0, d],
        [-w, h, d],
        [-w, h, -d],
        [-w, 0, -d],
      ],
    ],
    [
      [0, 1, 0],
      [
        [-w, h, -d],
        [-w, h, d],
        [w, h, d],
        [w, h, -d],
      ],
    ],
    [
      [0, -1, 0],
      [
        [-w, 0, d],
        [-w, 0, -d],
        [w, 0, -d],
        [w, 0, d],
      ],
    ],
    [
      [0, 0, 1],
      [
        [w, 0, d],
        [w, h, d],
        [-w, h, d],
        [-w, 0, d],
      ],
    ],
    [
      [0, 0, -1],
      [
        [-w, 0, -d],
        [-w, h, -d],
        [w, h, -d],
        [w, 0, -d],
      ],
    ],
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
    meshes: [
      {
        primitives: [
          { attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 },
        ],
      },
    ],
    materials: [
      {
        pbrMetallicRoughness: {
          baseColorFactor: [
            shade,
            0.55 + 0.3 * hash(z, x, y),
            1 - shade * 0.7,
            1,
          ],
          metallicFactor: 0,
          roughnessFactor: 1,
        },
      },
    ],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBytes.length, target: 34962 },
      {
        buffer: 0,
        byteOffset: posBytes.length,
        byteLength: norBytes.length,
        target: 34962,
      },
      {
        buffer: 0,
        byteOffset: posBytes.length + norBytes.length,
        byteLength: idxBytes.length,
        target: 34963,
      },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 24,
        type: 'VEC3',
        min: [-w, 0, -d],
        max: [w, h, d],
      },
      { bufferView: 1, componentType: 5126, count: 24, type: 'VEC3' },
      { bufferView: 2, componentType: 5123, count: 36, type: 'SCALAR' },
    ],
  };
  let json = Buffer.from(JSON.stringify(gltf));
  if (json.length % 4)
    json = Buffer.concat([json, Buffer.alloc(4 - (json.length % 4), 0x20)]);
  let binPadded = bin;
  if (bin.length % 4)
    binPadded = Buffer.concat([bin, Buffer.alloc(4 - (bin.length % 4))]);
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

// ---------- network model ----------

/**
 * Named network regimes. `rtt` ms per request, `rate` bytes/ms per stream,
 * `link` bytes/ms shared by all streams (0 = unlimited), `jitter` the
 * fraction of RTT drawn uniformly in [-jitter, +jitter] from a fixed seed.
 */
export const REGIMES = Object.freeze({
  bench: { rtt: 45, rate: 4000, link: 0, jitter: 0 },
  lan: { rtt: 15, rate: 8000, link: 0, jitter: 0 },
  far: { rtt: 120, rate: 4000, link: 0, jitter: 0 },
  shared20: { rtt: 45, rate: 4000, link: 2500, jitter: 0 },
  mobile: { rtt: 250, rate: 1500, link: 1500, jitter: 0.3 },
  jitter: { rtt: 45, rate: 4000, link: 0, jitter: 0.5 },
  shared8: { rtt: 80, rate: 2000, link: 1000, jitter: 0.1 },
});

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A link: each response's delay under `regime`, FIFO on the shared link. */
export function createLink(regime, seed = 20261216) {
  const rnd = mulberry32(seed);
  let linkFreeAt = 0;
  return {
    regime,
    delay(now, bytes) {
      const rtt = regime.rtt * (1 + regime.jitter * (2 * rnd() - 1));
      let done = now + rtt + bytes / regime.rate;
      if (regime.link > 0) {
        const start = Math.max(now + rtt / 2, linkFreeAt);
        linkFreeAt = start + bytes / regime.link;
        done = Math.max(done, linkFreeAt + rtt / 2);
      }
      return Math.max(0, done - now);
    },
  };
}

// ---------- browser plumbing ----------

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PNG_1x1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/**
 * Answer tile.googleapis.com from the synthetic world through `link`, other
 * external hosts with deterministic empties, and loopback untouched. Returns
 * the live request log ({kind, depth, x, y, start, end, bytes} in Date.now ms)
 * and a counter of requests in flight.
 */
export async function interceptTiles(page, { link }) {
  const cdp = await page.createCDPSession();
  const log = { tiles: [], inflight: 0, link };
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Fetch.enable', {
    patterns: [{ urlPattern: 'https://*' }, { urlPattern: 'http://*' }],
  });
  cdp.on('Fetch.requestPaused', async (ev) => {
    const u = new URL(ev.request.url);
    try {
      if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
        await cdp.send('Fetch.continueRequest', { requestId: ev.requestId });
        return;
      }
      if (u.hostname === 'tile.googleapis.com') {
        let body;
        let type = 'application/json';
        let kind;
        let depth = 0;
        let x = 0;
        let y = 0;
        let m;
        if (/\/v1\/3dtiles\/root\.json$/.test(u.pathname)) {
          body = Buffer.from(tilesetJson(0, 0, 0));
          kind = 'root';
        } else if (
          (m = u.pathname.match(/\/ext\/(\d+)\/(\d+)\/(\d+)\.json$/))
        ) {
          [depth, x, y] = m.slice(1).map(Number);
          body = Buffer.from(tilesetJson(depth, x, y));
          kind = 'ext';
        } else if ((m = u.pathname.match(/\/glb\/(\d+)\/(\d+)\/(\d+)\.glb$/))) {
          [depth, x, y] = m.slice(1).map(Number);
          body = glb(depth, x, y);
          type = 'model/gltf-binary';
          kind = 'glb';
        } else {
          await cdp.send('Fetch.fulfillRequest', {
            requestId: ev.requestId,
            responseCode: 404,
            responseHeaders: [
              { name: 'Access-Control-Allow-Origin', value: '*' },
            ],
            body: '',
          });
          return;
        }
        const start = Date.now();
        const rec = { kind, depth, x, y, start, end: null, bytes: body.length };
        log.tiles.push(rec);
        log.inflight += 1;
        await sleep(link.delay(start, body.length));
        log.inflight -= 1;
        rec.end = Date.now();
        await cdp.send('Fetch.fulfillRequest', {
          requestId: ev.requestId,
          responseCode: 200,
          responseHeaders: [
            { name: 'Content-Type', value: type },
            { name: 'Access-Control-Allow-Origin', value: '*' },
            { name: 'Cache-Control', value: 'no-store' },
          ],
          body: body.toString('base64'),
        });
        return;
      }
      const img =
        /\.(png|jpe?g|webp)(\?|$)/i.test(u.pathname) ||
        u.hostname.includes('arcgisonline') ||
        u.hostname.includes('openstreetmap');
      await cdp.send('Fetch.fulfillRequest', {
        requestId: ev.requestId,
        responseCode: 200,
        responseHeaders: [
          {
            name: 'Content-Type',
            value: img ? 'image/png' : 'application/json',
          },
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
  return { cdp, log };
}

export async function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** One `vite preview` try; rejects with vite's own output if it never answers. */
async function previewOnce(repoRoot, dist, timeoutMs) {
  const port = await freePort();
  const viteBin = path.join(repoRoot, 'node_modules', '.bin', 'vite');
  const child = spawn(
    viteBin,
    [
      'preview',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--strictPort',
      // The certs serve control and candidate side by side from one checkout.
      '--bypass-lock',
      '--outDir',
      dist,
    ],
    {
      cwd: repoRoot,
      env: { ...process.env, NODE_ENV: 'production' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let output = '';
  const keep = (chunk) => {
    output = (output + chunk).slice(-4000);
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  const stop = async () => {
    if (child.exitCode !== null) return;
    child.kill('SIGTERM');
    await Promise.race([
      new Promise((r) => child.once('exit', r)),
      sleep(3000),
    ]);
    try {
      child.kill('SIGKILL');
    } catch {}
  };
  const url = `http://127.0.0.1:${port}`;
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      if ((await fetch(url)).status < 500) return { url, stop };
    } catch {}
    if (child.exitCode !== null || Date.now() > end) {
      await stop();
      throw new Error(
        `preview did not start (${dist}, port ${port}, exit ${child.exitCode}): ${output.trim()}`,
      );
    }
    await sleep(200);
  }
}

/** `vite preview` of a built dist on loopback; `stop()` ends it. */
export async function startPreview(repoRoot, dist) {
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await previewOnce(repoRoot, dist, 60000);
    } catch (e) {
      last = e;
      console.error(`[preview] attempt ${attempt + 1}: ${e.message}`);
    }
  }
  throw last;
}

/** Chrome with the ANGLE backend the runner probed (GEV_BENCH_ANGLE). */
export async function launchChrome() {
  const angle = process.env.GEV_BENCH_ANGLE || 'swiftshader';
  const extra = (process.env.GEV_BENCH_EXTRA_CHROME_ARGS || '')
    .split(/\s+/)
    .filter(Boolean);
  const chromeArgs = [
    '--use-gl=angle',
    `--use-angle=${angle}`,
    ...(angle !== 'swiftshader'
      ? ['--enable-gpu', '--ignore-gpu-blocklist']
      : []),
    ...extra,
    '--disable-dev-shm-usage',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--enable-precise-memory-info',
    '--window-size=1920,1080',
  ];
  if (process.env.GEV_BENCH_NO_SANDBOX === '1')
    chromeArgs.push('--no-sandbox', '--disable-setuid-sandbox');
  const exe = [process.env.PUPPETEER_EXECUTABLE_PATH]
    .filter(Boolean)
    .find((p) => fs.existsSync(p));
  return puppeteer.launch({
    headless: 'new',
    executablePath: exe,
    args: [...new Set(chromeArgs)],
    protocolTimeout: 300000,
  });
}

/** Open the app at the waterfront and wait for a leaf and 3 s of quiet. */
export async function bootPhotoreal(
  page,
  baseUrl,
  { preset = 'ultra', log, query = '' },
) {
  await page.evaluateOnNewDocument((p) => {
    try {
      if (p) localStorage.setItem('godsEyeView.qualityPreset', p);
      localStorage.setItem('godsEyeView.welcomeSeen', '1');
    } catch {}
  }, preset);
  const hash = `#lat=${TARGET.lat}&lon=${TARGET.lon}&alt=${ALT_M}&heading=0&pitch=-35&map=photoreal`;
  const t0 = Date.now();
  await page.goto(`${baseUrl}/${query}${hash}`, {
    waitUntil: 'domcontentloaded',
    timeout: 90000,
  });
  const deadline = Date.now() + 150000;
  let last = -1;
  let quiet = Date.now();
  while (Date.now() < deadline) {
    await sleep(250);
    const done = log.tiles.filter((t) => t.end !== null).length;
    if (done !== last || log.inflight > 0) {
      last = done;
      quiet = Date.now();
      continue;
    }
    const leaf = log.tiles.some(
      (t) => t.kind === 'glb' && t.depth === MAX_DEPTH && t.end !== null,
    );
    if (leaf && Date.now() - quiet > 3000) return Date.now() - t0;
  }
  throw new Error('boot did not settle');
}

/** Centres of depth-4 cells two apart, away from the boot view. */
export function coldCells() {
  const cells = [];
  const span = (2 * HALF_DEG) / 16;
  for (let y = 0; y < 16; y += 2) {
    for (let x = 0; x < 16; x += 2) {
      if (x >= 6 && x <= 10 && y >= 6) continue; // the boot view looks north
      cells.push({
        x,
        y,
        lon: TARGET.lon - HALF_DEG + (x + 0.5) * span,
        lat: TARGET.lat - HALF_DEG + (y + 0.5) * span,
      });
    }
  }
  return cells;
}
