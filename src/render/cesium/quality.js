/**
 * @module render/cesium/quality
 * @description The Cesium renderer's quality port
 * (`src/render/contract/quality.d.ts`) over a widget or viewer someone else
 * made and configured. It supports the settings Cesium has a knob for:
 *
 * - `pixelRatio`: drawing-buffer pixels per CSS pixel. A number above 0 is
 *   that ratio, fixed (the widget's `resolutionScale` at the browser's
 *   recommended resolution, which Cesium takes as one pixel per CSS pixel).
 *   0 is the display's own: Cesium's `useBrowserRecommendedResolution` off,
 *   so a 3x phone draws 3 pixels per CSS pixel, not 1. With `adaptive`, a
 *   ratio of 0, or the display's own ratio asked for by number, follows
 *   `adaptiveResolution.js`: stepped down the ladder (3, 2, 1.5, 1) while
 *   the median frame runs over budget during motion, straight back to the
 *   display's ratio once the view settles.
 * - `msaa`: the scene's `msaaSamples` (0 is Cesium's 1, off), listed only
 *   when the context can multisample.
 * - `shadows`: the scene's shadow map, on or off.
 * - `tiles3dDetail` and `terrainDetail`: each 3D tileset's and the globe's
 *   `maximumScreenSpaceError`, as their own value at 1 and up to 8 times it
 *   at 0. While tile detail is lowered, a tileset added later is brought
 *   to it on the next drawn frame; an error is written only when it
 *   changes, since each write resets the tileset's memory-adjusted error.
 * - `targetFps`: a cap on the loop's frame rate, 0 for none (`fpsCap`: by
 *   default the frame port's own `setTargetFps`; the renderer's ports keep
 *   it apart from the rate the application sets there, and draw at the
 *   lower of the two).
 *
 * Building the port changes nothing in the scene; each setting is applied
 * when it is first set, and a detail set back to 1 hands each tileset and
 * the globe the error it had (or was given since). Frame signals carry the
 * CPU time of each drawn tick, from the tick's start (before any frame
 * listener) to the end of its draw. Where the context has
 * `EXT_disjoint_timer_query_webgl2` (the `gpuTiming` capability), each drawn
 * frame is timed on the GPU too, from `preRender` to `postRender`, while
 * anyone listens; a frame's GPU time comes back a frame or more later, so a
 * signal carries `gpuMs` of the latest frame whose timing has come back (none
 * until the first does, and a timing the GPU marks disjoint is dropped).
 */
import * as Cesium from 'cesium';
import { listenerList } from './common.js';
import { webglContext } from './internals.js';
import { createAdaptiveRatio } from './adaptiveResolution.js';

/** Timer queries kept waiting at most: past it, the oldest is dropped. */
const MAX_PENDING_QUERIES = 8;

/**
 * The context's GPU timer extension, or null where it has none (WebGL 1, or
 * a GPU or browser without timer queries).
 * @param {WebGL2RenderingContext|object|undefined} gl
 */
export function gpuTimerOf(gl) {
  if (typeof gl?.createQuery !== 'function') return null;
  try {
    return gl.getExtension?.('EXT_disjoint_timer_query_webgl2') ?? null;
  } catch {
    return null;
  }
}

/**
 * Times frames on the GPU with timer queries: `begin()` before a frame's
 * draw, `end()` after it, and `latest()` the milliseconds of the newest frame
 * whose timing has come back.
 */
function createGpuTimer(gl, ext) {
  const pending = [];
  const free = [];
  let active = null;
  let latestMs;
  function poll() {
    while (pending.length > 0) {
      const query = pending[0];
      if (!gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) break;
      pending.shift();
      const ns = gl.getQueryParameter(query, gl.QUERY_RESULT);
      if (!gl.getParameter(ext.GPU_DISJOINT_EXT)) latestMs = ns / 1e6;
      free.push(query);
    }
  }
  return {
    begin() {
      if (active) this.end();
      active = free.pop() ?? gl.createQuery();
      gl.beginQuery(ext.TIME_ELAPSED_EXT, active);
    },
    end() {
      if (!active) return;
      gl.endQuery(ext.TIME_ELAPSED_EXT);
      pending.push(active);
      active = null;
      if (pending.length > MAX_PENDING_QUERIES) gl.deleteQuery(pending.shift());
      poll();
    },
    latest: () => latestMs,
    dispose() {
      if (active) gl.endQuery(ext.TIME_ELAPSED_EXT);
      for (const query of [active, ...pending, ...free])
        if (query) gl.deleteQuery(query);
      active = null;
      pending.length = 0;
      free.length = 0;
    },
  };
}

/**
 * Calls `touch` on a drag (a pointer move with a button down), a wheel or a
 * touch move over `target`. Passive listeners; returns the remover.
 * @param {EventTarget | null | undefined} target
 * @param {() => void} touch
 * @returns {() => void}
 */
function watchNavigationInput(target, touch) {
  if (!target?.addEventListener) return () => {};
  const onMove = (e) => {
    if (e.buttons) touch();
  };
  const opts = { passive: true, capture: true };
  target.addEventListener('pointermove', onMove, opts);
  target.addEventListener('pointerdown', touch, opts);
  target.addEventListener('wheel', touch, opts);
  target.addEventListener('touchmove', touch, opts);
  return () => {
    target.removeEventListener('pointermove', onMove, opts);
    target.removeEventListener('pointerdown', touch, opts);
    target.removeEventListener('wheel', touch, opts);
    target.removeEventListener('touchmove', touch, opts);
  };
}

const MSAA_OPTIONS = Object.freeze([0, 2, 4, 8]);
/** Screen-space error at detail 0, as a multiple of the error at detail 1. */
const COARSEST = 8;
const MAX_PIXEL_RATIO = 4;
/** The camera moved between frames by more than this, metres. */
const CAMERA_EPS_M = 0.01;
/** A drag, wheel or touch this recent counts as the user moving the view, ms. */
const INPUT_ACTIVE_MS = 400;
/** Shared, never mutated: the empty reasons and holds of an idle frame. */
const NONE = Object.freeze([]);
const MAX_FPS = 240;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
/** `value` as a number in range, or null when it is not a number. */
const inRange = (value, min, max) => {
  const n = Number(value);
  return Number.isFinite(n) ? clamp(n, min, max) : null;
};

/** The screen-space error multiplier for a detail, 0..1. */
export const errorFactor = (detail) => COARSEST ** (1 - clamp(detail, 0, 1));

/**
 * The 3D tilesets in a primitive collection, nested collections included.
 * @param {object} collection
 * @param {(p: object) => boolean} isTileset
 * @param {(p: object) => boolean} isCollection
 * @param {object[]} [out]
 */
function tilesetsIn(collection, isTileset, isCollection, out = []) {
  for (let i = 0; i < collection.length; i++) {
    const primitive = collection.get(i);
    if (isTileset(primitive)) out.push(primitive);
    else if (isCollection(primitive))
      tilesetsIn(primitive, isTileset, isCollection, out);
  }
  return out;
}

/**
 * @param {object} widget A Cesium `CesiumWidget` or `Viewer`.
 * @param {{
 *   frame: import('../contract/frame').FramePort,
 *   report: (error: unknown) => void,
 *   isTileset?: (p: object) => boolean,
 *   isCollection?: (p: object) => boolean,
 *   limits?: {maximumTextureSize: number, maximumSamples: number},
 *   tickStarted?: () => number,
 *   gl?: object,
 *   adaptive?: boolean,
 *   devicePixelRatio?: () => number,
 * }} options `adaptive` steps the display's ratio down under load while
 *   `pixelRatio` is 0 (the application's renderer; off for conformance). `gl` is the WebGL context GPU timing reads (the scene's by
 *   default). `tickStarted` is when the tick under way started, on the
 *   `performance.now()` clock; without it the port times from its own
 *   preUpdate listener. Tests pass the predicates and limits; they default
 *   to Cesium's classes and context limits.
 * @returns {{port: import('../contract/quality').QualityPort,
 *   dispose: () => void}}
 */
export function createCesiumQuality(
  widget,
  {
    frame,
    report,
    isTileset = (p) => p instanceof Cesium.Cesium3DTileset,
    isCollection = (p) => p instanceof Cesium.PrimitiveCollection,
    limits = Cesium.ContextLimits,
    tickStarted = null,
    gl = webglContext(widget.scene),
    adaptive = false,
    devicePixelRatio = () => globalThis.devicePixelRatio || 1,
    fpsCap = {
      get: () => frame.diagnostics?.().targetFps ?? 0,
      set: (fps) => frame.setTargetFps(fps),
    },
  },
) {
  const scene = widget.scene;
  const timerExt = gpuTimerOf(gl);
  const gpuTimer = timerExt ? createGpuTimer(gl, timerExt) : null;
  let disposed = false;
  const gone = () => disposed || scene.isDestroyed?.() === true;

  /** The multisample counts the context can draw with; 0 is off. */
  const msaaOptions = () =>
    scene.msaaSupported
      ? MSAA_OPTIONS.filter((n) => n <= limits.maximumSamples)
      : [];

  // What the scene had before the port first changed it: the defaults.
  const builtFps = fpsCap.get();
  let msaaAtBuild = null;
  let shadowsAtBuild = null;
  // Cesium clamps the count to the context's only when it is set.
  const toContractMsaa = (samples) =>
    samples > 1 ? Math.min(samples, limits.maximumSamples) : 0;
  const builtMsaa = () => msaaAtBuild ?? toContractMsaa(scene.msaaSamples);
  const builtShadows = () =>
    shadowsAtBuild ?? Boolean(scene.shadowMap?.enabled);

  /** The camera's world position at the last drawn frame (scratch). */
  const camPos = new Float64Array(3);
  /** performance.now() of the last drag/wheel/touch on the canvas. */
  let inputAt = -Infinity;
  let pixelRatio = 0;
  /** Whether the adaptive ladder sets the ratio: a setting of 0, or the
   *  display's own ratio asked for by number (Ultra on any display, High on
   *  a 2x one). */
  let followsAdaptive = true;
  /** MSAA samples set aside while the adaptive ladder is stepped down. */
  let msaaStash = null;

  /** Draws at `ratio` drawing-buffer pixels per CSS pixel, from the display's. */
  function applyNative(ratio) {
    if (gone()) return;
    const scale = ratio / devicePixelRatio();
    if (widget.useBrowserRecommendedResolution !== false)
      widget.useBrowserRecommendedResolution = false;
    if (widget.resolutionScale !== scale) widget.resolutionScale = scale;
    frame.requestRender?.('quality');
  }
  const adaptiveRatio = adaptive
    ? createAdaptiveRatio({
        display: devicePixelRatio,
        onChange: (ratio) => {
          globalThis.__gevAdaptiveTrace?.push(['change', Math.round(performance.now()), ratio]);
          if (followsAdaptive) applyNative(ratio);
          // MSAA x4 costs a whole frame at the floor rung on an L4 (diag2:
          // floor p50 50 -> 33.3 ms with it off). Drop it while stepped down,
          // give it back when the ratio recovers, unless the user changed it.
          const stepped = ratio < devicePixelRatio();
          if (stepped && msaaStash === null && scene.msaaSamples > 1) {
            msaaStash = scene.msaaSamples;
            scene.msaaSamples = 1;
          } else if (!stepped && msaaStash !== null) {
            if (scene.msaaSamples === 1) scene.msaaSamples = msaaStash;
            msaaStash = null;
          }
        },
      })
    : null;

  // Each detail and the errors it was applied over.
  const detail = { tiles: 1, terrain: 1 };
  /** Tileset (or the globe) → {own, applied}. */
  const errors = new Map();
  let offWatch = null;

  /** Brings `target`'s error to `factor` times its own. */
  function applyError(target, factor) {
    let entry = errors.get(target);
    const current = target.maximumScreenSpaceError;
    // A value someone set since is its own from then on.
    if (!entry || current !== entry.applied)
      entry = { own: current, applied: current };
    entry.applied = entry.own * factor;
    if (target.maximumScreenSpaceError !== entry.applied)
      target.maximumScreenSpaceError = entry.applied;
    errors.set(target, entry);
  }

  /** Hands `target` back its own error, unless someone set one since. */
  function restoreError(target) {
    const entry = errors.get(target);
    if (entry && target.maximumScreenSpaceError === entry.applied)
      target.maximumScreenSpaceError = entry.own;
    errors.delete(target);
  }

  /** Brings every tileset in the scene to the tile detail. */
  function applyTiles() {
    if (gone()) return;
    const tilesets = scene.primitives
      ? tilesetsIn(scene.primitives, isTileset, isCollection)
      : [];
    const live = new Set(tilesets);
    // One taken out of the scene gets its own error back.
    for (const target of [...errors.keys()])
      if (target === scene.globe) continue;
      else if (target.isDestroyed?.()) {
        errors.delete(target);
      } else if (!live.has(target)) restoreError(target);
    for (const tileset of tilesets)
      if (detail.tiles === 1) restoreError(tileset);
      else applyError(tileset, errorFactor(detail.tiles));
    // Tilesets come and go: while tile detail is lowered, each drawn frame
    // looks, before the tilesets update.
    const lowered = detail.tiles !== 1;
    if (lowered && !offWatch)
      offWatch = scene.preRender.addEventListener(applyTiles);
    else if (!lowered && offWatch) {
      offWatch();
      offWatch = null;
    }
  }

  function applyTerrain() {
    if (gone() || !scene.globe) return;
    if (detail.terrain === 1) restoreError(scene.globe);
    else applyError(scene.globe, errorFactor(detail.terrain));
  }

  function knobs() {
    const list = [
      {
        key: 'pixelRatio',
        kind: 'number',
        min: 0,
        max: MAX_PIXEL_RATIO,
        default: 0,
        cost: 1,
      },
    ];
    const msaa = msaaOptions();
    if (msaa.length > 1)
      list.push({
        key: 'msaa',
        kind: 'enum',
        options: msaa,
        default: builtMsaa(),
        cost: 0.4,
      });
    if (scene.shadowMap)
      list.push({
        key: 'shadows',
        kind: 'boolean',
        default: builtShadows(),
        cost: 0.6,
      });
    list.push(
      {
        key: 'tiles3dDetail',
        kind: 'number',
        min: 0,
        max: 1,
        default: 1,
        cost: 0.8,
        couples: ['lower detail lowers height accuracy'],
      },
      {
        key: 'terrainDetail',
        kind: 'number',
        min: 0,
        max: 1,
        default: 1,
        cost: 0.4,
        couples: ['lower detail lowers height accuracy'],
      },
      {
        key: 'targetFps',
        kind: 'number',
        min: 0,
        max: MAX_FPS,
        default: builtFps,
        cost: 0.2,
      },
    );
    return list;
  }

  const setters = {
    pixelRatio(value) {
      const ratio = inRange(value, 0, MAX_PIXEL_RATIO);
      if (ratio === null) return;
      pixelRatio = ratio;
      adaptiveRatio?.reset();
      followsAdaptive =
        ratio === 0 || (adaptiveRatio !== null && ratio === devicePixelRatio());
      if (followsAdaptive) {
        applyNative(adaptiveRatio?.ratio() ?? devicePixelRatio());
        return;
      }
      widget.useBrowserRecommendedResolution = true;
      widget.resolutionScale = ratio;
    },
    msaa(value) {
      const options = msaaOptions();
      if (options.length <= 1) return false;
      msaaAtBuild ??= toContractMsaa(scene.msaaSamples);
      // The most samples the context has, up to the count asked for.
      const asked = inRange(value, 0, Infinity);
      if (asked === null) return;
      const samples = options.filter((n) => n <= asked).pop() ?? 0;
      scene.msaaSamples = samples || 1;
    },
    shadows(value) {
      if (!scene.shadowMap) return false;
      shadowsAtBuild ??= Boolean(scene.shadowMap.enabled);
      scene.shadowMap.enabled = Boolean(value);
    },
    tiles3dDetail(value) {
      detail.tiles = inRange(value, 0, 1) ?? detail.tiles;
      applyTiles();
    },
    terrainDetail(value) {
      detail.terrain = inRange(value, 0, 1) ?? detail.terrain;
      applyTerrain();
    },
    targetFps(value) {
      const fps = inRange(value, 0, MAX_FPS);
      if (fps !== null) fpsCap.set(fps);
    },
  };

  function get() {
    const settings = {
      pixelRatio,
      tiles3dDetail: detail.tiles,
      terrainDetail: detail.terrain,
      targetFps: fpsCap.get(),
    };
    if (scene.shadowMap) settings.shadows = Boolean(scene.shadowMap.enabled);
    if (msaaOptions().length > 1)
      settings.msaa = toContractMsaa(scene.msaaSamples);
    return settings;
  }

  function device() {
    return {
      backend: scene.context?.webgl2 ? 'webgl2' : 'webgl1',
      maxTextureSize: limits.maximumTextureSize,
      msaaSamples: scene.msaaSupported ? msaaOptions() : [0],
      gpuTimer: Boolean(gpuTimer),
    };
  }

  // --- Frame signals ---------------------------------------------------------

  const signalListeners = listenerList(report);
  let tickStart = 0;
  /** When the tick under way started, null when this port cannot tell. */
  let drawStart = null;
  let requested = false;
  let mode = 'demand';
  const removers = [
    ...(tickStarted
      ? []
      : [
          scene.preUpdate.addEventListener(() => {
            tickStart = performance.now();
            drawStart = tickStart;
          }),
        ]),
    scene.preRender.addEventListener(() => {
      if (signalListeners.size === 0) return;
      gpuTimer?.begin();
      const pending = frame.diagnostics?.().pendingReasons ?? NONE;
      requested = pending.length > 0;
      mode = scene.requestRenderMode ? 'demand' : 'continuous';
    }),
    ...(adaptiveRatio
      ? [
          // Navigation input marks the view as being moved even when the
          // camera has not yet changed between two drawn frames: on a GPU
          // bound 8K canvas a frame is drawn every ~300 ms, so a drag's
          // camera step lands between draws and `moving` read false (the
          // frame was classed idle and the ratio never stepped down).
          watchNavigationInput(widget.canvas ?? scene.canvas, () => {
            const t = performance.now();
            const fresh = t - inputAt >= INPUT_ACTIVE_MS;
            inputAt = t;
            // First input of a move: a huge canvas drops straight to the
            // floor rung (see MOTION_PIXEL_LIMIT) rather than drawing 3-4
            // multi-hundred-ms frames first.
            const c = widget.canvas ?? scene.canvas;
            if (fresh && followsAdaptive && adaptiveRatio?.engage(t, c.width * c.height)) {
              globalThis.__gevAdaptiveTrace?.push(['engage', Math.round(t), c.width * c.height]);
            }
          }),
          scene.postRender.addEventListener(() => {
            if (!followsAdaptive) return;
            const now = performance.now();
            const started = tickStarted ? tickStarted() : drawStart;
            // The camera moving between drawn frames marks a slow gap as
            // load: a saturated GPU reports a quick draw (the wait lands in
            // the next tick), so the draw time alone reads it as idle.
            // Reads into module scratch: nothing allocated per frame.
            const p = scene.camera?.positionWC;
            const inputActive = now - inputAt < INPUT_ACTIVE_MS;
            const moving =
              inputActive ||
              p !== undefined &&
              (Math.abs(p.x - camPos[0]) > CAMERA_EPS_M ||
                Math.abs(p.y - camPos[1]) > CAMERA_EPS_M ||
                Math.abs(p.z - camPos[2]) > CAMERA_EPS_M);
            if (p !== undefined) {
              camPos[0] = p.x;
              camPos[1] = p.y;
              camPos[2] = p.z;
            }
            // The draw's own time tells a slow frame from an idle gap.
            globalThis.__gevAdaptiveTrace?.push([
              'frame',
              Math.round(tickStarted ? started : now),
              started === null ? null : Math.round(now - started),
              moving,
              scene.drawingBufferWidth,
              scene.msaaSamples,
              scene.postProcessStages?.fxaa?.enabled === true,
              scene.shadowMap?.enabled === true,
            ]);
            adaptiveRatio.frame(
              tickStarted ? started : now,
              started === null ? undefined : now - started,
              moving,
            );
          }),
        ]
      : []),
    scene.postRender.addEventListener(() => {
      if (signalListeners.size === 0) return;
      gpuTimer?.end();
      const gpuMs = gpuTimer?.latest();
      signalListeners.fire({
        cpuMs: performance.now() - (tickStarted ? tickStarted() : tickStart),
        ...(gpuMs === undefined ? {} : { gpuMs }),
        pixelRatio: scene.pixelRatio ?? 1,
        width: scene.drawingBufferWidth ?? scene.canvas?.width ?? 0,
        height: scene.drawingBufferHeight ?? scene.canvas?.height ?? 0,
        mode,
        requested,
        holds: frame.diagnostics?.().holds ?? NONE,
      });
    }),
  ];

  const port = {
    knobs,
    get,
    set(settings) {
      const ignored = [];
      if (gone()) return Object.keys(settings ?? {});
      for (const [key, value] of Object.entries(settings ?? {})) {
        const apply = Object.hasOwn(setters, key) ? setters[key] : null;
        if (!apply || apply(value) === false) ignored.push(key);
      }
      frame.requestRender('quality');
      return ignored;
    },
    device,
    probe() {
      const nav = globalThis.navigator;
      const media = (query) => globalThis.matchMedia?.(query).matches === true;
      return {
        device: device(),
        browser: {
          devicePixelRatio: globalThis.devicePixelRatio ?? 1,
          screen: {
            width: globalThis.screen?.width ?? 0,
            height: globalThis.screen?.height ?? 0,
          },
          // In a frame, the inner width is the frame's and the outer one the
          // top window's: their ratio is not the page zoom.
          ...(globalThis.top === globalThis && {
            window: {
              innerWidth: globalThis.innerWidth ?? 0,
              outerWidth: globalThis.outerWidth ?? 0,
            },
          }),
          hardwareConcurrency: nav?.hardwareConcurrency,
          deviceMemory: nav?.deviceMemory,
          touchOnly:
            media('(pointer: coarse)') && !media('(any-pointer: fine)'),
        },
        knobs: knobs(),
      };
    },
    signals: {
      gpuTiming: gpuTimer ? 'frame' : 'none',
      on(event, cb) {
        if (event !== 'frame') return () => {};
        return signalListeners.on(cb);
      },
    },
  };

  return {
    port,
    /** Stops the signals and the detail watch; settings stay as set. */
    dispose() {
      if (disposed) return;
      disposed = true;
      signalListeners.clear();
      for (const off of removers) off();
      gpuTimer?.dispose();
      offWatch?.();
      offWatch = null;
    },
  };
}

