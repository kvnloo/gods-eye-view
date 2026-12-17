#!/usr/bin/env node
/**
 * Phase 3 of gev-opt-tpu-trace-lod: the ABBA certification of the trace LOD
 * governor against its control build, in real Chromium on a Spot L4.
 *
 * Each block runs ctrl, cand, cand, ctrl (A B B A), each run in a fresh Chrome
 * at 8K Ultra (1920x1080 CSS at DPR 4 = 7680x4320) on the synthetic photoreal
 * world (photoreal_tiles.mjs) under one network regime, with the app's own
 * settings (no knob is set from here: the candidate's governor ships in
 * google3d.js). Every run in a block flies the same three cold cells, so a
 * block is a matched set. One run:
 *
 *   1. boot at the waterfront and wait for a leaf and 3 s of quiet;
 *   2. orbit: drag the globe for 4 s, frame deltas from rAF (orbit_p95_ms);
 *   3. episodes (lod_episode.mjs): zoom_dive, orbit, fly_to, each into its
 *      own cold cell: tile_miss_stall_ms, settle_ms, blank frames;
 *   4. park: back to the boot view, wait until loaded and quiet, then measure
 *      the 7680x4320 drawing buffer, the error and knobs in force, the visible
 *      leaves and a Laplacian sharpness of the centre 1024x1024 pixels;
 *   5. idle: frames drawn over 3 s with nothing moving (idle_gpu_fps);
 *   6. heap (CDP JSHeapUsedSize after a full collection, and before it as
 *      `heap_mb_raw`) and every console or page error.
 *
 * Statistics are paired by block: per block, the mean of the two cand runs
 * minus the mean of the two ctrl runs; a two-sided one-sample t-test over the
 * blocks' differences (df = blocks - 1) gives the 95% CI and p.
 *
 *   node octave_work/lod_cert.mjs --ctrl $DIST_ctrl --cand $DIST_cand \
 *     --out cert.jsonl [--blocks 0-7] [--regime bench] [--dpr 4] [--seed N]
 *   node octave_work/lod_cert.mjs --summarize a.jsonl,b.jsonl [--out summary.json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REGIMES,
  TARGET,
  ALT_M,
  createLink,
  interceptTiles,
  startPreview,
  launchChrome,
  bootPhotoreal,
  coldCells,
  sleep,
  MAX_DEPTH,
} from './photoreal_tiles.mjs';
import { runEpisode } from './lod_episode.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SCENARIOS = Object.freeze(['zoom_dive', 'orbit', 'fly_to']);
export const ORDER = Object.freeze(['ctrl', 'cand', 'cand', 'ctrl']);
/** The KEEP guards besides the two paired improvements. */
export const GUARDS = Object.freeze({
  blank_frames: 0,
  parked_sharp: 16,
  idle_gpu_fps_max: 1.0,
  heap_mb_max: 150,
  errors: 0,
  sharpness_ratio_min: 0.97,
});
/**
 * The two kinds of request the guard sets aside, both failing the same way on
 * both arms: the recent-imagery layer's NASA CMR search fails its
 * cross-origin check from a loopback page (it did in every L4 trace episode),
 * and `vite preview` serves no `/api/` routes (the setup-status probe 404s;
 * `bench_gev.mjs` set `/api/` aside the same way). They are kept, counted per
 * arm, and reported as `external_errors`; any other console or page error
 * fails the gate.
 */
export const EXTERNAL_ERROR_HOST = 'https://cmr.earthdata.nasa.gov/';
const PREVIEW_API = /^http:\/\/127\.0\.0\.1:\d+\/api\//;
export function isExternalError(text, url = '') {
  return (
    url.startsWith(EXTERNAL_ERROR_HOST) ||
    text.startsWith(`Access to fetch at '${EXTERNAL_ERROR_HOST}`) ||
    PREVIEW_API.test(url)
  );
}

// ---------- statistics ----------

function logGamma(x) {
  const c = [
    76.18009172947146, -86.50532032941677, 24.01409824083091,
    -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5,
  ];
  let y = x;
  const t = x + 5.5 - (x + 0.5) * Math.log(x + 5.5);
  let s = 1.000000000190015;
  for (const ci of c) s += ci / ++y;
  return -t + Math.log((2.5066282746310005 * s) / x);
}

function betaCf(a, b, x) {
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  d = 1 / (Math.abs(d) < 1e-300 ? 1e-300 : d);
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));
    d = 1 + aa * d;
    d = 1 / (Math.abs(d) < 1e-300 ? 1e-300 : d);
    c = 1 + aa / c;
    h *= d * c;
    aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));
    d = 1 + aa * d;
    d = 1 / (Math.abs(d) < 1e-300 ? 1e-300 : d);
    c = 1 + aa / c;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-14) break;
  }
  return h;
}

/** Regularized incomplete beta I_x(a, b). */
function betaInc(a, b, x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(
    logGamma(a + b) -
      logGamma(a) -
      logGamma(b) +
      a * Math.log(x) +
      b * Math.log(1 - x),
  );
  return x < (a + 1) / (a + b + 2)
    ? (bt * betaCf(a, b, x)) / a
    : 1 - (bt * betaCf(b, a, 1 - x)) / b;
}

/** Two-sided p of Student's t with `df` degrees of freedom. */
export function tTwoSided(t, df) {
  return betaInc(df / 2, 0.5, df / (df + t * t));
}

/** The t quantile for a two-sided 95% interval, by bisection. */
export function t975(df) {
  let lo = 0;
  let hi = 100;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (tTwoSided(mid, df) > 0.05) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** One-sample t over paired differences: mean, 95% CI, t, p. */
export function pairedT(diffs) {
  const n = diffs.length;
  const mean = diffs.reduce((s, d) => s + d, 0) / n;
  if (n < 2) return { n, mean, ci95: [null, null], t: null, p: null };
  const sd = Math.sqrt(
    diffs.reduce((s, d) => s + (d - mean) ** 2, 0) / (n - 1),
  );
  const se = sd / Math.sqrt(n);
  const t = se > 0 ? mean / se : mean === 0 ? 0 : Math.sign(mean) * Infinity;
  const q = t975(n - 1);
  return {
    n,
    mean,
    sd,
    ci95: [mean - q * se, mean + q * se],
    t,
    p: Number.isFinite(t) ? tTwoSided(t, n - 1) : 0,
  };
}

const avg = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
const pct = (xs, q) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((q / 100) * s.length) - 1)];
};
const r2 = (x) =>
  x === null || x === undefined ? x : Math.round(x * 100) / 100;

/** The verdict over every run line of one or more cert files. */
export function summarize(runs) {
  const ok = runs.filter((r) => r.type === 'run');
  const blocks = [...new Set(ok.map((r) => r.block))].sort((a, b) => a - b);
  const metric = {
    tile_miss_stall_ms: (r) => r.tile_miss_stall_ms,
    zoom_dive_settle_ms: (r) => r.settle_ms?.zoom_dive,
    orbit_p95_ms: (r) => r.orbit_p95_ms,
    fly_to_settle_ms: (r) => r.settle_ms?.fly_to,
    orbit_settle_ms: (r) => r.settle_ms?.orbit,
    heap_mb: (r) => r.heap_mb,
    idle_gpu_fps: (r) => r.idle_gpu_fps,
  };
  const complete = blocks.filter((b) => {
    const arms = ok.filter((r) => r.block === b && !r.error);
    return (
      arms.filter((r) => r.arm === 'ctrl').length === 2 &&
      arms.filter((r) => r.arm === 'cand').length === 2
    );
  });
  const out = { blocks: complete.length, metrics: {} };
  for (const [name, get] of Object.entries(metric)) {
    const per = { ctrl: [], cand: [] };
    const diffs = [];
    for (const b of complete) {
      const arm = (a) =>
        ok.filter((r) => r.block === b && r.arm === a && !r.error).map(get);
      const c = arm('ctrl');
      const k = arm('cand');
      if (c.some((v) => v == null) || k.some((v) => v == null)) continue;
      per.ctrl.push(...c);
      per.cand.push(...k);
      diffs.push(avg(k) - avg(c));
    }
    const t = pairedT(diffs);
    out.metrics[name] = {
      ctrl_mean: r2(per.ctrl.length ? avg(per.ctrl) : null),
      cand_mean: r2(per.cand.length ? avg(per.cand) : null),
      delta_mean: r2(t.mean),
      delta_pct: per.ctrl.length ? r2((100 * t.mean) / avg(per.ctrl)) : null,
      ci95: t.ci95.map(r2),
      t: r2(t.t),
      p: t.p,
      n_blocks: t.n,
    };
  }
  const cand = ok.filter((r) => r.arm === 'cand' && complete.includes(r.block));
  const ctrl = ok.filter((r) => r.arm === 'ctrl' && complete.includes(r.block));
  // A parked cand view is sharp when its 8K buffer, error and leaves match its
  // block's ctrl views and its centre is at least as detailed (within 3%).
  const parkedSharp = cand.filter((r) => {
    const peers = ctrl.filter((c) => c.block === r.block);
    const p = r.parked;
    if (!p || p.width !== 7680 || p.height !== 4320) return false;
    return peers.every(
      (c) =>
        c.parked &&
        p.sse === c.parked.sse &&
        p.leaves >= c.parked.leaves &&
        p.sharpness >= GUARDS.sharpness_ratio_min * c.parked.sharpness,
    );
  }).length;
  const guards = {
    blank_frames: cand.reduce((s, r) => s + (r.blank ?? 0), 0),
    parked_sharp: parkedSharp,
    parked_runs: cand.length,
    idle_gpu_fps_max: Math.max(...cand.map((r) => r.idle_gpu_fps ?? Infinity)),
    heap_mb_max: Math.max(...cand.map((r) => r.heap_mb ?? Infinity)),
    heap_mb_raw_max: Math.max(...cand.map((r) => r.heap_mb_raw ?? Infinity)),
    ctrl_heap_mb_max: Math.max(...ctrl.map((r) => r.heap_mb ?? Infinity)),
    errors: cand.reduce((s, r) => s + r.errors.length, 0),
    ctrl_errors: ctrl.reduce((s, r) => s + r.errors.length, 0),
    external_errors: cand.reduce(
      (s, r) => s + (r.external_errors?.length ?? 0),
      0,
    ),
    ctrl_external_errors: ctrl.reduce(
      (s, r) => s + (r.external_errors?.length ?? 0),
      0,
    ),
    failed_runs: ok.filter((r) => r.error).length,
  };
  const better = (m) =>
    m.ci95[1] !== null && m.ci95[1] < 0 && m.p !== null && m.p < 0.05;
  const checks = {
    blocks: complete.length >= 8,
    tile_miss_stall_ms: better(out.metrics.tile_miss_stall_ms),
    zoom_dive_settle_ms: better(out.metrics.zoom_dive_settle_ms),
    blank_frames: guards.blank_frames === GUARDS.blank_frames,
    parked_sharp: parkedSharp >= GUARDS.parked_sharp,
    idle_gpu_fps: guards.idle_gpu_fps_max <= GUARDS.idle_gpu_fps_max,
    heap_mb: guards.heap_mb_max <= GUARDS.heap_mb_max,
    errors: guards.errors === GUARDS.errors,
  };
  out.guards = guards;
  out.checks = checks;
  out.verdict = Object.values(checks).every(Boolean) ? 'KEEP' : 'REJECT';
  return out;
}

// ---------- one run ----------

/** In the page: park at the boot view and measure the still frame. */
async function parkAndMeasure({ target, alt, idleMs, maxDepth }) {
  const C = window.__CESIUM__ || window.Cesium;
  const scene = window.__godsEyeView?.viewer?.scene;
  if (!C || !scene) throw new Error('No scene to park');
  let tileset;
  for (let i = 0; i < scene.primitives.length; i++) {
    const p = scene.primitives.get(i);
    if (p instanceof C.Cesium3DTileset) tileset = p;
  }
  const D2R = Math.PI / 180;
  scene.camera.setView({
    destination: C.Cartesian3.fromDegrees(target.lon, target.lat, alt),
    orientation: { heading: 0, pitch: -35 * D2R, roll: 0 },
  });
  const visible = new Set();
  const off = tileset.tileVisible.addEventListener((tile) => {
    const url = tile.content?.url;
    if (url) visible.add(new URL(url, location.href).pathname);
  });
  const draw = (before) =>
    new Promise((resolve) => {
      const remove = scene.postRender.addEventListener(() => {
        remove();
        resolve(before?.());
      });
      scene.requestRender();
    });
  const busy = () =>
    !tileset.tilesLoaded ||
    (tileset.statistics?.numberOfPendingRequests ?? 0) +
      (tileset.statistics?.numberOfTilesProcessing ?? 0) >
      0;
  // Draws 150 ms apart are idle draws to the adaptive pixel ratio (gaps over
  // its GAP_MS, too few for a window), so a parked view climbs back to the
  // display's own ratio, as it does for a user, before it is judged.
  const nativeWidth = Math.round(innerWidth * devicePixelRatio);
  const pace = () => new Promise((r) => setTimeout(r, 150));
  const ratioStart = performance.now();
  while (
    scene.drawingBufferWidth < nativeWidth &&
    performance.now() - ratioStart < 70000
  ) {
    await draw();
    await pace();
  }
  const ratioWaitMs = performance.now() - ratioStart;
  const end = performance.now() + 60000;
  let quiet = 0;
  while (quiet < 10 && performance.now() < end) {
    visible.clear();
    await draw();
    quiet = busy() || !visible.size ? 0 : quiet + 1;
    await pace();
  }
  // Two more draws so a knob handed back on parking is in force.
  await draw();
  visible.clear();
  const crop = document.createElement('canvas');
  const N = 1024;
  crop.width = N;
  crop.height = N;
  const ctx = crop.getContext('2d', { willReadFrequently: true });
  await draw(() => {
    const c = scene.canvas;
    ctx.drawImage(c, (c.width - N) / 2, (c.height - N) / 2, N, N, 0, 0, N, N);
  });
  off();
  const px = ctx.getImageData(0, 0, N, N).data;
  const lum = new Float32Array(N * N);
  for (let i = 0; i < N * N; i++)
    lum[i] = 0.299 * px[4 * i] + 0.587 * px[4 * i + 1] + 0.114 * px[4 * i + 2];
  let s = 0;
  let s2 = 0;
  let n = 0;
  for (let y = 1; y < N - 1; y++)
    for (let x = 1; x < N - 1; x++) {
      const i = y * N + x;
      const l = 4 * lum[i] - lum[i - 1] - lum[i + 1] - lum[i - N] - lum[i + N];
      s += l;
      s2 += l * l;
      n++;
    }
  const sharpness = s2 / n - (s / n) ** 2;
  const leaves = [...visible].filter((v) =>
    v.includes(`/glb/${maxDepth}/`),
  ).length;
  const depths = {};
  for (const v of visible) {
    const m = v.match(/\/glb\/(\d+)\//);
    if (m) depths[m[1]] = (depths[m[1]] || 0) + 1;
  }
  // Idle: frames drawn with nothing moving and nothing asked for.
  await new Promise((r) => setTimeout(r, 500));
  let frames = 0;
  const offIdle = scene.postRender.addEventListener(() => frames++);
  await new Promise((r) => setTimeout(r, idleMs));
  offIdle();
  return {
    parked: {
      width: scene.drawingBufferWidth,
      height: scene.drawingBufferHeight,
      sse: tileset.maximumScreenSpaceError,
      skipLevels: tileset.skipLevels,
      cullRequestsWhileMovingMultiplier:
        tileset.cullRequestsWhileMovingMultiplier,
      maximumRequests: C.RequestScheduler.maximumRequests,
      visible: visible.size,
      leaves,
      depths,
      sharpness,
      loaded: !busy(),
      ratio_wait_ms: ratioWaitMs,
    },
    idle_gpu_fps: (frames * 1000) / idleMs,
  };
}

async function oneRun({ arm, url, block, slot, cells, args }) {
  const browser = await launchChrome();
  const errors = [];
  const externalErrors = [];
  const rec = {
    type: 'run',
    block,
    slot,
    arm,
    regime: args.regime,
    t: Date.now(),
    errors,
    external_errors: externalErrors,
    error: null,
  };
  try {
    const page = await browser.newPage();
    page.on('pageerror', (e) =>
      errors.push(`page: ${String(e.message || e).slice(0, 300)}`),
    );
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      const url = m.location()?.url ?? '';
      const text = m.text().slice(0, 300);
      if (isExternalError(text, url)) {
        externalErrors.push(text);
      } else {
        errors.push(url ? `${text} @ ${url.slice(0, 200)}` : text);
      }
    });
    await page.setViewport({
      width: 1920,
      height: 1080,
      deviceScaleFactor: args.dpr,
    });
    const { log, cdp } = await interceptTiles(page, {
      link: createLink(REGIMES[args.regime], args.seed + block),
    });
    rec.boot_ms = await bootPhotoreal(page, url, { preset: 'ultra', log });
    rec.gpu = await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl2');
      const ext = gl?.getExtension('WEBGL_debug_renderer_info');
      return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null;
    });

    // Orbit drag, frame deltas by rAF.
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
    await page.mouse.move(960, 540);
    await page.mouse.down();
    for (let step = 1; step <= 40; step++) {
      await page.mouse.move(960 + step * 9, 540 - Math.sin(step * 0.2) * 50, {
        steps: 1,
      });
      await sleep(60);
    }
    await page.mouse.up();
    const deltas = await framesP;
    rec.orbit_p95_ms = pct(deltas, 95);
    rec.orbit_p50_ms = pct(deltas, 50);
    rec.orbit_frames = deltas.length;
    await sleep(1500);

    rec.tile_miss_stall_ms = 0;
    rec.blank = 0;
    rec.settle_ms = {};
    rec.stall_ms = {};
    rec.episodes = {};
    for (const scenario of SCENARIOS) {
      const res = await page.evaluate(runEpisode, {
        scenario,
        cell: cells[scenario],
        knobs: null,
        timeoutMs: 90000,
        thumb: false,
      });
      rec.tile_miss_stall_ms += res.tile_miss_stall_ms;
      rec.blank += res.blank;
      rec.settle_ms[scenario] = res.settle_ms;
      rec.stall_ms[scenario] = res.tile_miss_stall_ms;
      rec.episodes[scenario] = {
        frames: res.frames,
        move_frames: res.move_frames,
        duration_ms: res.duration_ms,
        width: res.width,
        height_px: res.height_px,
        sse: res.sse,
        visible_depths: res.visible_depths,
        leaves: res.visible.filter((v) => v.includes(`/glb/${MAX_DEPTH}/`))
          .length,
      };
      const quietEnd = Date.now() + 10000;
      while (log.inflight > 0 && Date.now() < quietEnd) await sleep(100);
    }

    Object.assign(
      rec,
      await page.evaluate(parkAndMeasure, {
        target: TARGET,
        alt: ALT_M,
        idleMs: 3000,
        maxDepth: MAX_DEPTH,
      }),
    );
    // Heap: what the page keeps, after a full collection (the parked
    // sampler's own pixel arrays and streaming garbage are not the app's), and
    // the uncollected reading beside it.
    const jsHeap = async () => {
      const metrics = await cdp
        .send('Performance.getMetrics')
        .catch(() => null);
      const heap =
        metrics?.metrics?.find((m) => m.name === 'JSHeapUsedSize')?.value ??
        (await page.evaluate(() => performance.memory?.usedJSHeapSize ?? null));
      return heap == null ? null : heap / 2 ** 20;
    };
    rec.heap_mb_raw = await jsHeap();
    await cdp.send('HeapProfiler.collectGarbage').catch(() => null);
    rec.heap_mb = await jsHeap();
    rec.requests = log.tiles.length;
  } catch (e) {
    rec.error = String(e.message || e).slice(0, 500);
  } finally {
    await browser.close().catch(() => {});
  }
  return rec;
}

// ---------- main ----------

async function main() {
  const args = {
    ctrl: null,
    cand: null,
    out: null,
    blocks: [0, 7],
    regime: 'bench',
    dpr: 4,
    seed: 20261217,
    summarize: null,
    repoRoot: path.resolve(__dirname, '..'),
  };
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i];
    const v = () => process.argv[++i];
    if (a === '--ctrl') args.ctrl = path.resolve(v());
    else if (a === '--cand') args.cand = path.resolve(v());
    else if (a === '--out') args.out = path.resolve(v());
    else if (a === '--blocks') args.blocks = v().split('-').map(Number);
    else if (a === '--regime') args.regime = v();
    else if (a === '--dpr') args.dpr = Number(v());
    else if (a === '--seed') args.seed = Number(v());
    else if (a === '--summarize') args.summarize = v().split(',');
    else if (a === '--repo-root') args.repoRoot = path.resolve(v());
    else throw new Error(`unknown arg ${a}`);
  }
  if (args.summarize) {
    const runs = args.summarize.flatMap((f) =>
      fs
        .readFileSync(f, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
    );
    const s = summarize(runs);
    const text = JSON.stringify(s, null, 2);
    if (args.out) fs.writeFileSync(args.out, text + '\n');
    console.log(text);
    return;
  }
  if (!args.ctrl || !args.cand || !args.out)
    throw new Error('--ctrl, --cand and --out are required');
  if (!REGIMES[args.regime]) throw new Error(`unknown regime ${args.regime}`);
  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  const write = (o) => fs.appendFileSync(args.out, JSON.stringify(o) + '\n');

  // Three cold cells per block, the same for all four of its runs.
  const cells = coldCells();
  let a = args.seed >>> 0;
  const rnd = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = cells.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [cells[i], cells[j]] = [cells[j], cells[i]];
  }

  const previews = {
    ctrl: await startPreview(args.repoRoot, args.ctrl),
    cand: await startPreview(args.repoRoot, args.cand),
  };
  write({
    type: 'meta',
    regime: args.regime,
    link: REGIMES[args.regime],
    dpr: args.dpr,
    seed: args.seed,
    blocks: args.blocks,
    order: ORDER,
    scenarios: SCENARIOS,
    guards: GUARDS,
    t: Date.now(),
  });
  try {
    for (let block = args.blocks[0]; block <= args.blocks[1]; block++) {
      const own = {};
      SCENARIOS.forEach(
        (s, i) => (own[s] = cells[(3 * block + i) % cells.length]),
      );
      for (const [slot, arm] of ORDER.entries()) {
        const rec = await oneRun({
          arm,
          url: previews[arm].url,
          block,
          slot,
          cells: own,
          args,
        });
        write(rec);
        process.stderr.write(
          `[block ${block} ${slot} ${arm}] stall=${r2(rec.tile_miss_stall_ms)} dive_settle=${r2(rec.settle_ms?.zoom_dive)} orbit_p95=${r2(rec.orbit_p95_ms)} park=${rec.parked?.width}x${rec.parked?.height} sse=${rec.parked?.sse} leaves=${rec.parked?.leaves} sharp=${r2(rec.parked?.sharpness)} idle=${r2(rec.idle_gpu_fps)} heap=${r2(rec.heap_mb)} blank=${rec.blank} errors=${rec.errors.length} external=${rec.external_errors.length}${rec.error ? ' ERR ' + rec.error : ''}\n`,
        );
      }
    }
  } finally {
    await previews.ctrl.stop();
    await previews.cand.stop();
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
