#!/usr/bin/env node
/**
 * Phase 1 of gev-opt-tpu-trace-lod: real per-frame Cesium 3D Tiles telemetry.
 *
 * One fresh Chrome page per network regime, booted at 8K Ultra on the
 * synthetic photoreal world (photoreal_tiles.mjs). Each episode flies one
 * camera script (zoom_dive, orbit, pan, fly_to) into a depth-4 cell no
 * earlier episode on the page has visited, under sampled Cesium3DTileset and
 * RequestScheduler knobs for the moving and settling phases, and writes one
 * JSONL line: the knobs, the outcome (tile_miss_stall_ms, settle_ms, blank
 * frames, the visible leaf set), per-frame rows and the tile requests the
 * episode made (from the interceptor's log, in Date.now ms).
 *
 *   node octave_work/trace_capture.mjs --dist dist_photoreal --out traces.jsonl \
 *     [--regimes bench,far,...] [--seed N] [--deadline-min 40] [--max-episodes N] [--dpr 4]
 *     [--design random|factorial]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REGIMES,
  createLink,
  interceptTiles,
  startPreview,
  launchChrome,
  bootPhotoreal,
  coldCells,
  MAX_DEPTH,
} from './photoreal_tiles.mjs';
import { runEpisode } from './lod_episode.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = {
  dist: null,
  out: null,
  regimes: ['bench'],
  seed: 20261216,
  deadlineMin: 40,
  maxEpisodes: Infinity,
  dpr: 4,
  repoRoot: path.resolve(__dirname, '..'),
  design: 'random',
};
for (let i = 2; i < process.argv.length; i += 1) {
  const a = process.argv[i];
  if (a === '--dist') args.dist = path.resolve(process.argv[++i]);
  else if (a === '--out') args.out = path.resolve(process.argv[++i]);
  else if (a === '--regimes') args.regimes = process.argv[++i].split(',');
  else if (a === '--seed') args.seed = Number(process.argv[++i]);
  else if (a === '--deadline-min') args.deadlineMin = Number(process.argv[++i]);
  else if (a === '--max-episodes') args.maxEpisodes = Number(process.argv[++i]);
  else if (a === '--dpr') args.dpr = Number(process.argv[++i]);
  else if (a === '--repo-root') args.repoRoot = path.resolve(process.argv[++i]);
  else if (a === '--design') args.design = process.argv[++i];
  else throw new Error(`unknown arg ${a}`);
}
if (!args.dist || !args.out) throw new Error('--dist and --out are required');
for (const r of args.regimes)
  if (!REGIMES[r]) throw new Error(`unknown regime ${r}`);

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Values each knob is swept over (the shipped value is always one of them). */
const SPACE = {
  maximumScreenSpaceError: [24, 32, 48, 64],
  skipLevelOfDetail: [false, true],
  baseScreenSpaceError: [256, 1024, 4096],
  skipScreenSpaceErrorFactor: [4, 16, 32],
  skipLevels: [0, 1, 2, 3],
  immediatelyLoadDesiredLevelOfDetail: [false, true],
  loadSiblings: [false, true],
  cullRequestsWhileMoving: [false, true],
  cullRequestsWhileMovingMultiplier: [15, 30, 60, 120, 240],
  progressiveResolutionHeightFraction: [0, 0.25, 0.5],
  foveatedScreenSpaceError: [false, true],
  foveatedConeSize: [0.1, 0.35, 0.6],
  foveatedTimeDelay: [0, 0.05, 0.2],
  dynamicScreenSpaceError: [false, true],
  dynamicScreenSpaceErrorDensity: [5e-5, 2e-4, 8e-4],
  dynamicScreenSpaceErrorFactor: [4, 16, 32],
  maximumRequests: [12, 24, 48, 96],
  requestsByServer: [6, 18, 36, 72],
};
// Settled detail must stay the shipped detail, so settling never coarsens SSE.
const SETTLE_KEYS = Object.keys(SPACE).filter(
  (k) => k !== 'maximumScreenSpaceError',
);
const SCENARIOS = ['zoom_dive', 'zoom_dive', 'orbit', 'pan', 'fly_to'];

function sampleKnobs(r) {
  const pick = (k) => SPACE[k][Math.floor(r() * SPACE[k].length)];
  const u = r();
  if (u < 0.15) return { design: 'control', move: {}, settle: {} };
  if (u < 0.55) {
    // One factor at a time, in one phase or both.
    const phase = r() < 0.6 ? 'move' : r() < 0.5 ? 'settle' : 'both';
    const keys = phase === 'settle' ? SETTLE_KEYS : Object.keys(SPACE);
    const k = keys[Math.floor(r() * keys.length)];
    const v = pick(k);
    const move = phase !== 'settle' ? { [k]: v } : {};
    const settle =
      phase !== 'move' && k !== 'maximumScreenSpaceError' ? { [k]: v } : {};
    return { design: `ofat_${phase}`, move, settle };
  }
  const move = {};
  const settle = {};
  for (const k of Object.keys(SPACE)) if (r() < 0.35) move[k] = pick(k);
  for (const k of SETTLE_KEYS) if (r() < 0.25) settle[k] = pick(k);
  return { design: 'multi', move, settle };
}

/**
 * Two-level factorial: every factor is flipped to its alternative by its own
 * fair coin, separately for the moving and the settling phase. Each main
 * effect is then estimated from half the episodes against the other half,
 * which the random design (many knobs, many levels, a few episodes each) could
 * not separate from the cell-to-cell noise.
 */
const FACTORS = {
  maximumScreenSpaceError: 32,
  skipLevelOfDetail: false,
  skipLevels: 2,
  immediatelyLoadDesiredLevelOfDetail: true,
  loadSiblings: true,
  cullRequestsWhileMoving: false,
  progressiveResolutionHeightFraction: 0,
  foveatedScreenSpaceError: false,
  dynamicScreenSpaceError: false,
  maximumRequests: 96,
  requestsByServer: 36,
};

function sampleFactorial(r) {
  const move = {};
  const settle = {};
  for (const [k, v] of Object.entries(FACTORS)) {
    if (r() < 0.5) move[k] = v;
    if (k !== 'maximumScreenSpaceError' && r() < 0.5) settle[k] = v;
  }
  return { design: 'factorial', move, settle };
}
if (!['random', 'factorial'].includes(args.design))
  throw new Error(`unknown design ${args.design}`);
const sample = args.design === 'factorial' ? sampleFactorial : sampleKnobs;

const t0 = Date.now();
const deadline = t0 + args.deadlineMin * 60000;
fs.mkdirSync(path.dirname(args.out), { recursive: true });
const out = fs.createWriteStream(args.out, { flags: 'a' });
const write = (o) =>
  new Promise((res) => out.write(JSON.stringify(o) + '\n', res));

const preview = await startPreview(args.repoRoot, args.dist);
let total = 0;
try {
  for (const [pi, regimeName] of args.regimes.entries()) {
    if (Date.now() > deadline || total >= args.maxEpisodes) break;
    const r = rng(args.seed + 7919 * pi);
    const browser = await launchChrome();
    const consoleErrors = [];
    try {
      const page = await browser.newPage();
      page.on('pageerror', (e) =>
        consoleErrors.push(String(e.message || e).slice(0, 300)),
      );
      page.on(
        'console',
        (m) =>
          m.type() === 'error' && consoleErrors.push(m.text().slice(0, 300)),
      );
      await page.setViewport({
        width: 1920,
        height: 1080,
        deviceScaleFactor: args.dpr,
      });
      const { log } = await interceptTiles(page, {
        link: createLink(REGIMES[regimeName], args.seed + pi),
      });
      const bootMs = await bootPhotoreal(page, preview.url, {
        preset: 'ultra',
        log,
      });
      const gpu = await page.evaluate(() => {
        const gl = document.createElement('canvas').getContext('webgl2');
        const ext = gl?.getExtension('WEBGL_debug_renderer_info');
        return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null;
      });
      await write({
        type: 'page',
        regime: regimeName,
        link: REGIMES[regimeName],
        seed: args.seed,
        page: pi,
        boot_ms: bootMs,
        gpu,
        t: Date.now(),
      });
      process.stderr.write(`[${regimeName}] boot ${bootMs} ms on ${gpu}\n`);
      const cells = coldCells();
      for (let i = cells.length - 1; i > 0; i--) {
        const j = Math.floor(r() * (i + 1));
        [cells[i], cells[j]] = [cells[j], cells[i]];
      }
      for (const [ei, cell] of cells.entries()) {
        if (Date.now() > deadline || total >= args.maxEpisodes) break;
        const scenario = SCENARIOS[Math.floor(r() * SCENARIOS.length)];
        const knobs = sample(r);
        const mark = log.tiles.length;
        const before = consoleErrors.length;
        let res;
        let error = null;
        try {
          res = await page.evaluate(runEpisode, {
            scenario,
            cell,
            knobs: { move: knobs.move, settle: knobs.settle },
            timeoutMs: 60000,
            thumb: false,
          });
        } catch (e) {
          error = String(e.message || e).slice(0, 300);
        }
        // Let in-flight responses land so the next episode starts clean.
        const quietEnd = Date.now() + 10000;
        while (log.inflight > 0 && Date.now() < quietEnd)
          await new Promise((s) => setTimeout(s, 100));
        const reqs = log.tiles
          .slice(mark)
          .map((t) => [
            t.kind === 'glb' ? 1 : t.kind === 'ext' ? 2 : 0,
            t.depth,
            t.start,
            t.end,
            t.bytes,
          ]);
        const heap = await page
          .evaluate(() => performance.memory?.usedJSHeapSize ?? null)
          .catch(() => null);
        const rec = {
          type: 'episode',
          regime: regimeName,
          page: pi,
          episode: ei,
          cell: [cell.x, cell.y],
          scenario,
          design: knobs.design,
          move: knobs.move,
          settle: knobs.settle,
          error,
          console_errors: consoleErrors.slice(before),
          heap_bytes: heap,
          requests: reqs,
          request_columns: [
            'kind(1 glb,2 ext)',
            'depth',
            'start',
            'end',
            'bytes',
          ],
        };
        if (res) {
          const { visible, ...rest } = res;
          Object.assign(rec, rest, {
            visible_leaves: visible.filter((v) =>
              v.includes(`/glb/${MAX_DEPTH}/`),
            ).length,
            visible_count: visible.length,
          });
        }
        await write(rec);
        total++;
        process.stderr.write(
          `[${regimeName} #${ei}] ${scenario} ${knobs.design} stall=${res ? Math.round(res.tile_miss_stall_ms) : '-'} settle=${res ? Math.round(res.settle_ms) : '-'} frames=${res?.frames ?? '-'} reqs=${reqs.length}${error ? ' ERR ' + error : ''}\n`,
        );
        if (error && /Target closed|Session closed|crash/i.test(error)) break;
      }
    } finally {
      await browser.close().catch(() => {});
    }
  }
} finally {
  await preview.stop();
  await new Promise((res) => out.end(res));
}
process.stderr.write(
  `done: ${total} episodes in ${Math.round((Date.now() - t0) / 1000)} s\n`,
);
