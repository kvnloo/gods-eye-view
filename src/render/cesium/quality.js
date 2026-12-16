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
 *   display's ratio once the view settles. A native drawing buffer of at
 *   least 4K uses a smaller preview during startup and camera movement.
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
 * The port applies the high-resolution preview before the first draw.
 * Other settings apply when first set, and a detail set back to 1 hands each tileset and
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
import {
  createAdaptiveRatio,
  interactivePixelRatio,
} from './adaptiveResolution.js';
import { hasPhotorealPreview, isPhotorealTileset } from './google3d.js';

const STARTUP_RESOLUTION_LIMIT_MS = 8000;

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

const MSAA_OPTIONS = Object.freeze([0, 2, 4, 8]);
/** Screen-space error at detail 0, as a multiple of the error at detail 1. */
const COARSEST = 8;
const MAX_PIXEL_RATIO = 4;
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
  const builtMsaa = () =>
    msaaAtBuild ?? toContractMsaa(parkedMsaa ?? scene.msaaSamples);
  const builtShadows = () =>
    shadowsAtBuild ?? Boolean(scene.shadowMap?.enabled);

  let pixelRatio = 0;
  /** Whether the adaptive ladder sets the ratio: a setting of 0, or the
   *  display's own ratio asked for by number (Ultra on any display, High on
   *  a 2x one). */
  let followsAdaptive = true;
  let booting = adaptive;
  let cameraMoving = false;
  let cameraHeld = false;
  const activePointers = new Set();
  const moving = () => cameraMoving || activePointers.size > 0;
  let nativeTimer;
  let parkedMsaa;
  let compact = false;
  let startupTileset;
  const compactRatio = () =>
    interactivePixelRatio(
      scene.canvas?.clientWidth,
      scene.canvas?.clientHeight,
      devicePixelRatio(),
      !booting && moving(),
    );

  /** Draws at `ratio` drawing-buffer pixels per CSS pixel, from the display's. */
  function applyNative(ratio) {
    if (gone()) return;
    const budget = booting || moving() ? compactRatio() : null;
    const motionPreview = !booting && budget !== null && moving();
    if (motionPreview && scene.msaaSupported) {
      parkedMsaa ??= scene.msaaSamples;
      if (scene.msaaSamples !== 1) scene.msaaSamples = 1;
    } else restoreMsaa();
    compact = budget !== null;
    const scale = (budget ?? ratio) / devicePixelRatio();
    if (widget.useBrowserRecommendedResolution !== false)
      widget.useBrowserRecommendedResolution = false;
    if (widget.resolutionScale !== scale) {
      widget.resolutionScale = scale;
      if (startupTileset) applyTiles();
    }
    frame.requestRender?.('quality');
  }
  const adaptiveRatio = adaptive
    ? createAdaptiveRatio({
        display: devicePixelRatio,
        onChange: (ratio) => {
          if (followsAdaptive) applyNative(ratio);
        },
      })
    : null;

  function restoreMsaa() {
    if (parkedMsaa === undefined) return;
    scene.msaaSamples = parkedMsaa;
    parkedMsaa = undefined;
  }

  function finishStartup() {
    if (!booting) return;
    booting = false;
    clearTimeout(nativeTimer);
    nativeTimer = undefined;
    if (startupTileset) {
      startupTileset = undefined;
      applyTiles();
    }
    if (followsAdaptive && compact) {
      adaptiveRatio.reset();
      applyNative(devicePixelRatio());
    }
  }

  function applyStartupRatio() {
    if (booting && compactRatio() !== null)
      nativeTimer ??= setTimeout(finishStartup, STARTUP_RESOLUTION_LIMIT_MS);
    applyNative(adaptiveRatio?.ratio() ?? devicePixelRatio());
  }

  function applyMotionRatio() {
    if (!followsAdaptive || (!compact && compactRatio() === null)) return;
    adaptiveRatio.reset();
    applyNative(devicePixelRatio());
  }

  function setCameraMoving(value) {
    if (cameraMoving === value) return;
    cameraMoving = value;
    applyMotionRatio();
  }

  // Start with the first drag sample, before Cesium's camera event. A
  // still pointer continues to hold the smaller buffer until release.
  const pointerWindow = adaptive && scene.canvas?.ownerDocument?.defaultView;
  const inputLifetime = pointerWindow ? new AbortController() : null;
  if (inputLifetime) {
    const options = {
      capture: true,
      passive: true,
      signal: inputLifetime.signal,
    };
    scene.canvas.addEventListener(
      'pointerdown',
      ({ pointerId }) => {
        activePointers.add(pointerId);
        applyMotionRatio();
      },
      options,
    );
    const release = ({ pointerId }) => {
      if (activePointers.delete(pointerId)) applyMotionRatio();
    };
    pointerWindow.addEventListener('pointerup', release, options);
    pointerWindow.addEventListener('pointercancel', release, options);
    pointerWindow.addEventListener(
      'blur',
      () => {
        if (!activePointers.size) return;
        activePointers.clear();
        applyMotionRatio();
      },
      { ...options, capture: false },
    );
  }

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
    const factor = errorFactor(detail.tiles);
    for (const tileset of tilesets) {
      if (tileset === startupTileset)
        applyError(tileset, factor * widget.resolutionScale);
      else if (detail.tiles === 1) restoreError(tileset);
      else applyError(tileset, factor);
    }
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
        applyStartupRatio();
        return;
      }
      finishStartup();
      restoreMsaa();
      compact = false;
      widget.useBrowserRecommendedResolution = true;
      widget.resolutionScale = ratio;
    },
    msaa(value) {
      const options = msaaOptions();
      if (options.length <= 1) return false;
      msaaAtBuild ??= toContractMsaa(parkedMsaa ?? scene.msaaSamples);
      // The most samples the context has, up to the count asked for.
      const asked = inRange(value, 0, Infinity);
      if (asked === null) return;
      const samples = options.filter((n) => n <= asked).pop() ?? 0;
      if (parkedMsaa !== undefined) parkedMsaa = samples || 1;
      else scene.msaaSamples = samples || 1;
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
      settings.msaa = toContractMsaa(parkedMsaa ?? scene.msaaSamples);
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
      const pending = frame.diagnostics?.().pendingReasons ?? [];
      requested = pending.length > 0;
      mode = scene.requestRenderMode ? 'demand' : 'continuous';
    }),
    ...(adaptiveRatio
      ? [
          scene.camera?.moveStart?.addEventListener(() =>
            setCameraMoving(true),
          ),
          scene.camera?.moveEnd?.addEventListener(() => setCameraMoving(false)),
          frame.onHoldsChange?.(() => {
            // The governor releases the hold after the camera has rested
            // even when Cesium's rounding drift prevents a moveEnd event.
            const held =
              frame.diagnostics?.().holds?.includes('camera') ?? false;
            if (held === cameraHeld) return;
            cameraHeld = held;
            setCameraMoving(held);
          }),
          scene.preUpdate.addEventListener(() => {
            if (!booting || !compact || !scene.primitives) return;
            const tileset = tilesetsIn(
              scene.primitives,
              isPhotorealTileset,
              isCollection,
            ).find((tile) => tile.show);
            if (startupTileset !== tileset) {
              startupTileset = tileset;
              // Preserve the native-resolution traversal while the smaller
              // buffer is drawing: both SSE and its threshold scale with height.
              applyTiles();
            }
          }),
          scene.postRender.addEventListener(() => {
            if (!followsAdaptive) return;
            if (compactRatio() !== null) {
              if (
                booting &&
                (scene.globe?.show ||
                  (startupTileset?.tilesLoaded &&
                    hasPhotorealPreview(startupTileset)))
              )
                finishStartup();
              return;
            }
            const now = performance.now();
            const started = tickStarted ? tickStarted() : drawStart;
            // The draw's own time tells a slow frame from an idle gap.
            adaptiveRatio.frame(
              tickStarted ? started : now,
              started === null ? undefined : now - started,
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
        holds: frame.diagnostics?.().holds ?? [],
      });
    }),
  ];

  // The widget can draw while the root tileset is still on the wire. Set
  // the temporary size before that first draw, ahead of preset restoration.
  if (adaptiveRatio && compactRatio() !== null) applyStartupRatio();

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
      for (const off of removers) off?.();
      clearTimeout(nativeTimer);
      inputLifetime?.abort();
      restoreMsaa();
      if (startupTileset && !startupTileset.isDestroyed?.())
        restoreError(startupTileset);
      gpuTimer?.dispose();
      offWatch?.();
      offWatch = null;
    },
  };
}
